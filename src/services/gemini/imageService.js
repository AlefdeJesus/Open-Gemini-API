import pkg from 'gemini-web-sdk';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import config from '../../config/env.js';
import { AppError } from '../../errors/AppError.js';
import { ensureStorageDirectory } from '../cleanupService.js';
import { downloadGoogleMedia } from '../puppeteerDownloader.js';
import { buildGoogleCookieHeader } from '../session/sessionStore.js';
import {
  discoverAccountModels,
  getAuthenticatedGeminiClient,
  resolveModel
} from './geminiClient.js';

const { Model } = pkg;

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';

// Resposta que o Gemini Web devolve quando trata a requisição como deslogada ou sem a ferramenta de imagem.
// Repetir com outro modelo ou prompt não resolve: depende da sessão/conta.
const LOGIN_OR_REGION_REFUSAL_REGEX =
  /(?:você está conectado|you(?:'re| are) signed in|não esteja disponível na sua região|not available in your (?:region|country))/i;

const IMAGE_DIRECTIVE_REGEX =
  /(?:gere|crie|desenhe|produza|generate|create|draw|make)\s+(?:uma\s+)?(?:imagem|foto|ilustra[çc][ãa]o|image|picture|photo)/i;

function buildImagePrompt(prompt, options = {}) {
  if (!prompt || typeof prompt !== 'string') return '';

  const trimmed = prompt.trim();
  let effectivePrompt = IMAGE_DIRECTIVE_REGEX.test(trimmed)
    ? trimmed
    : `Generate a photorealistic image: ${trimmed}`;

  const aspectRatio = options.aspectRatio || options.aspect_ratio;
  if (aspectRatio && !effectivePrompt.includes(aspectRatio)) {
    effectivePrompt += `, ${aspectRatio} aspect ratio, cinematic lighting`;
  }

  return effectivePrompt;
}

// Em URLs /gg-dl/, a chamada RPC _getFullSizeImage do SDK é necessária para obter imagem >512px
async function resolveFullSizeRpcUrl(imgObj) {
  let downloadUrl = imgObj.url;

  if (imgObj.client_ref && imgObj.cid && imgObj.rid && imgObj.rcid && imgObj.image_id) {
    try {
      console.log(`[IMAGE GENERATION] Buscando URL full-size via RPC (cid=${imgObj.cid?.slice(0, 12)})...`);
      const fullUrl = await imgObj.client_ref._getFullSizeImage(
        imgObj.cid,
        imgObj.rid,
        imgObj.rcid,
        imgObj.image_id
      );
      if (fullUrl && typeof fullUrl === 'string' && fullUrl.startsWith('http')) {
        downloadUrl = fullUrl;
      }
    } catch (rpcErr) {
      console.warn(`[IMAGE GENERATION] RPC _getFullSizeImage falhou: ${rpcErr.message}. Usando URL de preview.`);
    }
  }

  if (downloadUrl.includes('=s1024-rj')) {
    return downloadUrl.replace('=s1024-rj', '=s2048-rj');
  }
  if (
    downloadUrl.includes('googleusercontent.com') &&
    !downloadUrl.includes('/gg') &&
    !downloadUrl.includes('=s')
  ) {
    return `${downloadUrl}=s2048-rj`;
  }

  return downloadUrl;
}

async function tryDirectAuthenticatedDownload(downloadUrl, previewUrl, destPath, cookieHeader) {
  const candidates = [];
  for (const baseU of [downloadUrl, previewUrl].filter(Boolean)) {
    const cleanU = baseU.replace(/=[^/]+$/, '');
    candidates.push(`${cleanU}=s0`, `${cleanU}=w2048`, baseU);
  }
  const uniqueUrls = candidates.filter((u, idx, arr) => u && arr.indexOf(u) === idx);

  for (const candidateUrl of uniqueUrls) {
    try {
      const headers = {
        'User-Agent': DEFAULT_USER_AGENT,
        Referer: 'https://gemini.google.com/'
      };
      let host = '';
      try {
        host = new URL(candidateUrl).hostname;
      } catch {
        continue;
      }
      // Cookies de sessão só são enviados para hosts do Google
      if (cookieHeader && /(^|\.)(googleusercontent\.com|google\.com)$/i.test(host)) {
        headers.Cookie = cookieHeader;
      }

      const resp = await fetch(candidateUrl, { headers });
      if (!resp.ok) continue;

      const buf = await resp.arrayBuffer();
      if (buf && buf.byteLength > 120000) {
        fs.writeFileSync(destPath, Buffer.from(buf));
        return destPath;
      }
    } catch {
      // Tenta próxima URL candidata
    }
  }

  return null;
}

async function persistGeneratedImage(imgObj, index, baseUrl, cookieHeader) {
  const uniqueName = `image_${Date.now()}_${index}_${crypto.randomBytes(12).toString('hex')}`;
  const downloadUrl = await resolveFullSizeRpcUrl(imgObj);
  const localFileName = `${uniqueName}.jpg`;
  const destPath = path.join(config.STORAGE_DIR, localFileName);

  let savedPath = await tryDirectAuthenticatedDownload(downloadUrl, imgObj.url, destPath, cookieHeader);
  let imgResolution = null;
  let finalImageUrl = savedPath ? `${baseUrl}/media/${localFileName}` : downloadUrl;

  if (!savedPath) {
    try {
      console.log('[IMAGE GENERATION] Buscando máxima resolução via Puppeteer...');
      const dlResult = await downloadGoogleMedia(downloadUrl, destPath, {
        alternativeUrls: [imgObj.url].filter(Boolean)
      });
      savedPath = dlResult.path;
      imgResolution = { width: dlResult.width, height: dlResult.height };
      finalImageUrl = `${baseUrl}/media/${localFileName}`;
    } catch (dlErr) {
      console.warn(`[IMAGE GENERATION] Puppeteer falhou (${dlErr.message}). Tentando SDK save()...`);
      try {
        savedPath = await imgObj.save({
          path: config.STORAGE_DIR,
          filename: uniqueName,
          verbose: true,
          fullSize: true
        });
        const savedFileName = path.basename(savedPath);
        finalImageUrl = `${baseUrl}/media/${savedFileName}`;
      } catch (saveErr) {
        console.warn(`[IMAGE GENERATION] SDK save() falhou (${saveErr.message}). Retornando URL remota.`);
      }
    }
  }

  return {
    imageUrl: finalImageUrl,
    googleUrl: imgObj.url,
    nomeArquivo: savedPath ? path.basename(savedPath) : null,
    caminhoLocal: savedPath,
    largura: imgResolution?.width || null,
    altura: imgResolution?.height || null,
    descricao: imgObj.alt || null,
    modelo: 'gemini_pro_web'
  };
}

export async function generateImage(prompt, options = {}) {
  ensureStorageDirectory();

  const baseUrl = (options.baseUrl || config.BASE_URL).replace(/\/+$/, '');
  const client = await getAuthenticatedGeminiClient();

  const discoveredModels = await discoverAccountModels(client);
  const resolved = resolveModel(options.model, discoveredModels);
  // Prioriza modelos descobertos na conta (ex: Neon) seguidos dos modelos com Imagen ativo
  const modelsToTry = resolved
    ? [resolved, ...discoveredModels, Model.BASIC_PRO, Model.PLUS_PRO, Model.BASIC_FLASH]
    : [...discoveredModels, Model.BASIC_PRO, Model.PLUS_PRO, Model.ADVANCED_PRO, Model.BASIC_FLASH];

  const effectivePrompt = buildImagePrompt(prompt, options);
  let lastTextFeedback = '';
  let successfulResponse = null;

  for (const currentModel of modelsToTry) {
    const modelName = currentModel?.model_name || 'unspecified';
    try {
      console.log(`[IMAGE GENERATION] Gerando imagem via Gemini Web SDK (modelo: ${modelName})...`);
      const chat = client.newChat({ model: currentModel });
      let response = await chat.generateContent({ prompt: effectivePrompt });

      if (response.images && response.images.length > 0) {
        successfulResponse = response;
        break;
      }

      const text = response.text || '';
      lastTextFeedback = text;

      if (LOGIN_OR_REGION_REFUSAL_REGEX.test(text)) {
        throw new AppError(
          'O Gemini respondeu como se a sessão não estivesse logada ou sem geração de imagem disponível para esta conta/região. ' +
            'Renove a sessão (npm run login ou atualize os cookies no .env) e confirme que a conta gera imagens em gemini.google.com. ' +
            `Resposta do modelo: "${text.slice(0, 200)}..."`,
          422,
          'NO_IMAGE_GENERATED'
        );
      }

      const isRefusal = /(?:não consigo criar|posso procurar imagens|não é possível criar|can't create|cannot generate|unable to generate)/i.test(text);
      if (isRefusal) {
        console.warn(`[IMAGE GENERATION AVISO] Modelo ${modelName} recusou a criação. Tentando reforço diretivo...`);
        try {
          const retryChat = client.newChat({ model: currentModel });
          const retryPrompt = `Create an image: ${prompt}. Photorealistic, highly detailed, cinematic lighting.`;
          const retryResponse = await retryChat.generateContent({ prompt: retryPrompt });
          if (retryResponse.images && retryResponse.images.length > 0) {
            successfulResponse = retryResponse;
            break;
          }
          if (retryResponse.text) {
            lastTextFeedback = retryResponse.text;
          }
        } catch {
          // Continua para o próximo modelo da lista
        }
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      console.warn(`[IMAGE GENERATION AVISO] Modelo ${modelName} falhou: ${err.message}`);
    }
  }

  if (!successfulResponse || !successfulResponse.images || successfulResponse.images.length === 0) {
    const feedback = lastTextFeedback ? ` Resposta do modelo: "${lastTextFeedback.slice(0, 200)}..."` : '';
    throw new AppError(
      `Nenhuma imagem foi gerada pelo modelo para o prompt informado.${feedback}`,
      422,
      'NO_IMAGE_GENERATED'
    );
  }

  const cookieHeader = buildGoogleCookieHeader({ syncFromDisk: true });
  const savedImages = [];

  for (let i = 0; i < successfulResponse.images.length; i++) {
    const saved = await persistGeneratedImage(successfulResponse.images[i], i, baseUrl, cookieHeader);
    savedImages.push(saved);
  }

  return {
    sucesso: true,
    provedor: 'gemini_pro_web',
    modelo: 'gemini_pro_web',
    total: savedImages.length,
    imageUrl: savedImages[0]?.imageUrl || null,
    largura: savedImages[0]?.largura || null,
    altura: savedImages[0]?.altura || null,
    imagens: savedImages
  };
}

/**
 * Resolve o arquivo local ou baixa o buffer binário para requisições com ?stream=true (ex: n8n).
 */
export async function resolveImageStreamPayload(firstImage) {
  if (!firstImage) return null;

  if (firstImage.caminhoLocal && fs.existsSync(firstImage.caminhoLocal)) {
    const ext = path.extname(firstImage.caminhoLocal).toLowerCase();
    return {
      type: 'file',
      filePath: path.resolve(firstImage.caminhoLocal),
      contentType: ext === '.png' ? 'image/png' : 'image/jpeg',
      fileName: firstImage.nomeArquivo || 'image.jpg'
    };
  }

  const rawUrls = [firstImage.imageUrl, firstImage.googleUrl].filter(Boolean);
  const streamUrls = [];
  for (const url of rawUrls) {
    const clean = url.replace(/=s2048-rj$/, '');
    if (!streamUrls.includes(clean)) streamUrls.push(clean);
    if (!streamUrls.includes(url)) streamUrls.push(url);
  }

  for (const url of streamUrls) {
    try {
      const imgResponse = await fetch(url, {
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Referer: 'https://gemini.google.com/'
        }
      });
      if (!imgResponse.ok) continue;

      const contentType = imgResponse.headers.get('content-type') || 'image/jpeg';
      const buffer = Buffer.from(await imgResponse.arrayBuffer());

      if (firstImage.caminhoLocal && !fs.existsSync(firstImage.caminhoLocal)) {
        try {
          fs.writeFileSync(firstImage.caminhoLocal, buffer);
        } catch {
          // Ignora falha de cache opcional em disco
        }
      }

      return {
        type: 'buffer',
        buffer,
        contentType,
        fileName: firstImage.nomeArquivo || 'image.jpg'
      };
    } catch (streamErr) {
      console.warn(`[IMAGE STREAM] Falha ao buscar imagem para stream: ${streamErr.message}`);
    }
  }

  return null;
}
