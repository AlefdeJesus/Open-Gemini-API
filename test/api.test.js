import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import app from '../src/app.js';
import config from '../src/config/env.js';

describe('API Gemini HTTP Integration & Contracts', () => {
  let server;
  let baseUrl;

  before(async () => {
    await new Promise((resolve) => {
      server = app.listen(0, () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('GET / deve retornar orientação rápida online', async () => {
    const res = await fetch(`${baseUrl}/`);
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.sucesso, true);
    assert.ok(body.healthCheck);
  });

  it('GET /health deve retornar status 200 e contabilizar 1 requisição no RateLimit', async () => {
    const res1 = await fetch(`${baseUrl}/health`);
    const body1 = await res1.json();
    const rem1 = Number(res1.headers.get('ratelimit-remaining'));

    assert.equal(res1.status, 200);
    assert.equal(body1.sucesso, true);
    assert.equal(body1.status, 'online');

    const res2 = await fetch(`${baseUrl}/health`);
    const rem2 = Number(res2.headers.get('ratelimit-remaining'));

    if (!Number.isNaN(rem1) && !Number.isNaN(rem2)) {
      assert.equal(rem1 - rem2, 1);
    }
  });

  it('GET /voices deve retornar o catálogo de vozes do Edge TTS', async () => {
    const res = await fetch(`${baseUrl}/voices`);
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.sucesso, true);
    assert.equal(body.padrao, 'pt-BR-AntonioNeural');
    assert.ok(Array.isArray(body.vozesRecomendadasDark));
    assert.ok(body.vozesRecomendadasDark.length > 0);
  });

  it('POST /generate-text sem cabeçalho de autenticação deve retornar 401 MISSING_API_KEY', async () => {
    const res = await fetch(`${baseUrl}/generate-text`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Teste' })
    });
    const body = await res.json();

    assert.equal(res.status, 401);
    assert.equal(body.sucesso, false);
    assert.equal(body.codigo, 'MISSING_API_KEY');
  });

  it('POST /generate-text com chave inválida deve retornar 401 INVALID_API_KEY', async () => {
    const res = await fetch(`${baseUrl}/generate-text`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'chave_completamente_incorreta'
      },
      body: JSON.stringify({ prompt: 'Teste' })
    });
    const body = await res.json();

    assert.equal(res.status, 401);
    assert.equal(body.sucesso, false);
    assert.equal(body.codigo, 'INVALID_API_KEY');
  });

  it('POST /generate-text com prompt vazio deve retornar 400 INVALID_PARAM_PROMPT', async () => {
    const res = await fetch(`${baseUrl}/generate-text`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.API_SECRET_KEY
      },
      body: JSON.stringify({ prompt: '   ' })
    });
    const body = await res.json();

    assert.equal(res.status, 400);
    assert.equal(body.codigo, 'INVALID_PARAM_PROMPT');
  });

  it('POST /generate-video com Authorization Bearer válido e sem prompt deve retornar 400 INVALID_PARAM_PROMPT', async () => {
    const res = await fetch(`${baseUrl}/generate-video`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.API_SECRET_KEY}`
      },
      body: JSON.stringify({})
    });
    const body = await res.json();

    assert.equal(res.status, 400);
    assert.equal(body.codigo, 'INVALID_PARAM_PROMPT');
  });

  it('POST /generate-image sem prompt deve retornar 400 INVALID_PARAM_PROMPT', async () => {
    const res = await fetch(`${baseUrl}/generate-image`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.API_SECRET_KEY
      },
      body: JSON.stringify({})
    });
    const body = await res.json();

    assert.equal(res.status, 400);
    assert.equal(body.codigo, 'INVALID_PARAM_PROMPT');
  });

  it('POST /generate-audio sem text nem prompt deve retornar 400 INVALID_PARAM_AUDIO', async () => {
    const res = await fetch(`${baseUrl}/generate-audio`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.API_SECRET_KEY
      },
      body: JSON.stringify({})
    });
    const body = await res.json();

    assert.equal(res.status, 400);
    assert.equal(body.codigo, 'INVALID_PARAM_AUDIO');
  });

  it('POST /research sem query nem prompt deve retornar 400 INVALID_PARAM_QUERY', async () => {
    const res = await fetch(`${baseUrl}/research`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.API_SECRET_KEY
      },
      body: JSON.stringify({})
    });
    const body = await res.json();

    assert.equal(res.status, 400);
    assert.equal(body.codigo, 'INVALID_PARAM_QUERY');
  });

  it('POST /refresh-cookies sem chave deve exigir autenticação (401)', async () => {
    const res = await fetch(`${baseUrl}/refresh-cookies`, { method: 'POST' });
    const body = await res.json();

    assert.equal(res.status, 401);
    assert.equal(body.codigo, 'MISSING_API_KEY');
  });

  it('Rotas que acionam a conta Google (/models, /session-status, /renew-cookies, /recent-videos) exigem API Key', async () => {
    const protectedRoutes = [
      ['GET', '/models'],
      ['GET', '/session-status'],
      ['POST', '/renew-cookies'],
      ['GET', '/recent-videos']
    ];
    for (const [method, route] of protectedRoutes) {
      const res = await fetch(`${baseUrl}${route}`, { method });
      const body = await res.json();
      assert.equal(res.status, 401, `${method} ${route} deveria exigir autenticação`);
      assert.equal(body.codigo, 'MISSING_API_KEY');
    }
  });

  it('GET /playground/ serve o painel interativo sem exigir chave', async () => {
    const res = await fetch(`${baseUrl}/playground/`);
    const html = await res.text();

    assert.equal(res.status, 200);
    assert.match(html, /Gemini Custom API/);
  });

  it('Rotas inexistentes (incluindo prefixo antigo /api2) e mídias inexistentes devem retornar 404', async () => {
    const resMedia = await fetch(`${baseUrl}/media/inexistente.mp4`);
    assert.equal(resMedia.status, 404);

    const resOldPrefix = await fetch(`${baseUrl}/api2/health`);
    assert.equal(resOldPrefix.status, 404);

    const resUnknown = await fetch(`${baseUrl}/rota-que-nao-existe`);
    const bodyUnknown = await resUnknown.json();
    assert.equal(resUnknown.status, 404);
    assert.equal(bodyUnknown.codigo, 'ROUTE_NOT_FOUND');
  });
});
