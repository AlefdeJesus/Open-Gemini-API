import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import puppeteer from 'puppeteer-core';
import config from '../config/env.js';
import { findChromeExecutable } from './browser/chromeLocator.js';
import { getChromeTlsArgs, runWithChromeProfileLock } from './browser/chromeProfileLock.js';
import { buildPuppeteerCookies } from './session/sessionStore.js';

/**
 * Download autenticado de mídia do Google (vídeos .mp4 do Veo e miniaturas) em 2 camadas:
 *
 *  1. HTTP direto com redirecionamento MANUAL, sem cabeçalho `Origin` (evitando bloqueio CORS 403
 *     em `contribution.usercontent.google.com`) e preservando novos `Set-Cookie` a cada salto.
 *  2. Perfil autenticado do Chrome (`CHROME_PROFILE_DIR`) via Puppeteer + CDP:
 *     abre a conversa `https://gemini.google.com/app/<cid>` já logada na conta Google,
 *     intercepta o stream MP4, aciona o botão nativo de download do player / link `<a download>`
 *     e aguarda o arquivo `.mp4` completo em disco.
 *
 * Todo arquivo salvo é validado: um .mp4 precisa conter o átomo `ftyp` e tamanho mínimo real.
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

function mergeSetCookieHeaders(cookieJar, response) {
  const rawSetCookies =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean);

  for (const line of rawSetCookies) {
    const firstPart = String(line).split(';')[0];
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx > 0) {
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      if (name && value) {
        cookieJar[name] = value;
      }
    }
  }
}

function isAllowedGoogleHost(hostname) {
  return /(^|\.)(google\.com|googleusercontent\.com|googleapis\.com|gstatic\.com|googlevideo\.com)$/i.test(
    hostname
  );
}

export function looksLikeMp4(buffer) {
  return Boolean(
    buffer && buffer.length >= 12 && buffer.subarray(4, 8).toString('latin1') === 'ftyp'
  );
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
 * Camada 1: HTTP simulando navegação top-level (sem `Origin`, que causa 403 em usercontent.google.com)
 * e acumulando cookies `Set-Cookie` recebidos nos redirecionamentos SSO.
 */
async function fetchWithSessionCookies(url, cookies, kind) {
  const jar = { ...(cookies || {}) };
  let currentUrl = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== 'https:' || !isAllowedGoogleHost(parsed.hostname)) {
      return null;
    }

    const cookieHeader = buildCookieHeader(jar);
    const response = await fetch(currentUrl, {
      redirect: 'manual',
      headers: {
        'User-Agent': USER_AGENT,
        Referer: 'https://gemini.google.com/',
        Accept:
          kind === 'video'
            ? 'video/mp4,video/*;q=0.9,application/octet-stream;q=0.8,*/*;q=0.5'
            : 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-site',
        'Upgrade-Insecure-Requests': '1',
        ...(cookieHeader ? { Cookie: cookieHeader } : {})
      }
    });

    mergeSetCookieHeaders(jar, response);

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) return null;
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    if (response.status === 202 || response.status === 206) {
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

function readCompletedMp4FromDir(downloadDir, kind) {
  try {
    const files = fs.readdirSync(downloadDir);
    const hasActiveDownload = files.some((f) => f.endsWith('.crdownload') || f.endsWith('.tmp'));
    if (hasActiveDownload) return { downloading: true, buffer: null };

    for (const file of files) {
      const fullPath = path.join(downloadDir, file);
      const stat = fs.statSync(fullPath);
      if (stat.isFile() && stat.size > 0) {
        const buf = fs.readFileSync(fullPath);
        if (isValidFor(kind, buf)) {
          return { downloading: false, buffer: buf };
        }
      }
    }
  } catch {
    // Diretório ainda vazio ou em transição
  }
  return { downloading: false, buffer: null };
}

async function waitForDownloadResult(getCapturedBuffer, downloadDir, kind, waitMs) {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(1500);
    const intercepted = getCapturedBuffer();
    if (intercepted && isValidFor(kind, intercepted)) {
      return intercepted;
    }
    const diskCheck = readCompletedMp4FromDir(downloadDir, kind);
    if (diskCheck.buffer) {
      return diskCheck.buffer;
    }
  }
  return null;
}

/**
 * Camada 2: Usa o perfil autenticado do Chrome (`CHROME_PROFILE_DIR`), onde a conta Google
 * já possui sessão completa em `gemini.google.com`, `accounts.google.com` e `usercontent.google.com`.
 */
async function downloadViaChromeProfile(url, cookies, { cid = null, kind = 'video', timeoutMs = 120000 }) {
  return runWithChromeProfileLock(async () => {
    const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-dl-'));
    if (!fs.existsSync(config.CHROME_PROFILE_DIR)) {
      fs.mkdirSync(config.CHROME_PROFILE_DIR, { recursive: true });
    }

    const browser = await puppeteer.launch({
      executablePath: findChromeExecutable(),
      headless: 'new',
      userDataDir: config.CHROME_PROFILE_DIR,
      ignoreDefaultArgs: ['--enable-automation'],
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
        '--no-first-run',
        '--disable-infobars',
        '--window-size=1280,800',
        ...getChromeTlsArgs(),
        ...(process.platform === 'linux' ? ['--disable-gpu'] : [])
      ]
    });

    let interceptedBuffer = null;

    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 800 });
      await page.setUserAgent(USER_AGENT);

      await page.evaluateOnNewDocument(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      });

      // Se o perfil do Chrome estiver vazio (ex: VPS configurada via cookies manuais no .env),
      // semeia os cookies da sessão antes de abrir o Gemini.
      const existingCookies = await page
        .cookies('https://gemini.google.com', 'https://google.com')
        .catch(() => []);
      if (!existingCookies.some((c) => c.name === '__Secure-1PSID' && c.value)) {
        const seedCookies = buildPuppeteerCookies(['.google.com', '.googleusercontent.com'], {
          syncFromDisk: true
        });
        if (seedCookies.length > 0) {
          await page.setCookie(...seedCookies).catch(() => {});
        }
      }

      const browserCdp = await browser.target().createCDPSession();
      await browserCdp.send('Browser.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: downloadDir,
        eventsEnabled: true
      });

      // Intercepta respostas binárias completas de vídeo carregadas pelo player <video> da página
      page.on('response', async (resp) => {
        try {
          if (interceptedBuffer) return;
          const status = resp.status();
          if (status !== 200 && status !== 206) return;

          const headers = resp.headers();
          const ctype = (headers['content-type'] || '').toLowerCase();
          const respUrl = resp.url();
          const isVideoCandidate =
            ctype.includes('video/') ||
            respUrl.includes('filename=video') ||
            respUrl.includes('contribution.usercontent.google.com/download');

          if (!isVideoCandidate) return;

          if (status === 206) {
            const range = headers['content-range'] || '';
            const match = range.match(/bytes\s+0-(\d+)\/(\d+)/i);
            if (!match || Number(match[1]) + 1 < Number(match[2])) {
              return;
            }
          }

          const buf = await resp.buffer();
          if (isValidFor(kind, buf)) {
            console.log(
              `[MEDIA DOWNLOADER] Stream de vídeo capturado pela rede do Chrome (${(buf.length / 1024 / 1024).toFixed(2)} MB).`
            );
            interceptedBuffer = buf;
          }
        } catch {
          // Ignora respostas abortadas pela troca de aba/download
        }
      });

      const cidSlug = cid ? String(cid).replace(/^c_/, '') : '';
      const targetGeminiUrl = cidSlug
        ? `https://gemini.google.com/app/${cidSlug}`
        : 'https://gemini.google.com/app';

      console.log(`[MEDIA DOWNLOADER] Abrindo sessão autenticada no Chrome (${targetGeminiUrl})...`);
      await page
        .goto(targetGeminiUrl, { waitUntil: 'networkidle2', timeout: 35000 })
        .catch(() => page.goto(targetGeminiUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {}));

      // Aguarda renderização do player <video> na conversa (até 20s)
      await page
        .waitForSelector(
          'video, mat-icon[fonticon="download"], button[aria-label*="Baixar"], button[aria-label*="Download"]',
          { timeout: 20000 }
        )
        .catch(() => {});
      await sleep(2000);

      const pageVideoInfo = await page
        .evaluate(async () => {
          const videoEl = document.querySelector('video');
          const rawSrc =
            videoEl?.currentSrc ||
            videoEl?.getAttribute('src') ||
            videoEl?.querySelector('source')?.getAttribute('src') ||
            null;

          // Caso 1: O Gemini Web carregou o MP4 em memória via blob: URL — lemos os bytes direto da RAM!
          if (rawSrc && rawSrc.startsWith('blob:')) {
            try {
              const blobResp = await fetch(rawSrc);
              const ab = await blobResp.arrayBuffer();
              if (ab && ab.byteLength > 20480) {
                const bytes = new Uint8Array(ab);
                let binary = '';
                const chunkSize = 0x8000;
                for (let i = 0; i < bytes.length; i += chunkSize) {
                  binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
                }
                return {
                  blobBase64: btoa(binary),
                  videoSrc: null,
                  clickedNativeDownload: false
                };
              }
            } catch {
              // Continua para o botão nativo de download
            }
          }

          // Caso 2: Procura o botão nativo de download do card de vídeo (ícone Material / aria-label)
          const buttons = Array.from(document.querySelectorAll('button, a[download]'));
          const dlBtn = buttons.find((btn) => {
            const label = (
              (btn.getAttribute('aria-label') || '') +
              ' ' +
              (btn.getAttribute('mattooltip') || '') +
              ' ' +
              (btn.getAttribute('data-test-id') || '')
            ).toLowerCase();
            const iconEl = btn.querySelector(
              'mat-icon[fonticon="download"], mat-icon[data-mat-icon-name="download"], mat-icon, .google-symbols'
            );
            const iconName = (
              (iconEl?.getAttribute('fonticon') || '') +
              ' ' +
              (iconEl?.getAttribute('data-mat-icon-name') || '') +
              ' ' +
              (iconEl?.textContent || '')
            )
              .trim()
              .toLowerCase();

            return (
              label.includes('baixar') ||
              label.includes('download') ||
              iconName === 'download' ||
              iconName.split(/\s+/).includes('download')
            );
          });

          if (dlBtn) {
            dlBtn.click();
          }

          return {
            blobBase64: null,
            videoSrc: rawSrc && rawSrc.startsWith('http') ? rawSrc : null,
            clickedNativeDownload: Boolean(dlBtn)
          };
        })
        .catch(() => ({ blobBase64: null, videoSrc: null, clickedNativeDownload: false }));

      if (pageVideoInfo.blobBase64) {
        const blobBuf = Buffer.from(pageVideoInfo.blobBase64, 'base64');
        if (isValidFor(kind, blobBuf)) {
          console.log(
            `[MEDIA DOWNLOADER] Vídeo extraído diretamente do player blob: (${(blobBuf.length / 1024 / 1024).toFixed(2)} MB).`
          );
          return blobBuf;
        }
      }

      if (pageVideoInfo.clickedNativeDownload) {
        console.log('[MEDIA DOWNLOADER] Botão nativo de download acionado na conversa. Aguardando arquivo...');
        const fromButton = await waitForDownloadResult(
          () => interceptedBuffer,
          downloadDir,
          kind,
          Math.min(45000, timeoutMs)
        );
        if (fromButton) return fromButton;
      }

      if (interceptedBuffer && isValidFor(kind, interceptedBuffer)) {
        return interceptedBuffer;
      }

      // Estratégia 2B: Dispara clique em <a download> dentro da origem gemini.google.com
      // (envia Referer correto e usa todos os cookies SSO da conta Google para usercontent.google.com)
      const effectiveDownloadUrl = pageVideoInfo.videoSrc || url;
      console.log('[MEDIA DOWNLOADER] Disparando download autenticado via link interno no navegador...');
      await page
        .evaluate((dlUrl) => {
          const a = document.createElement('a');
          a.href = dlUrl;
          a.download = 'video.mp4';
          a.rel = 'noopener';
          document.body.appendChild(a);
          a.click();
          a.remove();
        }, effectiveDownloadUrl)
        .catch(() => {});

      const fromAnchor = await waitForDownloadResult(
        () => interceptedBuffer,
        downloadDir,
        kind,
        Math.min(45000, timeoutMs)
      );
      if (fromAnchor) return fromAnchor;

      // Estratégia 2C: Navegação direta em nova aba do mesmo perfil autenticado
      const dlPage = await browser.newPage();
      await dlPage.setUserAgent(USER_AGENT);
      dlPage.goto(effectiveDownloadUrl, { waitUntil: 'load', timeout: 30000 }).catch(() => {});

      const fromDirectTab = await waitForDownloadResult(
        () => interceptedBuffer,
        downloadDir,
        kind,
        Math.min(45000, timeoutMs)
      );
      return fromDirectTab;
    } finally {
      await browser.close().catch(() => {});
      fs.rmSync(downloadDir, { recursive: true, force: true });
    }
  });
}

/**
 * Baixa mídia do Google com cookies da sessão e valida o conteúdo antes de gravar.
 * @param {string} url
 * @param {string} destPath
 * @param {{ cookies?: Record<string,string>, cid?: string|null, kind?: 'video'|'image', timeoutMs?: number, pollIntervalMs?: number }} options
 */
export async function downloadAuthenticatedMedia(url, destPath, options = {}) {
  const {
    cookies = {},
    cid = null,
    kind = 'video',
    timeoutMs = 300000,
    pollIntervalMs = 10000
  } = options;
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
    console.warn('[MEDIA DOWNLOADER] HTTP direto não obteve o arquivo. Usando perfil autenticado do Chrome...');
    const viaBrowser = await downloadViaChromeProfile(url, cookies, {
      cid,
      kind,
      timeoutMs: Math.max(60000, Math.min(180000, deadline - Date.now()))
    }).catch((err) => {
      console.warn(`[MEDIA DOWNLOADER] Download via Chrome autenticado falhou: ${err.message}`);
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
