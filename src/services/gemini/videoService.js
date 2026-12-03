import pkg from 'gemini-web-sdk';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import config from '../../config/env.js';
import { AppError } from '../../errors/AppError.js';
import { ensureStorageDirectory } from '../cleanupService.js';
import { downloadGoogleMedia } from '../puppeteerDownloader.js';
import {
  discoverAccountModels,
  getAuthenticatedGeminiClient,
  prioritizeDiscoveredModels,
  resolveModel
} from './geminiClient.js';

const { Model } = pkg;

const CAPACITY_LIMIT_REGEX =
  /muitas solicitações|too many requests|tente de novo mais tarde|try again later|limite de uso|pico de demanda|não posso gerar mais vídeos|high demand/i;

const VIDEO_DECLINED_REGEX =
  /não consigo gerar (?:ou renderizar )?(?:arquivos de )?vídeo|não tenho uma ferramenta de geração de vídeo|can(?:'|no)t (?:generate|create|render) (?:video|videos)|atualizar sua assinatura|gemini\.google\/subscriptions/i;

const VIDEO_ASYNC_STARTED_REGEX =
  /estou gerando (?:o )?seu v[íi]deo|gerando (?:o )?seu v[íi]deo|pode levar alguns minutos.*v[íi]deo|generating your video|check back later.*video/i;

const VIDEO_DIRECTIVE_REGEX =
  /^(?:por favor,?\s*)?(?:gere|crie|faca|faça|produza|monte|renderize|generate|create|make|render)\s+(?:para mim\s+)?(?:um\s+|a\s+|an\s+|short\s+)?(?:v[íi]deo|video|clipe|anima[çc][ãa]o)\b/i;

const ENGLISH_TEXT_HINT_REGEX =
  /\b(?:the|of|with|and|into|onto|from|shot|camera|lighting|cinematic|slow|motion|scene|background|foreground)\b/i;

function buildVideoPrompt(prompt, options = {}) {
  if (!prompt || typeof prompt !== 'string') return '';

  const trimmed = prompt.trim();
  if (VIDEO_DIRECTIVE_REGEX.test(trimmed)) {
    const aspectRatio = options.aspectRatio || options.aspect_ratio;
    if (aspectRatio && !trimmed.includes(aspectRatio)) {
      return `${trimmed} (${aspectRatio})`;
    }
    return trimmed;
  }

  const isLikelyEnglish = ENGLISH_TEXT_HINT_REGEX.test(trimmed);
  let effectivePrompt = isLikelyEnglish
    ? `Generate a video showing this scene: ${trimmed}`
    : `Crie um vídeo mostrando esta cena: ${trimmed}`;

  const aspectRatio = options.aspectRatio || options.aspect_ratio;
  if (aspectRatio && !effectivePrompt.includes(aspectRatio)) {
    effectivePrompt += isLikelyEnglish
      ? ` (${aspectRatio} aspect ratio)`
      : ` (proporção ${aspectRatio})`;
  }

  return effectivePrompt;
}

function deduplicateModels(modelsList) {
  const seen = new Set();
  const unique = [];

  for (const item of modelsList) {
    if (!item) continue;
    const headerSig = JSON.stringify(item.model_header || {});
    const key = `${item.model_name || ''}::${headerSig}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(item);
    }
  }

  return unique;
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

  // 1. Tenta o método nativo do SDK (faz polling automático se o Google retornar HTTP 206 durante o processamento)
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

/**
 * Quando o Gemini Web inicia a renderização assíncrona ("Estou gerando seu vídeo. Isso pode levar alguns minutos..."),
 * faz polling no histórico da conversa (READ_CHAT / hNvQHb) até o objeto de vídeo ou a URL do MP4 ficar pronta.
 */
async function pollAsyncVideoGeneration(client, cid, timeoutMs = 300000) {
  if (!cid) return null;
  const start = Date.now();
  console.log(`[VIDEO GENERATION] Renderização assíncrona iniciada pelo Gemini (cid=${cid}). Aguardando conclusão...`);

  while (Date.now() - start < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 10000));

    try {
      const turns = await client.readChat(cid, 5);
      const modelTurn = turns?.find((t) => t.role === 'model');
      if (modelTurn?.videos && modelTurn.videos.length > 0) {
        return modelTurn.videos[0];
      }

      // Fallback caso o Google altere o índice interno [12,0,'60'] no payload do READ_CHAT:
      // busca diretamente URLs de entrega de vídeo (contribution.usercontent.google.com)
      if (typeof client._batchExecute === 'function') {
        const rpc = {
          rpcid: 'hNvQHb',
          serialize: () => ['hNvQHb', JSON.stringify([cid, 5, null, 1, [1], [4], null, 1]), null, 'generic']
        };
        const rawRes = await client._batchExecute([rpc], 1, false, '/app');
        const rawData = typeof rawRes?.data === 'string' ? rawRes.data : '';
        const unescaped = rawData.replace(/\\u003d/g, '=').replace(/\\u0026/g, '&').replace(/\\\//g, '/');
        const urlMatches = unescaped.match(
          /https:\/\/contribution\.usercontent\.google\.com\/[^\s"'\\]+/g
        );
        if (urlMatches && urlMatches.length > 0) {
          const videoUrl = urlMatches[urlMatches.length - 1];
          const thumbUrl = urlMatches.length > 1 ? urlMatches[0] : null;
          return {
            url: videoUrl,
            thumbnail: thumbUrl,
            save: async () => {
              throw new Error('Fallback direct URL');
            }
          };
        }
      }
    } catch (pollErr) {
      console.warn(`[VIDEO GENERATION] Aviso no polling do vídeo (${cid}): ${pollErr.message}`);
    }
  }

  return null;
}

export async function generateVideo(prompt, options = {}) {
  ensureStorageDirectory();
  const baseUrl = (options.baseUrl || config.BASE_URL).replace(/\/+$/, '');
  const client = await getAuthenticatedGeminiClient();

  const discoveredModels = prioritizeDiscoveredModels(await discoverAccountModels(client));
  // Filtra o modelo leve Hydrogen/Flash da frente, priorizando Neon, Carbon e Auto que suportam Veo
  const videoCapableDiscovered = discoveredModels.filter(
    (m) => !/hydrogen|flash/i.test(`${m.model_name} ${m.display_name}`)
  );
  const resolved = resolveModel(options.model, discoveredModels);

  const modelsToTry = deduplicateModels([
    ...(resolved ? [resolved] : []),
    ...videoCapableDiscovered,
    Model.PLUS_PRO,
    Model.UNSPECIFIED,
    Model.BASIC_PRO
  ]);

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
      const modelLabel =
        currentModel?.display_name || currentModel?.model_name || 'unspecified';
      try {
        console.log(`[VIDEO GENERATION] Gerando vídeo via Gemini Web SDK (modelo: ${modelLabel})...`);
        const chat = client.newChat({ model: currentModel });
        const response = await chat.generateContent({
          prompt: effectivePrompt,
          files,
          extended_thinking: false
        });

        if (response.videos && response.videos.length > 0) {
          successfulVideo = response.videos[0];
          console.log(`[VIDEO GENERATION] Vídeo gerado com sucesso no modelo ${modelLabel}!`);
          break;
        }

        const text = response.text || '';
        lastTextFeedback = text;

        // Se o modelo confirmou que iniciou a geração assíncrona ("Estou gerando seu vídeo..."), aguarda o término via polling
        if (VIDEO_ASYNC_STARTED_REGEX.test(text) && (response.cid || chat.cid)) {
          const polledVideo = await pollAsyncVideoGeneration(
            client,
            response.cid || chat.cid,
            config.GEMINI_TIMEOUT_MS
          );
          if (polledVideo) {
            successfulVideo = polledVideo;
            console.log(`[VIDEO GENERATION] Vídeo assíncrono concluído no modelo ${modelLabel}!`);
            break;
          }
        }

        if (
          CAPACITY_LIMIT_REGEX.test(text) ||
          /atualizar sua assinatura|gemini\.google\/subscriptions/i.test(text)
        ) {
          break;
        }

        console.warn(
          `[VIDEO GENERATION AVISO] Modelo ${modelLabel} não retornou vídeo (${text.slice(0, 100)}...). Tentando próximo modelo...`
        );
      } catch (err) {
        console.warn(`[VIDEO GENERATION AVISO] Modelo ${modelLabel} falhou (${err.message}). Tentando próximo...`);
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
        message =
          `O modelo respondeu sem acionar a ferramenta de vídeo. Caso sua conta use um modelo novo ainda não descoberto automaticamente, acesse GET ${baseUrl}/models ou defina GEMINI_MODEL_HEADER no .env com o cabeçalho x-goog-ext-525001261-jspb capturado no navegador.${feedback}`;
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
