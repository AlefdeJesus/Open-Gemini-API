import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import path from 'node:path';
import config from '../src/config/env.js';
import { findChromeExecutable } from '../src/services/browser/chromeLocator.js';

const OUTPUT_PATH = path.resolve(config.PROJECT_ROOT, './storage/last-stream-request.json');

console.log('===================================================================');
console.log('🔍 INSPETOR DE REQUISIÇÃO STREAMGENERATE DO GEMINI WEB');
console.log('===================================================================');
console.log('1. O Chrome abrirá no seu perfil autenticado.');
console.log('2. Envie UM pedido de vídeo no chat (ex: "Gere um vídeo de ondas...").');
console.log('3. Assim que a requisição StreamGenerate sair do navegador, os');
console.log('   cabeçalhos x-goog-ext-* e a estrutura do f.req serão salvos em:');
console.log(`   ${OUTPUT_PATH}`);
console.log('===================================================================\n');

const chromePath = findChromeExecutable();
const browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: false,
  defaultViewport: null,
  userDataDir: config.CHROME_PROFILE_DIR,
  ignoreDefaultArgs: ['--enable-automation'],
  args: ['--no-sandbox', '--start-maximized']
});

const page = await browser.newPage();

page.on('request', (req) => {
  if (!req.url().includes('StreamGenerate')) return;

  const rawHeaders = req.headers();
  const extHeaders = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (k.toLowerCase().startsWith('x-goog-') || k.toLowerCase() === 'content-type') {
      extHeaders[k] = v;
    }
  }

  let parsedFreq = null;
  let innerPreview = null;
  try {
    const params = new URLSearchParams(req.postData() || '');
    const freq = params.get('f.req');
    if (freq) {
      parsedFreq = JSON.parse(freq);
      if (typeof parsedFreq?.[1] === 'string') {
        const inner = JSON.parse(parsedFreq[1]);
        innerPreview = {};
        inner.forEach((val, idx) => {
          if (val !== null) {
            innerPreview[idx] = idx === 59 ? '<UUID>' : val;
          }
        });
      }
    }
  } catch (err) {
    innerPreview = { parseError: err.message };
  }

  const report = {
    capturedAt: new Date().toISOString(),
    url: req.url(),
    extHeaders,
    nonNullInnerIndices: innerPreview
  };

  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(report, null, 2), 'utf8');

  console.log('\n✅ REQUISIÇÃO STREAMGENERATE CAPTURADA COM SUCESSO!');
  console.log(`Arquivo salvo em: ${OUTPUT_PATH}`);
  console.log('\nCabeçalhos x-goog-* enviados pelo navegador:');
  console.log(JSON.stringify(extHeaders, null, 2));
  console.log('\nÍndices não-nulos do array inner (f.req):');
  console.log(JSON.stringify(innerPreview, null, 2));
  console.log('\nVocê já pode fechar o navegador ou pressionar Ctrl+C.');
});

await page.goto('https://gemini.google.com/app?hl=pt-BR', { waitUntil: 'domcontentloaded' });
