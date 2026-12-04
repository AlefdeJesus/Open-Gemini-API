import {
  isCookieRefreshRunning,
  refreshGeminiCookies
} from '../services/cookieRefresher.js';
import { getAuthenticatedGeminiClient } from '../services/gemini/geminiClient.js';
import config from '../config/env.js';

function safeMessage(err, fallback) {
  return config.isProduction ? fallback : err?.message || fallback;
}

export async function getSessionStatus(_req, res) {
  try {
    const client = await getAuthenticatedGeminiClient();
    return res.status(200).json({
      sucesso: true,
      autenticado: Boolean(client.accessToken),
      buildLabel: client.buildLabel || null,
      cookiesPresentes: Object.keys(client.cookies || {}).length
    });
  } catch (err) {
    return res.status(err.status || 500).json({
      sucesso: false,
      mensagem: safeMessage(err, 'Não foi possível validar a sessão do Gemini.'),
      codigo: err.codigo || 'SESSION_ERROR'
    });
  }
}

export async function postRefreshCookies(_req, res) {
  try {
    if (isCookieRefreshRunning()) {
      return res.status(409).json({
        sucesso: false,
        mensagem: 'Uma rotina de renovação de cookies já está em andamento.',
        codigo: 'COOKIE_REFRESH_IN_PROGRESS'
      });
    }

    const result = await refreshGeminiCookies({ headless: true });
    if (result?.sucesso === false) {
      return res.status(401).json({
        sucesso: false,
        mensagem: result.mensagem,
        codigo: 'GEMINI_AUTH_EXPIRED'
      });
    }

    return res.status(200).json({
      sucesso: true,
      mensagem: 'Cookies renovados com sucesso.'
    });
  } catch (error) {
    console.error('[REFRESH-COOKIES ERRO]', error.message);
    return res.status(500).json({
      sucesso: false,
      mensagem: safeMessage(error, 'Falha ao renovar os cookies da sessão.'),
      codigo: 'COOKIE_REFRESH_FAILED'
    });
  }
}
