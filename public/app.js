// Playground da Gemini Custom API: sem dependências, sem innerHTML com dados externos (compatível com CSP do Helmet).

const ENDPOINTS = [
  {
    id: 'text', label: '💬 Texto', method: 'POST', path: '/generate-text',
    hint: 'Gera texto com o Gemini.',
    fields: [
      { name: 'prompt', label: 'Prompt', type: 'textarea', required: true, placeholder: 'Explique computação quântica em 3 tópicos.' },
      { name: 'systemMessage', label: 'Instrução de sistema (opcional)', type: 'text' },
      { name: 'model', label: 'Modelo', type: 'models' }
    ]
  },
  {
    id: 'image', label: '🖼️ Imagem', method: 'POST', path: '/generate-image',
    hint: 'Gera imagens e salva em /media.',
    fields: [
      { name: 'prompt', label: 'Prompt', type: 'textarea', required: true, placeholder: 'Um gato astronauta, estilo aquarela.' },
      { name: 'model', label: 'Modelo', type: 'models' }
    ]
  },
  {
    id: 'video', label: '🎬 Vídeo', method: 'POST', path: '/generate-video',
    hint: 'Gera um vídeo (Veo). Leva 1–3 min e consome 1 crédito da cota diária da conta: clique uma vez só.',
    fields: [
      { name: 'prompt', label: 'Descrição do vídeo', type: 'textarea', required: true, placeholder: 'Macro de uma placa Arduino numa bancada, luz âmbar, câmera lenta.' },
      { name: 'aspectRatio', label: 'Proporção', type: 'select', options: ['', '16:9', '9:16'] },
      { name: 'image', label: 'Imagem de referência (URL pública ou data URI, opcional)', type: 'text' },
      { name: 'model', label: 'Modelo', type: 'models' }
    ]
  },
  {
    id: 'audio', label: '🎙️ Áudio', method: 'POST', path: '/generate-audio',
    hint: 'Narração neural (Edge TTS). Use "text" para narrar um roteiro pronto ou "prompt" para o Gemini criar a história.',
    fields: [
      { name: 'text', label: 'Texto para narrar', type: 'textarea', placeholder: 'Olá! Este é um teste de narração.' },
      { name: 'prompt', label: 'ou Prompt (Gemini cria o roteiro)', type: 'text' },
      { name: 'voice', label: 'Voz', type: 'voices' },
      { name: 'modo', label: 'Modo', type: 'select', options: ['', 'suspense', 'sono', 'dinamico'] },
      { name: 'rate', label: 'Velocidade (ex: -3%)', type: 'text' },
      { name: 'pitch', label: 'Tom (ex: -3%)', type: 'text' }
    ]
  },
  {
    id: 'research', label: '🔎 Pesquisa', method: 'POST', path: '/research',
    hint: 'Deep Research: relatório consolidado. Pode levar vários minutos.',
    fields: [{ name: 'query', label: 'Tema da pesquisa', type: 'textarea', required: true }]
  },
  {
    id: 'status', label: '⚙️ Status', method: 'GET', path: '/health',
    hint: 'Diagnóstico rápido da API, recuperação de vídeo do histórico (sem gastar cota) e sessão Google.',
    fields: [
      {
        name: '__endpoint', label: 'Consulta', type: 'select',
        options: ['GET /health', 'GET /recent-videos', 'GET /models', 'GET /session-status', 'POST /refresh-cookies']
      },
      {
        name: 'cid', label: 'CID da conversa (opcional, apenas para GET /recent-videos)', type: 'text',
        placeholder: 'ex: c_c2679180ec48e260'
      }
    ]
  }
];

const $ = (id) => document.getElementById(id);
const state = { current: ENDPOINTS[0], models: [], voices: [], timerId: null };

const baseInput = $('baseUrl');
const keyInput = $('apiKey');
baseInput.value = sessionStorage.getItem('gca_base') || window.location.origin;
keyInput.value = sessionStorage.getItem('gca_key') || '';
baseInput.addEventListener('change', () => sessionStorage.setItem('gca_base', baseInput.value.trim()));
keyInput.addEventListener('change', () => { sessionStorage.setItem('gca_key', keyInput.value.trim()); loadModels(); });

const baseUrl = () => baseInput.value.trim().replace(/\/+$/, '');

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'text') node.textContent = v; else node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) node.append(c);
  return node;
}

function renderTabs() {
  const nav = $('tabs');
  nav.replaceChildren();
  for (const ep of ENDPOINTS) {
    const b = el('button', { type: 'button', role: 'tab', text: ep.label, 'aria-selected': String(ep === state.current) });
    b.addEventListener('click', () => { state.current = ep; renderTabs(); renderForm(); });
    nav.append(b);
  }
}

function buildField(f) {
  const wrap = el('label', { text: f.label });
  let input;
  if (f.type === 'textarea') input = el('textarea', { name: f.name, placeholder: f.placeholder || '' });
  else if (f.type === 'select') {
    input = el('select', { name: f.name }, f.options.map((o) => el('option', { value: o.startsWith('GET ') || o.startsWith('POST ') ? o : o, text: o || '(padrão)' })));
  } else if (f.type === 'models') {
    input = el('select', { name: f.name }, [el('option', { value: '', text: '(padrão do servidor)' }), ...state.models.map((m) => el('option', { value: m.model_name, text: `${m.display_name}` }))]);
  } else if (f.type === 'voices') {
    input = el('select', { name: f.name }, [el('option', { value: '', text: '(padrão)' }), ...state.voices.map((v) => el('option', { value: v, text: v }))]);
  } else input = el('input', { name: f.name, type: 'text', placeholder: f.placeholder || '' });
  if (f.required) input.required = true;
  wrap.append(input);
  return wrap;
}

function renderForm() {
  const ep = state.current;
  $('panelTitle').textContent = ep.label;
  $('panelHint').textContent = ep.hint;
  const form = $('form');
  form.replaceChildren(...ep.fields.map(buildField));
  updateCurl();
}

function readForm() {
  const data = {};
  for (const [k, v] of new FormData($('form')).entries()) {
    if (String(v).trim() !== '') data[k] = String(v).trim();
  }
  return data;
}

function resolveRequest() {
  const ep = state.current;
  const data = readForm();
  if (ep.id === 'status') {
    const [method, rawPath] = (data.__endpoint || 'GET /health').split(' ');
    const query = rawPath === '/recent-videos' && data.cid ? `?cid=${encodeURIComponent(data.cid)}` : '';
    return { method, path: `${rawPath}${query}`, body: null };
  }
  return { method: ep.method, path: ep.path, body: Object.keys(data).length ? data : null };
}

function updateCurl() {
  const { method, path, body } = resolveRequest();
  const lines = [`curl -X ${method} ${baseUrl()}${path} \\`, `  -H "x-api-key: $API_KEY"` + (body ? ' \\' : '')];
  if (body) lines.push('  -H "Content-Type: application/json" \\', `  -d '${JSON.stringify(body)}'`);
  $('curl').textContent = lines.join('\n');
}
$('form').addEventListener('input', updateCurl);
$('btnCopyCurl').addEventListener('click', () => navigator.clipboard?.writeText($('curl').textContent));

function showMedia(json) {
  const box = $('media');
  box.replaceChildren();
  const urls = new Set();
  (function walk(v) {
    if (typeof v === 'string' && /\/media\/[^\s"]+\.(mp4|jpe?g|png|webp|mp3)$/i.test(v)) urls.add(v);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  })(json);
  for (const url of urls) {
    if (/\.mp4$/i.test(url)) box.append(el('video', { src: url, controls: '', playsinline: '' }));
    else if (/\.mp3$/i.test(url)) box.append(el('audio', { src: url, controls: '' }));
    else box.append(el('img', { src: url, alt: 'resultado' }));
  }
}

function setBadge(ok, text) {
  const b = $('statusBadge');
  b.textContent = text;
  b.className = `badge ${ok ? 'ok' : 'err'}`;
}

async function send(event) {
  event.preventDefault();
  const { method, path, body } = resolveRequest();
  const btn = $('btnSend');
  btn.disabled = true;
  $('media').replaceChildren();
  $('output').textContent = 'Aguardando resposta...';
  setBadge(true, '...');

  const started = Date.now();
  state.timerId = setInterval(() => { $('timer').textContent = `${Math.floor((Date.now() - started) / 1000)}s`; }, 500);

  try {
    const res = await fetch(`${baseUrl()}${path}`, {
      method,
      headers: { 'x-api-key': keyInput.value.trim(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    const type = res.headers.get('content-type') || '';
    const payload = type.includes('json') ? await res.json() : await res.text();
    setBadge(res.ok, `${res.status}`);
    $('output').textContent = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
    if (typeof payload === 'object') showMedia(payload);
  } catch (err) {
    setBadge(false, 'erro de rede');
    $('output').textContent = `Não foi possível falar com ${baseUrl()}.\n${err.message}`;
  } finally {
    clearInterval(state.timerId);
    $('timer').textContent = `${((Date.now() - started) / 1000).toFixed(1)}s`;
    btn.disabled = false;
  }
}
$('form').addEventListener('submit', send);

async function testHealth() {
  const dot = $('healthDot');
  try {
    const res = await fetch(`${baseUrl()}/health`);
    dot.className = `dot ${res.ok ? 'ok' : 'err'}`;
  } catch {
    dot.className = 'dot err';
  }
}
$('btnHealth').addEventListener('click', testHealth);

async function loadModels() {
  try {
    const res = await fetch(`${baseUrl()}/models`, { headers: { 'x-api-key': keyInput.value.trim() } });
    if (res.ok) {
      const json = await res.json();
      state.models = json.modelosDescobertosNaConta || [];
      renderForm();
    }
  } catch { /* sem modelos: usa padrão */ }
}

async function loadVoices() {
  try {
    const res = await fetch(`${baseUrl()}/voices`);
    const json = await res.json();
    const names = new Set();
    (function walk(v) {
      if (typeof v === 'string' && /^[a-z]{2}-[A-Z]{2}-\w+Neural$/.test(v)) names.add(v);
      else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    })(json);
    state.voices = [...names].sort();
    renderForm();
  } catch { /* opcional */ }
}

renderTabs();
renderForm();
testHealth();
loadVoices();
if (keyInput.value) loadModels();
