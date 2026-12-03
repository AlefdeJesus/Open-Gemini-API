import { VOICES_CATALOG_PAYLOAD } from '../config/voicesCatalog.js';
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
    versao: '1.0.0',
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
    discoveryWarning = err.message;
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
