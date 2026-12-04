import pkg from 'gemini-web-sdk';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import config from '../../config/env.js';
import { AppError } from '../../errors/AppError.js';
import { ensureStorageDirectory } from '../cleanupService.js';
import { downloadGoogleMedia } from '../puppeteerDownloader.js';
import { downloadAuthenticatedMedia } from '../mediaDownloader.js';
import { resolveSafeImageInput, UnsafeImageInputError } from '../../utils/safeImageInput.js';
import {
  discoverAccountModels,
  getAuthenticatedGeminiClient,
  prioritizeDiscoveredModels,
  resolveModel
} from './geminiClient.js';

const { GeneratedVideo, Model } = pkg;

const CAPACITY_LIMIT_REGEX =
  /muitas solicitações|too many requests|tente de novo mais tarde|try again later|limite de uso|limite atingido|redefinido às|pico de demanda|não posso gerar mais vídeos|high demand|cota.*esgotada/i;

const VIDEO_DECLINED_REGEX =
  /não consigo gerar (?:ou renderizar )?(?:arquivos de )?vídeo|não tenho uma ferramenta de geração de vídeo|can(?:'|no)t (?:generate|create|render) (?:video|videos)|atualizar sua assinatura|gemini\.google\/subscriptions/i;

const VIDEO_ASYNC_STARTED_REGEX =
  /estou gerando (?:o )?seu v[íi]deo|gerando (?:o )?seu v[íi]deo|pode levar alguns minutos.*v[íi]deo|generating your video|check back later.*video/i;

const STREAM_ASYNC_CLOSE_REGEX =
  /stream interrupted or truncated|response stalled|zombie stream/i;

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

/**
 * Cria um Proxy sobre o cliente Gemini que força retries = 0 em _generate().
 * CRÍTICO: No gemini-web-sdk v2.3.0, quando o Veo inicia a renderização em background,
 * o Google encerra o stream HTTP inicial e o SDK lança APIError("Stream interrupted or truncated")
 * antes do polling interno. Como _generate() usa retries = 5 por padrão, o SDK reenviava o prompt
 * até 6 vezes seguidas, criando múltiplos vídeos duplicados e esgotando a cota diária em 1 requisição.
 */
function createSingleAttemptClient(client) {
  const proxy = new Proxy(client, {
    get(target, prop) {
      if (prop === '_generate') {
        return (genOptions) => target._generate(genOptions, 0);
      }
      if (
        prop === '_generateContent' ||
        prop === '_generateContentStream' ||
        prop === 'newChat'
      ) {
        const fn = target[prop];
        return (...args) => fn.apply(proxy, args);
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    }
  });
  return proxy;
}

function normalizeVideoOutput(client, outputOrTurn, fallbackCid = '') {
  if (!outputOrTurn) return null;

  if (Array.isArray(outputOrTurn.videos) && outputOrTurn.videos.length > 0) {
    return outputOrTurn.videos[0];
  }

  if (Array.isArray(outputOrTurn.media) && outputOrTurn.media.length > 0) {
    const mediaWithMp4 = outputOrTurn.media.find((m) => m?.url);
    if (mediaWithMp4) {
      return new GeneratedVideo({
        url: mediaWithMp4.url,
        thumbnail: mediaWithMp4.thumbnail || null,
        cid: mediaWithMp4.cid || fallbackCid,
        rid: mediaWithMp4.rid || outputOrTurn.rid || '',
        rcid: mediaWithMp4.rcid || outputOrTurn.rcid || '',
        client_ref: client,
        proxy: client.proxy
      });
    }
  }

  return null;
}

function findContributionUrlsInJson(node, collected = []) {
  if (!node) return collected;
  if (typeof node === 'string') {
    if (node.startsWith('https://contribution.usercontent.google.com/')) {
      collected.push(node);
    }
    return collected;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      findContributionUrlsInJson(item, collected);
    }
  } else if (typeof node === 'object') {
    for (const val of Object.values(node)) {
      findContributionUrlsInJson(val, collected);
    }
  }
  return collected;
}

/**
 * Prepara a imagem de referência em um arquivo temporário FORA de STORAGE_DIR (que é público em /media).
 * Aceita somente URL http(s) pública, data URI ou base64; caminhos locais são rejeitados (segurança).
 */
export async function prepareImageFile(imageInput) {
  if (!imageInput || typeof imageInput !== 'string') return null;

  let resolved;
  try {
    resolved = await resolveSafeImageInput(imageInput);
  } catch (err) {
    if (err instanceof UnsafeImageInputError) {
      throw new AppError(err.message, 400, 'INVALID_PARAM_IMAGE');
    }
    throw new AppError(
      `Não foi possível obter a imagem de referência: ${err.message}`,
      400,
      'INVALID_PARAM_IMAGE'
    );
  }
  if (!resolved) return null;

  const tempName = path.join(
    os.tmpdir(),
    `gemini_ref_${Date.now()}_${crypto.randomBytes(8).toString('hex')}${resolved.ext}`
  );
  fs.writeFileSync(tempName, resolved.buffer);
  return { path: tempName, isTemp: true };
}

/**
 * Baixa o .mp4 (e a miniatura) para STORAGE_DIR.
 * O download do vídeo NÃO usa videoObj.save() do SDK: ele perde os cookies no redirect do Google (HTTP 403)
 * e fica em loop infinito em respostas 206. Usamos mediaDownloader (cookies reenviados + validação do MP4).
 * Lança AppError(502) se o vídeo não puder ser baixado, em vez de devolver "sucesso" sem arquivo.
 */
async function persistVideoAssets(videoObj, uniqueName) {
  const destVideoPath = path.join(config.STORAGE_DIR, `${uniqueName}.mp4`);
  const sessionCookies = videoObj.client_ref?.cookies || {};
  let savedVideoPath = null;
  let savedThumbPath = null;

  if (videoObj.url && videoObj.url.startsWith('http')) {
    try {
      console.log('[VIDEO GENERATION] Baixando vídeo .mp4 com cookies da sessão...');
      const dl = await downloadAuthenticatedMedia(videoObj.url, destVideoPath, {
        cookies: sessionCookies,
        cid: videoObj.cid || null,
        kind: 'video',
        timeoutMs: config.GEMINI_TIMEOUT_MS || 300000
      });
      savedVideoPath = dl.path;
      console.log(`[VIDEO GENERATION] Vídeo salvo (${(dl.size / 1024 / 1024).toFixed(2)} MB).`);
    } catch (err) {
      console.error(`[VIDEO GENERATION] Falha ao baixar o .mp4: ${err.message}`);
    }
  }

  if (!savedVideoPath) {
    throw new AppError(
      'O vídeo foi gerado no Gemini, mas não foi possível baixar o arquivo .mp4. ' +
        'Ele continua no histórico da conta: tente novamente via GET /recent-videos' +
        (videoObj.cid ? `?cid=${videoObj.cid}` : '') +
        ' (não consome cota).',
      502,
      'VIDEO_DOWNLOAD_FAILED',
      videoObj.cid ? { cid: videoObj.cid } : null
    );
  }

  if (videoObj.thumbnail && videoObj.thumbnail.startsWith('http')) {
    const destThumbPath = path.join(config.STORAGE_DIR, `${uniqueName}_thumb.jpg`);
    try {
      await downloadAuthenticatedMedia(videoObj.thumbnail, destThumbPath, {
        cookies: sessionCookies,
        kind: 'image',
        timeoutMs: 30000
      });
      savedThumbPath = destThumbPath;
    } catch {
      try {
        await downloadGoogleMedia(videoObj.thumbnail, destThumbPath);
        savedThumbPath = destThumbPath;
      } catch {
        // Miniatura é opcional
      }
    }
  }

  return { savedVideoPath, savedThumbPath };
}

async function extractVideoFromChatByCid(client, cid) {
  if (!cid) return { videoObj: null, text: '' };

  let lastText = '';
  try {
    const turns = await client.readChat(cid, 5);
    if (Array.isArray(turns)) {
      for (const turn of turns) {
        if (turn.role !== 'model') continue;
        if (!lastText && turn.text) {
          lastText = turn.text;
        }
        const found = normalizeVideoOutput(client, turn, cid);
        if (found) {
          return { videoObj: found, text: lastText };
        }
      }
    }
  } catch {
    // Segue para inspeção direta do RPC READ_CHAT (hNvQHb)
  }

  if (typeof client._batchExecute === 'function') {
    try {
      const rpc = {
        rpcid: 'hNvQHb',
        serialize: () => [
          'hNvQHb',
          JSON.stringify([cid, 2, null, 1, [1], [4], null, 1]),
          null,
          'generic'
        ]
      };
      const rawRes = await client._batchExecute([rpc], 1, false, '/app');
      const rawData = typeof rawRes?.data === 'string' ? rawRes.data : '';

      let extractedUrls = [];
      const cleaned = rawData.replace(/^\)\]\}'\s*/, '');
      for (const line of cleaned.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('[')) continue;
        try {
          const outer = JSON.parse(trimmed);
          if (!Array.isArray(outer)) continue;
          for (const frame of outer) {
            if (Array.isArray(frame) && frame[0] === 'wrb.fr' && typeof frame[2] === 'string') {
              const inner = JSON.parse(frame[2]);
              findContributionUrlsInJson(inner, extractedUrls);
            }
          }
        } catch {
          // Ignora linhas auxiliares
        }
      }

      if (extractedUrls.length === 0 && rawData) {
        const unescaped = rawData
          .replace(/\\+u003d/gi, '=')
          .replace(/\\+u0026/gi, '&')
          .replace(/\\+\//g, '/')
          .replace(/\\+"/g, '"');
        const regexMatches = unescaped.match(
          /https:\/\/contribution\.usercontent\.google\.com\/[^\s"'\\]+/g
        );
        if (regexMatches) {
          extractedUrls = regexMatches;
        }
      }

      const uniqueUrls = [...new Set(extractedUrls)];
      if (uniqueUrls.length > 0) {
        const videoUrl =
          uniqueUrls.find((u) => /filename=video|\.mp4/i.test(u)) ||
          (uniqueUrls.length >= 2 ? uniqueUrls[1] : uniqueUrls[0]);
        const thumbUrl = uniqueUrls.find((u) => u !== videoUrl) || null;
        const videoObj = new GeneratedVideo({
          url: videoUrl,
          thumbnail: thumbUrl,
          cid,
          client_ref: client,
          proxy: client.proxy
        });
        return { videoObj, text: lastText };
      }
    } catch {
      // Ignora erro pontual de leitura
    }
  }

  return { videoObj: null, text: lastText };
}

/**
 * Aguarda de forma 100% passiva (apenas leitura de histórico READ_CHAT, zero consumo de cota)
 * a finalização do vídeo em uma conversa já iniciada.
 */
async function pollAsyncVideoGeneration(client, cid, timeoutMs = 300000) {
  if (!cid) return { videoObj: null, text: '' };
  const start = Date.now();
  let latestText = '';

  console.log(
    `[VIDEO GENERATION] Monitorando renderização assíncrona na conversa ${cid} (zero novas requisições de geração)...`
  );

  while (Date.now() - start < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 10000));

    const { videoObj, text } = await extractVideoFromChatByCid(client, cid);
    if (text) {
      latestText = text;
    }

    if (videoObj) {
      return { videoObj, text: latestText };
    }

    // Se o modelo respondeu com erro de limite/recusa definitiva no histórico, encerra a espera
    if (
      latestText &&
      !VIDEO_ASYNC_STARTED_REGEX.test(latestText) &&
      (CAPACITY_LIMIT_REGEX.test(latestText) || VIDEO_DECLINED_REGEX.test(latestText))
    ) {
      return { videoObj: null, text: latestText };
    }
  }

  return { videoObj: null, text: latestText };
}

async function detectNewlyCreatedCid(client, previousCids) {
  try {
    const recentChats = await client.chats();
    const createdNow = recentChats.find((c) => c.cid && !previousCids.has(c.cid));
    return createdNow?.cid || null;
  } catch {
    return null;
  }
}

export async function generateVideo(prompt, options = {}) {
  ensureStorageDirectory();
  const baseUrl = (options.baseUrl || config.BASE_URL).replace(/\/+$/, '');
  const client = await getAuthenticatedGeminiClient();
  const singleShotClient = createSingleAttemptClient(client);

  const discoveredModels = prioritizeDiscoveredModels(await discoverAccountModels(client), {
    forVideo: true
  });
  const resolved = resolveModel(options.model, discoveredModels);

  // Seleciona o modelo principal compatível com Veo na conta ("Auto" por padrão)
  // e permite no máximo 1 fallback seguro APENAS se o 1º modelo falhar por incompatibilidade de plano
  // ANTES de criar qualquer conversa (evitando consumir mais de 1 crédito de vídeo por chamada).
  const primaryModel = resolved || discoveredModels[0] || Model.UNSPECIFIED;
  const candidateModels =
    primaryModel === Model.UNSPECIFIED ? [Model.UNSPECIFIED] : [primaryModel, Model.UNSPECIFIED];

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

    for (const currentModel of candidateModels) {
      const modelLabel =
        currentModel?.display_name || currentModel?.model_name || 'unspecified';

      const previousCids = new Set(
        (await client.chats().catch(() => [])).map((c) => c.cid).filter(Boolean)
      );
      const chat = singleShotClient.newChat({ model: currentModel });

      try {
        console.log(
          `[VIDEO GENERATION] Enviando solicitação única de vídeo (modelo: ${modelLabel}, retries=0)...`
        );
        const response = await chat.generateContent({
          prompt: effectivePrompt,
          files,
          extended_thinking: false
        });

        const directVideo = normalizeVideoOutput(client, response, response?.cid || chat.cid);
        if (directVideo) {
          successfulVideo = directVideo;
          console.log(`[VIDEO GENERATION] Vídeo gerado com sucesso no modelo ${modelLabel}!`);
          break;
        }

        const text = response.text || '';
        lastTextFeedback = text;
        const activeCid =
          response.cid || chat.cid || (await detectNewlyCreatedCid(client, previousCids));

        if (VIDEO_ASYNC_STARTED_REGEX.test(text) && activeCid) {
          const polled = await pollAsyncVideoGeneration(
            client,
            activeCid,
            config.GEMINI_TIMEOUT_MS
          );
          if (polled.videoObj) {
            successfulVideo = polled.videoObj;
            console.log(`[VIDEO GENERATION] Vídeo assíncrono concluído (${activeCid})!`);
            break;
          }
          if (polled.text) {
            lastTextFeedback = polled.text;
          }
        }

        // Nunca tenta outro modelo se uma conversa já foi aberta no servidor
        break;
      } catch (err) {
        const errMsg = err.message || '';

        // Quando o Gemini inicia o Veo em background, o stream HTTP inicial fecha com
        // "Stream interrupted or truncated". Não reenviamos o prompt: apenas fazemos polling no cid criado!
        if (STREAM_ASYNC_CLOSE_REGEX.test(errMsg)) {
          const activeCid = chat.cid || (await detectNewlyCreatedCid(client, previousCids));
          if (activeCid) {
            console.log(
              `[VIDEO GENERATION] Stream inicial encerrado pelo Google com conversa criada (${activeCid}). Aguardando renderização do vídeo...`
            );
            const polled = await pollAsyncVideoGeneration(
              client,
              activeCid,
              config.GEMINI_TIMEOUT_MS
            );
            if (polled.videoObj) {
              successfulVideo = polled.videoObj;
              console.log(`[VIDEO GENERATION] Vídeo recuperado com sucesso da conversa ${activeCid}!`);
              break;
            }
            if (polled.text) {
              lastTextFeedback = polled.text;
            }
          }
          // Jamais retenta após abertura/interrupção de stream para proteger a cota diária
          break;
        }

        // Só permite cair no Model.UNSPECIFIED se o modelo escolhido foi rejeitado imediatamente pelo plano (1097)
        const isPlanRejection = /not available for your account plan|FEATURE_NOT_AVAILABLE/i.test(
          errMsg
        );
        if (isPlanRejection && !chat.cid) {
          console.warn(
            `[VIDEO GENERATION AVISO] Modelo ${modelLabel} indisponível no plano da conta. Tentando modelo padrão...`
          );
          continue;
        }

        lastTextFeedback = errMsg;
        break;
      }
    }

    if (!successfulVideo) {
      const isCapacityLimit = CAPACITY_LIMIT_REGEX.test(lastTextFeedback);
      const isVideoDeclined = !isCapacityLimit && VIDEO_DECLINED_REGEX.test(lastTextFeedback);
      const feedback = lastTextFeedback
        ? ` Resposta do modelo: "${lastTextFeedback.slice(0, 200)}..."`
        : '';

      let message;
      if (isCapacityLimit) {
        message =
          'Limite diário de vídeos da conta atingido ou servidores sobrecarregados. Aguarde a janela de redefinição do limite antes de enviar nova tentativa.';
      } else if (isVideoDeclined) {
        message = `O Gemini não gerou vídeo nesta tentativa.${feedback}`;
      } else {
        message = `Nenhum vídeo foi retornado dentro do tempo limite. Verifique se o vídeo concluiu no histórico do Gemini (GET ${baseUrl}/recent-videos).${feedback}`;
      }

      throw new AppError(
        message,
        isCapacityLimit ? 429 : 422,
        isCapacityLimit ? 'GOOGLE_VIDEO_CAPACITY_LIMIT' : 'NO_VIDEO_GENERATED'
      );
    }

    const uniqueName = `video_${Date.now()}_${crypto.randomBytes(12).toString('hex')}`;
    const { savedVideoPath, savedThumbPath } = await persistVideoAssets(
      successfulVideo,
      uniqueName
    );

    const savedFileName = path.basename(savedVideoPath);

    return {
      videoUrl: `${baseUrl}/media/${savedFileName}`,
      nomeArquivo: savedFileName,
      caminhoLocal: savedVideoPath,
      thumbnailUrl: savedThumbPath ? `${baseUrl}/media/${path.basename(savedThumbPath)}` : null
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

/**
 * Consulta as conversas recentes da conta (sem enviar novos prompts e sem gastar cota)
 * e baixa o vídeo mais recente já pronto no histórico (ou de um cid específico).
 */
export async function recoverLatestVideoFromHistory({
  baseUrl: rawBaseUrl,
  cid = null,
  limit = 5
} = {}) {
  ensureStorageDirectory();
  const baseUrl = (rawBaseUrl || config.BASE_URL).replace(/\/+$/, '');
  const client = await getAuthenticatedGeminiClient();

  const chatsToCheck = cid
    ? [{ cid, title: cid }]
    : (await client.chats()).slice(0, Math.max(1, Math.min(10, limit)));

  for (const chatInfo of chatsToCheck) {
    const { videoObj } = await extractVideoFromChatByCid(client, chatInfo.cid);
    if (videoObj) {
      const uniqueName = `video_${Date.now()}_${crypto.randomBytes(12).toString('hex')}`;
      const { savedVideoPath, savedThumbPath } = await persistVideoAssets(videoObj, uniqueName);
      const savedFileName = path.basename(savedVideoPath);

      return {
        cid: chatInfo.cid,
        tituloConversa: chatInfo.title || null,
        videoUrl: `${baseUrl}/media/${savedFileName}`,
        nomeArquivo: savedFileName,
        thumbnailUrl: savedThumbPath ? `${baseUrl}/media/${path.basename(savedThumbPath)}` : null
      };
    }
  }

  throw new AppError(
    'Nenhum vídeo pronto foi encontrado nas conversas recentes da conta.',
    404,
    'NO_RECENT_VIDEO_FOUND'
  );
}
