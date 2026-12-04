import { VOICES_CATALOG_PAYLOAD } from '../config/voicesCatalog.js';
import { APP_VERSION } from '../config/version.js';
import {
  discoverAccountModels,
  getAuthenticatedGeminiClient,
  listBuiltInSdkModels
} from '../services/gemini/geminiClient.js';
import { getRequestBaseUrl } from '../utils/requestUrl.js';

export function getHealth(req, res) {
  const baseUrl = getRequestBaseUrl(req);
  return res.status(200).json({
    sucesso: true,
    status: 'online',
    baseUrl,
    timestamp: new Date().toISOString(),
    uptime: `${process.uptime().toFixed(2)}s`,
    versao: APP_VERSION,
    servico: 'Gemini Custom REST API'
  });
}

export function getVoices(_req, res) {
  return res.status(200).json(VOICES_CATALOG_PAYLOAD);
}

export async function getModels(req, res) {
  let accountModels = [];
  let discoveryWarning = null;

  try {
    const client = await getAuthenticatedGeminiClient();
    const forceRefresh = req.query?.refresh === 'true';
    accountModels = await discoverAccountModels(client, { forceRefresh });
  } catch (err) {
    discoveryWarning = 'Não foi possível consultar os modelos da conta (sessão expirada?). Rode "npm run login".';
    console.warn(`[MODELS] ${err.message}`);
  }

  return res.status(200).json({
    sucesso: true,
    modelosDescobertosNaConta: accountModels.map((m) => ({
      model_name: m.model_name,
      display_name: m.display_name || m.model_name,
      model_id: m.model_id || null,
      description: m.description || '',
      capacity: m.capacity || null
    })),
    modelosPadraoSdk: listBuiltInSdkModels(),
    ...(discoveryWarning ? { aviso: discoveryWarning } : {})
  });
}
