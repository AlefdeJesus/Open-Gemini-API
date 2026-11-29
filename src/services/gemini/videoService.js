import pkg from 'gemini-web-sdk';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import config from '../../config/env.js';
import { AppError } from '../../errors/AppError.js';
import { ensureStorageDirectory } from '../cleanupService.js';
import { downloadGoogleMedia } from '../puppeteerDownloader.js';
import { getAuthenticatedGeminiClient, resolveModel } from './geminiClient.js';

const { Model } = pkg;

const CAPACITY_LIMIT_REGEX =
  /muitas solicitações|too many requests|tente de novo mais tarde|try again later|limite de uso|pico de demanda|não posso gerar mais vídeos|high demand/i;

const VIDEO_DECLINED_REGEX =
  /não consigo gerar (?:ou renderizar )?(?:arquivos de )?vídeo|can(?:'|no)t (?:generate|create|render) (?:video|videos)|atualizar sua assinatura|gemini\.google\/subscriptions/i;

const VIDEO_DIRECTIVE_REGEX =
  /(?:gere|crie|faca|faça|produza|monte|renderize|generate|create|make|render)\s+(?:um\s+)?(?:v[íi]deo|video|clipe|anima[çc][ãa]o)/i;

function buildVideoPrompt(prompt, options = {}) {
  if (!prompt || typeof prompt !== 'string') return '';

  const trimmed = prompt.trim();
  let effectivePrompt = VIDEO_DIRECTIVE_REGEX.test(trimmed)
    ? trimmed
    : `Crie um vídeo: ${trimmed}`;

  const aspectRatio = options.aspectRatio || options.aspect_ratio;
  if (aspectRatio && !effectivePrompt.includes(aspectRatio)) {
    effectivePrompt += ` (proporção ${aspectRatio})`;
  }

  return effectivePrompt;
}

export async function prepareImageFile(imageInput) {
  if (!imageInput || typeof imageInput !== 'string') return null;
  const str = imageInput.trim();

  if (fs.existsSync(str)) {
    return { path: str, isTemp: false };
  }

  ensureStorageDirectory();
  const tempName = path.join(
    config.STORAGE_DIR,
    `temp_input_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.png`
  );

  if (str.startsWith('http://') || str.startsWith('https://')) {
    const res = await fetch(str);
    if (!res.ok) {
      throw new Error(`Falha ao baixar imagem de referência (${res.status} ${res.statusText})`);
    }
    const arrayBuffer = await res.arrayBuffer();
    fs.writeFileSync(tempName, Buffer.from(arrayBuffer));
    return { path: tempName, isTemp: true };
  }

  if (str.startsWith('data:image/')) {
    const base64Data = str.replace(/^data:image\/\w+;base64,/, '');
    fs.writeFileSync(tempName, Buffer.from(base64Data, 'base64'));
    return { path: tempName, isTemp: true };
  }

  if (/^[A-Za-z0-9+/=]{100,}$/.test(str)) {
    fs.writeFileSync(tempName, Buffer.from(str, 'base64'));
    return { path: tempName, isTemp: true };
  }

  return null;
}

async function persistVideoAssets(videoObj, uniqueName) {
  const destVideoPath = path.join(config.STORAGE_DIR, `${uniqueName}.mp4`);
  let savedVideoPath = null;
  let savedThumbPath = null;

  // 1. Tenta o método nativo do SDK (que já faz polling automático se o Google retornar HTTP 206 enquanto processa o vídeo)
  try {
    console.log('[VIDEO GENERATION] Baixando vídeo .mp4 via SDK...');
    const saveResult = await videoObj.save({
      savePath: config.STORAGE_DIR,
      filename: uniqueName,
      verbose: true
    });
    savedVideoPath = saveResult.video;
    if (saveResult.video_thumbnail) {
      savedThumbPath = saveResult.video_thumbnail;
    }
  } catch (saveErr) {
    console.warn(`[VIDEO GENERATION] Download via SDK falhou (${saveErr.message}). Tentando fallback...`);
  }

  // 2. Fallback via downloader autenticado caso o save() direto falhe
  if (!savedVideoPath && videoObj.url && videoObj.url.startsWith('http')) {
    try {
      const dlResult = await downloadGoogleMedia(videoObj.url, destVideoPath);
      savedVideoPath = dlResult.path;
    } catch (pErr) {
      console.error(`[VIDEO GENERATION] Falha no fallback de download: ${pErr.message}`);
    }
  }

  if (!savedThumbPath && videoObj.thumbnail && videoObj.thumbnail.startsWith('http')) {
    const destThumbPath = path.join(config.STORAGE_DIR, `${uniqueName}_thumb.jpg`);
    try {
      await downloadGoogleMedia(videoObj.thumbnail, destThumbPath);
      savedThumbPath = destThumbPath;
    } catch {
      // Thumbnail opcional
    }
  }

  return { savedVideoPath, savedThumbPath };
}

export async function generateVideo(prompt, options = {}) {
  ensureStorageDirectory();
  const baseUrl = (options.baseUrl || config.BASE_URL).replace(/\/+$/, '');
  const client = await getAuthenticatedGeminiClient();

  const resolved = resolveModel(options.model);
  // Prioriza os modelos ativos na conta (gemini-3-pro e variantes flash/neon com modelNumber=1)
  // antes de tentar modelos de tier diferente, evitando respostas em modo texto puro ou erro de assinatura.
  const modelsToTry = resolved
    ? [
        resolved,
        Model.BASIC_PRO,
        Model.BASIC_FLASH,
        Model.ADVANCED_FLASH,
        Model.PLUS_FLASH,
        Model.ADVANCED_PRO
      ]
    : [
        Model.BASIC_PRO,
        Model.BASIC_FLASH,
        Model.ADVANCED_FLASH,
        Model.PLUS_FLASH,
        Model.ADVANCED_PRO
      ];

  const effectivePrompt = buildVideoPrompt(prompt, options);
  let preparedImage = null;

  try {
    const imageInput = options.image || options.imageUrl;
    if (imageInput) {
      preparedImage = await prepareImageFile(imageInput);
    }

    const files = preparedImage ? [preparedImage.path] : options.files || null;
    let successfulVideo = null;
    let lastTextFeedback = '';

    for (const currentModel of modelsToTry) {
      const modelName = currentModel?.model_name || 'unspecified';
      try {
        console.log(`[VIDEO GENERATION] Gerando vídeo via Gemini Web SDK (modelo: ${modelName})...`);
        const chat = client.newChat({ model: currentModel });
        const response = await chat.generateContent({
          prompt: effectivePrompt,
          files,
          extended_thinking: false
        });

        if (response.videos && response.videos.length > 0) {
          successfulVideo = response.videos[0];
          console.log(`[VIDEO GENERATION] Vídeo gerado com sucesso no modelo ${modelName}!`);
          break;
        }

        const text = response.text || '';
        lastTextFeedback = text;

        // Se o Google respondeu com limite de capacidade ou exigência de assinatura/login,
        // tentar outros modelos na mesma sessão expirada não mudará o resultado.
        if (
          CAPACITY_LIMIT_REGEX.test(text) ||
          /atualizar sua assinatura|gemini\.google\/subscriptions/i.test(text)
        ) {
          break;
        }

        console.warn(
          `[VIDEO GENERATION AVISO] Modelo ${modelName} não retornou vídeo (${text.slice(0, 100)}...). Tentando próximo modelo...`
        );
      } catch (err) {
        console.warn(`[VIDEO GENERATION AVISO] Modelo ${modelName} falhou (${err.message}). Tentando próximo...`);
      }
    }

    if (!successfulVideo) {
      const isCapacityLimit = CAPACITY_LIMIT_REGEX.test(lastTextFeedback);
      const isVideoDeclined = !isCapacityLimit && VIDEO_DECLINED_REGEX.test(lastTextFeedback);
      const feedback = lastTextFeedback ? ` Resposta do modelo: "${lastTextFeedback.slice(0, 200)}..."` : '';

      let message;
      if (isCapacityLimit) {
        message =
          'Servidores de vídeo do Google temporariamente sobrecarregados ou cota de vídeos da conta esgotada. Aguarde e tente novamente mais tarde.';
      } else if (isVideoDeclined) {
        message = `O Gemini não gerou vídeo para esta conta agora (cota diária esgotada, plano sem Veo ou recurso indisponível).${feedback}`;
      } else {
        message = `Nenhum vídeo foi retornado. Verifique o prompt e se sua conta possui geração de vídeos ativa.${feedback}`;
      }

      throw new AppError(
        message,
        isCapacityLimit ? 429 : 422,
        isCapacityLimit ? 'GOOGLE_VIDEO_CAPACITY_LIMIT' : 'NO_VIDEO_GENERATED'
      );
    }

    const uniqueName = `video_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const { savedVideoPath, savedThumbPath } = await persistVideoAssets(successfulVideo, uniqueName);

    const savedFileName = savedVideoPath ? path.basename(savedVideoPath) : null;
    const finalVideoUrl = savedFileName ? `${baseUrl}/media/${savedFileName}` : successfulVideo.url;

    return {
      videoUrl: finalVideoUrl,
      nomeArquivo: savedFileName,
      caminhoLocal: savedVideoPath,
      thumbnailUrl: savedThumbPath
        ? `${baseUrl}/media/${path.basename(savedThumbPath)}`
        : successfulVideo.thumbnail || null
    };
  } finally {
    if (preparedImage?.isTemp && fs.existsSync(preparedImage.path)) {
      try {
        fs.unlinkSync(preparedImage.path);
      } catch {
        // Ignora erro na exclusão de arquivo temporário
      }
    }
  }
}
