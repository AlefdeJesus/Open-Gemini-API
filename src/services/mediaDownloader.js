import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import puppeteer from 'puppeteer-core';
import { findChromeExecutable } from './browser/chromeLocator.js';

/**
 * Download autenticado de mídia do Google (vídeos .mp4 e thumbnails) em 2 camadas:
 *
 *  1. HTTP direto com redirecionamento MANUAL, reenviando o jar de cookies da sessão em cada salto.
 *     (O `axios` do gemini-web-sdk perde os cookies ao seguir o redirect de
 *     contribution.usercontent.google.com → googleusercontent.com e termina em HTTP 403.)
 *  2. Fallback via Chrome headless com `Browser.setDownloadBehavior` (CDP), que baixa
 *     exatamente como o botão "Baixar" da interface web do Gemini.
 *
 * Todo arquivo salvo é validado: um .mp4 precisa conter o átomo `ftyp`; assim nunca gravamos
 * uma página de erro ou uma miniatura .jpg no lugar do vídeo.
 */

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
const MAX_REDIRECTS = 10;
const MIN_VIDEO_BYTES = 20 * 1024;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function buildCookieHeader(cookies = {}) {
  return Object.entries(cookies)
    .filter(([, value]) => typeof value === 'string' && value.length > 0)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

function isAllowedGoogleHost(hostname) {
  return /(^|\.)(google\.com|googleusercontent\.com|googleapis\.com|gstatic\.com)$/i.test(hostname);
}

export function looksLikeMp4(buffer) {
  return Boolean(buffer && buffer.length >= 12 && buffer.subarray(4, 8).toString('latin1') === 'ftyp');
}

export function looksLikeImage(buffer) {
  if (!buffer || buffer.length < 12) return false;
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8;
  const isPng = buffer.subarray(1, 4).toString('latin1') === 'PNG';
  const isWebp = buffer.subarray(8, 12).toString('latin1') === 'WEBP';
  return isJpeg || isPng || isWebp;
}

function isValidFor(kind, buffer) {
  if (kind === 'video') return looksLikeMp4(buffer) && buffer.length >= MIN_VIDEO_BYTES;
  return looksLikeImage(buffer);
}

/**
 * Camada 1: HTTP com cookies reenviados a cada redirecionamento (somente hosts do Google).
 * Retorna { buffer } em sucesso, { pending: true } se o Google respondeu 206/202 (ainda renderizando)
 * ou null em falha definitiva.
 */
async function fetchWithSessionCookies(url, cookies, kind) {
  const cookieHeader = buildCookieHeader(cookies);
  let currentUrl = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== 'https:' || !isAllowedGoogleHost(parsed.hostname)) {
      return null;
    }

    const response = await fetch(currentUrl, {
      redirect: 'manual',
      headers: {
        'User-Agent': USER_AGENT,
        Origin: 'https://gemini.google.com',
        Referer: 'https://gemini.google.com/',
        'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
        ...(cookieHeader ? { Cookie: cookieHeader } : {})
      }
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) return null;
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    if (response.status === 202 || response.status === 206) {
      // 206 sem header Range: o SDK usa esse código para "ainda renderizando"
      const partial = Buffer.from(await response.arrayBuffer());
      if (response.status === 206 && isValidFor(kind, partial)) return { buffer: partial };
      return { pending: true };
    }

    if (response.status !== 200) {
      console.warn(`[MEDIA DOWNLOADER] HTTP ${response.status} em ${parsed.hostname}`);
      return null;
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    return isValidFor(kind, buffer) ? { buffer } : null;
  }

  return null;
}

/**
 * Camada 2: Chrome headless baixando como um usuário (CDP Browser.setDownloadBehavior).
 */
async function downloadViaChromeBrowser(url, cookies, { timeoutMs }) {
  const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-dl-'));
  const browser = await puppeteer.launch({
    executablePath: findChromeExecutable(),
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
  });

  try {
    const page = await browser.newPage();
    await page.setUserAgent(USER_AGENT);

    const cookieList = Object.entries(cookies)
      .filter(([, value]) => typeof value === 'string' && value.length > 0)
      .flatMap(([name, value]) =>
        ['.google.com', '.googleusercontent.com'].map((domain) => ({
          name,
          value,
          domain,
          path: '/',
          secure: true
        }))
      );
    if (cookieList.length > 0) {
      await page.setCookie(...cookieList).catch(() => {});
    }

    const cdp = await browser.target().createCDPSession();
    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir,
      eventsEnabled: true
    });

    // Navegar para uma URL de download aborta a navegação (net::ERR_ABORTED): é esperado.
    page.goto(url, { waitUntil: 'load', timeout: timeoutMs }).catch(() => {});

    const deadline = Date.now() + timeoutMs;
    let lastSize = -1;
    while (Date.now() < deadline) {
      await sleep(2000);
      const files = fs.readdirSync(downloadDir);
      const finished = files.find((f) => !f.endsWith('.crdownload') && !f.endsWith('.tmp'));
      if (finished) {
        const fullPath = path.join(downloadDir, finished);
        const size = fs.statSync(fullPath).size;
        if (size > 0 && size === lastSize) {
          return fs.readFileSync(fullPath);
        }
        lastSize = size;
      }
    }
    return null;
  } finally {
    await browser.close().catch(() => {});
    fs.rmSync(downloadDir, { recursive: true, force: true });
  }
}

/**
 * Baixa mídia do Google com cookies da sessão e valida o conteúdo antes de gravar.
 * @param {string} url
 * @param {string} destPath
 * @param {{ cookies?: Record<string,string>, kind?: 'video'|'image', timeoutMs?: number, pollIntervalMs?: number }} options
 */
export async function downloadAuthenticatedMedia(url, destPath, options = {}) {
  const { cookies = {}, kind = 'video', timeoutMs = 300000, pollIntervalMs = 10000 } = options;
  const deadline = Date.now() + timeoutMs;
  let buffer = null;

  while (Date.now() < deadline) {
    let result = null;
    try {
      result = await fetchWithSessionCookies(url, cookies, kind);
    } catch (err) {
      console.warn(`[MEDIA DOWNLOADER] Falha HTTP direta (${err.message}).`);
    }

    if (result?.buffer) {
      buffer = result.buffer;
      break;
    }
    if (result?.pending) {
      console.log('[MEDIA DOWNLOADER] Mídia ainda em renderização no Google. Nova tentativa em 10s...');
      await sleep(pollIntervalMs);
      continue;
    }
    break;
  }

  if (!buffer) {
    console.warn('[MEDIA DOWNLOADER] HTTP direto não obteve o arquivo. Tentando via Chrome headless...');
    const viaBrowser = await downloadViaChromeBrowser(url, cookies, {
      timeoutMs: Math.max(30000, Math.min(180000, deadline - Date.now()))
    }).catch((err) => {
      console.warn(`[MEDIA DOWNLOADER] Fallback via Chrome falhou: ${err.message}`);
      return null;
    });
    if (viaBrowser && isValidFor(kind, viaBrowser)) {
      buffer = viaBrowser;
    }
  }

  if (!buffer) {
    throw new Error(`Não foi possível baixar um arquivo ${kind === 'video' ? '.mp4' : 'de imagem'} válido.`);
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, buffer);
  return { path: destPath, size: buffer.length };
}

export function newMediaBaseName(prefix = 'video') {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}
