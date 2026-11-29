import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import config from '../../config/env.js';
import { withChromeProfileLock } from '../cookieRefresher.js';
import { buildPuppeteerCookies } from '../session/sessionStore.js';
import { findChromeExecutable } from './chromeLocator.js';

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';

const CAPACITY_OR_DECLINED_REGEX =
  /pico de demanda|não posso gerar mais vídeos|muitas solicitações|too many requests|tente de novo mais tarde|try again later|limite de uso|high demand|não consigo gerar (?:ou renderizar )?(?:arquivos de )?vídeo|can(?:'|no)t (?:generate|create|render) (?:video|videos)|atualizar sua assinatura|gemini\.google\/subscriptions/i;

async function launchAuthenticatedBrowser(chromePath) {
  const baseArgs = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-blink-features=AutomationControlled',
    '--no-first-run',
    '--disable-infobars',
    '--window-size=1280,800',
    ...(process.platform === 'linux' ? ['--disable-gpu'] : [])
  ];

  try {
    if (!fs.existsSync(config.CHROME_PROFILE_DIR)) {
      fs.mkdirSync(config.CHROME_PROFILE_DIR, { recursive: true });
    }
    return await puppeteer.launch({
      executablePath: chromePath,
      headless: 'new',
      defaultViewport: { width: 1280, height: 800 },
      userDataDir: config.CHROME_PROFILE_DIR,
      ignoreDefaultArgs: ['--enable-automation'],
      args: baseArgs
    });
  } catch (err) {
    console.warn(
      `[VIDEO UI] Perfil principal ocupado (${err.message}). Iniciando contexto isolado com cookies...`
    );
    return puppeteer.launch({
      executablePath: chromePath,
      headless: 'new',
      defaultViewport: { width: 1280, height: 800 },
      ignoreDefaultArgs: ['--enable-automation'],
      args: baseArgs
    });
  }
}

async function isVideoToolSelected(page) {
  return page.evaluate(() => {
    const bodyText = document.body?.innerText || '';
    const hasVideoPlaceholder =
      /descreva seu v[íi]deo|describe your video/i.test(bodyText) ||
      Boolean(
        document.querySelector(
          '[placeholder*="vídeo" i], [placeholder*="video" i], [aria-label*="Descreva seu vídeo" i], [aria-label*="Describe your video" i], [data-placeholder*="vídeo" i], [data-placeholder*="video" i]'
        )
      );

    const hasVideoAspectControls = Array.from(
      document.querySelectorAll('button, [role="button"]')
    ).some((el) =>
      /^(?:paisagem|retrato|landscape|portrait|formato|format)$/i.test(
        (el.innerText || el.textContent || '').trim()
      )
    );

    // Verifica também se o chip "Vídeos" já está selecionado dentro da barra do compositor
    const inputEl = document.querySelector(
      'rich-textarea, div[contenteditable="true"], textarea'
    );
    const composerRoot =
      inputEl?.closest(
        'form, .input-area-container, .input-box, [class*="input-area"], [class*="composer"]'
      ) || null;
    const hasComposerVideoChip = composerRoot
      ? Array.from(
          composerRoot.querySelectorAll('button, [role="button"], mat-chip, [class*="chip"]')
        ).some((el) => {
          const clean = (el.innerText || el.textContent || '')
            .replace(/\b(?:close|cancel|clear|fechar|remover)\b/gi, '')
            .trim();
          return /^(?:v[íi]deos?|videos?)$/i.test(clean);
        })
      : false;

    return hasVideoPlaceholder || hasVideoAspectControls || hasComposerVideoChip;
  }).catch(() => false);
}

/**
 * Procura e clica em um item de interface cujo rótulo limpo (ignorando ligaduras de <mat-icon>)
 * corresponda ao padrão informado.
 */
async function clickUiItemByCleanLabel(page, regexSource) {
  return page.evaluate((pattern) => {
    const regex = new RegExp(pattern, 'i');

    function getCleanLabel(el) {
      const clone = el.cloneNode(true);
      const icons = clone.querySelectorAll(
        'mat-icon, .material-icons, .google-symbols, .mat-icon, svg, [aria-hidden="true"]'
      );
      for (const icon of icons) {
        icon.remove();
      }
      return (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
    }

    const selectors = [
      '.cdk-overlay-container [role="menuitem"]',
      '.cdk-overlay-container [role="menuitemradio"]',
      '.cdk-overlay-container [role="option"]',
      '.cdk-overlay-container button',
      '.cdk-overlay-container [role="button"]',
      '.cdk-overlay-container li',
      '[role="menu"] [role="menuitem"]',
      '[role="menu"] button',
      '[role="listbox"] [role="option"]',
      'mat-chip-option',
      'mat-chip',
      'button',
      '[role="button"]',
      '[role="menuitem"]',
      '[role="option"]',
      'span',
      'div'
    ].join(', ');

    const elements = Array.from(document.querySelectorAll(selectors));

    for (const el of elements) {
      if (el.closest('nav, aside, [role="navigation"], a[href*="/app/"]')) continue;
      if (el.closest('message-content, model-response, [data-message-author-role]')) continue;

      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;

      // Para spans/divs genéricos, só avalia elementos folha/curtos para não clicar no container inteiro
      if ((el.tagName === 'SPAN' || el.tagName === 'DIV') && el.children.length > 3) {
        continue;
      }

      const cleanText = getCleanLabel(el);
      const aria = (el.getAttribute('aria-label') || '').trim();
      const tooltip = (el.getAttribute('mattooltip') || el.getAttribute('title') || '').trim();

      if (
        (cleanText && cleanText.length <= 60 && regex.test(cleanText)) ||
        (aria && regex.test(aria)) ||
        (tooltip && regex.test(tooltip))
      ) {
        const clickable =
          el.closest(
            'button, [role="menuitem"], [role="menuitemradio"], [role="option"], [role="button"], mat-chip-option, mat-chip, li'
          ) || el;
        clickable.click();
        return cleanText || aria || tooltip || 'clicked';
      }
    }

    return null;
  }, regexSource);
}

async function listVisibleMenuLabels(page) {
  return page.evaluate(() => {
    function getCleanLabel(el) {
      const clone = el.cloneNode(true);
      for (const icon of clone.querySelectorAll('mat-icon, .material-icons, .google-symbols, svg')) {
        icon.remove();
      }
      return (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
    }

    const items = Array.from(
      document.querySelectorAll(
        '.cdk-overlay-container button, .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="option"], [role="menu"] *, [role="listbox"] *, mat-chip-option, mat-chip'
      )
    );

    const labels = [];
    for (const el of items) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const text = getCleanLabel(el);
      if (text && text.length <= 50 && !labels.includes(text)) {
        labels.push(text);
      }
    }
    return labels.slice(0, 15);
  }).catch(() => []);
}

async function selectVideoToolInUi(page, aspectRatio) {
  if (await isVideoToolSelected(page)) {
    console.log('[VIDEO UI] Ferramenta "Vídeos" já está ativa na página.');
    return true;
  }

  const videoPattern =
    '^(?:v[íi]deos?|criar\\s+v[íi]deos?|gerar\\s+v[íi]deos?|videos?|create\\s+videos?|generate\\s+videos?|veo)(?:\\s+novo|\\s+new)?$';

  // 1. Tenta clicar diretamente no chip/botão "Vídeos" caso já esteja visível na página
  let clicked = await clickUiItemByCleanLabel(page, videoPattern);
  if (clicked) {
    console.log(`[VIDEO UI] Botão direto de vídeo clicado ("${clicked}").`);
    await new Promise((r) => setTimeout(r, 1200));
  }

  // 2. Se ainda não ativou, abre o botão "Ferramentas" ou "Envio e ferramentas" (+) no compositor
  if (!(await isVideoToolSelected(page))) {
    const composerButtons = await page.evaluate(() => {
      const inputEl = document.querySelector(
        'rich-textarea, div[contenteditable="true"], textarea'
      );
      const composerRoot =
        inputEl?.closest(
          'form, .input-area-container, .input-box, [class*="input-area"], [class*="composer"]'
        ) || document;

      const btns = Array.from(composerRoot.querySelectorAll('button, [role="button"]'));
      return btns
        .map((b, idx) => ({
          idx,
          text: (b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim(),
          aria: (b.getAttribute('aria-label') || '').trim()
        }))
        .filter((b) => b.text || b.aria);
    });

    // Tenta primeiro um botão específico de "Ferramentas"/"Tools", depois "Envio e ferramentas"/"+"
    const menuTrigger = await page.evaluate(() => {
      const inputEl = document.querySelector(
        'rich-textarea, div[contenteditable="true"], textarea'
      );
      const composerRoot =
        inputEl?.closest(
          'form, .input-area-container, .input-box, [class*="input-area"], [class*="composer"]'
        ) || document;

      const buttons = Array.from(composerRoot.querySelectorAll('button, [role="button"]'));

      // Prioridade 1: botão dedicado "Ferramentas" / "Tools" (se separado do "+")
      for (const btn of buttons) {
        const text = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim();
        const aria = (btn.getAttribute('aria-label') || '').trim();
        if (/^(?:ferramentas|tools)$/i.test(text) || /^(?:ferramentas|tools)$/i.test(aria)) {
          btn.click();
          return aria || text;
        }
      }

      // Prioridade 2: botão "Envio e ferramentas" / "Adicionar" / "+"
      for (const btn of buttons) {
        const text = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim();
        const aria = (btn.getAttribute('aria-label') || '').trim();
        if (
          /ferramentas|tools|adicionar|add|mais op[çc][õo]es|more options/i.test(aria) ||
          /^(?:\+|add|ferramentas|tools|widgets|tune)$/i.test(text)
        ) {
          btn.click();
          return aria || text || '+';
        }
      }
      return null;
    });

    if (menuTrigger) {
      console.log(`[VIDEO UI] Menu do compositor aberto ("${menuTrigger}"). Buscando opção "Vídeos"...`);
      await new Promise((r) => setTimeout(r, 1000));

      const visibleMenuItems = await listVisibleMenuLabels(page);
      if (visibleMenuItems.length > 0) {
        console.log(`[VIDEO UI] Opções visíveis no menu: ${visibleMenuItems.join(' | ')}`);
      } else if (composerButtons.length > 0) {
        console.log(
          `[VIDEO UI] Botões no compositor: ${composerButtons.map((b) => b.aria || b.text).join(' | ')}`
        );
      }

      clicked =
        (await clickUiItemByCleanLabel(page, videoPattern)) ||
        (await clickUiItemByCleanLabel(
          page,
          '(?:criar\\s+v[íi]deos?|gerar\\s+v[íi]deos?|create\\s+videos?|v[íi]deos?\\s+com\\s+veo|^v[íi]deos?$)'
        ));

      if (clicked) {
        console.log(`[VIDEO UI] Opção de vídeo selecionada ("${clicked}").`);
        await new Promise((r) => setTimeout(r, 1200));
      }
    }
  }

  // 3. Configura proporção Retrato (9:16) se solicitado (padrão da UI já é Paisagem 16:9)
  if (aspectRatio && /9:16|retrato|portrait|vertical/i.test(String(aspectRatio))) {
    const openedAspect = await clickUiItemByCleanLabel(page, '^(?:paisagem|landscape)$');
    if (openedAspect) {
      await new Promise((r) => setTimeout(r, 600));
      await clickUiItemByCleanLabel(page, '^(?:retrato|portrait|9:16)$');
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  const active = await isVideoToolSelected(page);
  console.log(`[VIDEO UI] Status do modo Vídeos após seleção: ${active ? 'ATIVO' : 'NÃO CONFIRMADO'}`);
  return active;
}

/**
 * Insere e envia o prompt sem utilizar innerHTML (compatível com TrustedHTML CSP do Google).
 */
async function submitPromptInUi(page, promptText) {
  const inputSelector =
    'rich-textarea div[contenteditable="true"], div[contenteditable="true"][role="textbox"], div[contenteditable="true"], textarea';

  await page.waitForSelector(inputSelector, { timeout: 15000 });
  const inputHandle = await page.$(inputSelector);
  if (!inputHandle) {
    throw new Error('Campo de texto do Gemini não encontrado na página.');
  }

  await inputHandle.click();
  await new Promise((r) => setTimeout(r, 250));

  // Limpa qualquer texto prévio usando comandos de edição nativos compatíveis com Trusted Types
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return;
    el.focus();
    document.execCommand('selectAll', false, null);
    document.execCommand('delete', false, null);
  }, inputSelector);

  // Digita via teclado do Puppeteer para acionar todos os listeners nativos do editor Quill/Angular
  await page.keyboard.type(promptText, { delay: 8 });
  await new Promise((r) => setTimeout(r, 600));

  const clickedSend = await page.evaluate(() => {
    const sendButtons = Array.from(
      document.querySelectorAll(
        'button[aria-label*="Enviar" i], button[aria-label*="Send" i], button.send-button, button[mattooltip*="Enviar" i], button[mattooltip*="Send" i]'
      )
    );
    for (const btn of sendButtons) {
      if (!btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
        btn.click();
        return true;
      }
    }
    return false;
  });

  if (!clickedSend) {
    await page.keyboard.press('Enter');
  }
}

async function extractDomVideoOrTextState(page) {
  return page.evaluate(() => {
    const videoEl = document.querySelector('video[src], video source[src]');
    const videoSrc = videoEl ? videoEl.getAttribute('src') || videoEl.src : null;

    const downloadLink = document.querySelector(
      'a[download][href*="googleusercontent"], a[href*="contribution.usercontent.google.com"]'
    );
    const downloadHref = downloadLink ? downloadLink.href : null;

    const modelMessages = Array.from(
      document.querySelectorAll(
        'message-content, model-response .model-response-text, [data-message-author-role="model"], .response-content'
      )
    );
    const lastMessageEl = modelMessages[modelMessages.length - 1];
    const lastText = lastMessageEl ? (lastMessageEl.innerText || '').trim() : '';

    const isBusy = Boolean(
      document.querySelector(
        '[aria-busy="true"], mat-progress-bar, mat-spinner, button[aria-label*="Parar" i], button[aria-label*="Stop" i]'
      )
    );

    return {
      videoUrl: downloadHref || videoSrc || null,
      lastText,
      isBusy
    };
  }).catch(() => ({ videoUrl: null, lastText: '', isBusy: false }));
}

export async function generateVideoViaBrowserUi(
  prompt,
  { destVideoPath, client, aspectRatio } = {}
) {
  return withChromeProfileLock(async () => {
    const chromePath = findChromeExecutable();
    const browser = await launchAuthenticatedBrowser(chromePath);

    let capturedVideoBuffer = null;
    let capturedVideoUrl = null;
    let capturedCid = null;

    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 800 });
      await page.setUserAgent(DEFAULT_USER_AGENT);

      await page.evaluateOnNewDocument(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      });

      const seedCookies = buildPuppeteerCookies(['.google.com', '.googleusercontent.com'], {
        syncFromDisk: true
      });
      if (seedCookies.length > 0) {
        await page.setCookie(...seedCookies).catch(() => {});
      }

      page.on('response', async (resp) => {
        try {
          const url = resp.url();
          const cType = (resp.headers()['content-type'] || '').toLowerCase();

          if (
            (cType.startsWith('video/') || url.includes('contribution.usercontent.google.com')) &&
            (resp.status() === 200 || resp.status() === 206)
          ) {
            if (!capturedVideoUrl && url.startsWith('http')) {
              capturedVideoUrl = url;
            }
            const buf = await resp.buffer().catch(() => null);
            if (buf && buf.length > 50000 && (!capturedVideoBuffer || buf.length > capturedVideoBuffer.length)) {
              capturedVideoBuffer = buf;
              console.log(`[VIDEO UI] Stream de vídeo capturado da rede (${buf.length} bytes).`);
            }
          }
        } catch {
          // Ignora respostas de rede já descartadas
        }
      });

      console.log('[VIDEO UI] Abrindo https://gemini.google.com/app?hl=pt-BR...');
      await page
        .goto('https://gemini.google.com/app?hl=pt-BR', {
          waitUntil: 'networkidle2',
          timeout: 45000
        })
        .catch(() =>
          page.goto('https://gemini.google.com/app?hl=pt-BR', {
            waitUntil: 'domcontentloaded',
            timeout: 30000
          })
        );

      await new Promise((r) => setTimeout(r, 2000));

      await selectVideoToolInUi(page, aspectRatio);
      console.log('[VIDEO UI] Enviando prompt no compositor de vídeo...');
      await submitPromptInUi(page, prompt);

      const startTime = Date.now();
      const maxTimeoutMs = config.GEMINI_TIMEOUT_MS || 300000;
      let pollCount = 0;
      let lastModelText = '';

      while (Date.now() - startTime < maxTimeoutMs) {
        await new Promise((r) => setTimeout(r, 3500));
        pollCount++;

        const currentUrl = page.url();
        const urlCidMatch = currentUrl.match(/\/app\/([a-zA-Z0-9_-]{8,})/);
        if (urlCidMatch && !capturedCid) {
          capturedCid = urlCidMatch[1].startsWith('c_') ? urlCidMatch[1] : `c_${urlCidMatch[1]}`;
          console.log(`[VIDEO UI] Conversa de vídeo iniciada (cid=${capturedCid}). Aguardando renderização...`);
        }

        if (capturedVideoBuffer && destVideoPath) {
          fs.writeFileSync(destVideoPath, capturedVideoBuffer);
          return {
            savedVideoPath: destVideoPath,
            videoUrl: capturedVideoUrl,
            thumbnailUrl: null,
            text: lastModelText
          };
        }

        const domState = await extractDomVideoOrTextState(page);
        if (domState.lastText) {
          lastModelText = domState.lastText;
        }

        if (domState.videoUrl) {
          console.log(`[VIDEO UI] Elemento de vídeo detectado na página: ${domState.videoUrl.slice(0, 80)}...`);
          const fetchedBytes = await page
            .evaluate(async (vUrl) => {
              try {
                const res = await fetch(vUrl, { credentials: 'include' });
                if (!res.ok) return null;
                const ab = await res.arrayBuffer();
                return ab && ab.byteLength > 50000 ? Array.from(new Uint8Array(ab)) : null;
              } catch {
                return null;
              }
            }, domState.videoUrl)
            .catch(() => null);

          if (fetchedBytes && destVideoPath) {
            fs.writeFileSync(destVideoPath, Buffer.from(fetchedBytes));
            return {
              savedVideoPath: destVideoPath,
              videoUrl: domState.videoUrl.startsWith('http') ? domState.videoUrl : capturedVideoUrl,
              thumbnailUrl: null,
              text: lastModelText
            };
          }
        }

        // Verifica também via RPC readChat do SDK caso o cid da conversa já exista
        if (capturedCid && client && pollCount % 2 === 0) {
          try {
            const turns = await client.readChat(capturedCid, 5);
            const modelTurn = turns?.find((t) => t.role === 'model');
            if (modelTurn?.videos?.length > 0) {
              return {
                videoObj: modelTurn.videos[0],
                text: modelTurn.text || lastModelText
              };
            }
            if (modelTurn?.text) {
              lastModelText = modelTurn.text;
            }
          } catch {
            // Continua monitorando a página
          }
        }

        if (lastModelText && CAPACITY_OR_DECLINED_REGEX.test(lastModelText)) {
          return {
            videoObj: null,
            savedVideoPath: null,
            text: lastModelText
          };
        }

        if (pollCount >= 5 && !domState.isBusy && lastModelText && !domState.videoUrl) {
          return {
            videoObj: null,
            savedVideoPath: null,
            text: lastModelText
          };
        }
      }

      return {
        videoObj: null,
        savedVideoPath: null,
        text: lastModelText
      };
    } finally {
      await browser.close().catch(() => {});
    }
  });
}
