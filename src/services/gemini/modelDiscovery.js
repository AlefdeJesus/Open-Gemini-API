import pkg from 'gemini-web-sdk';
import config from '../../config/env.js';
import { onSessionUpdated } from '../session/sessionStore.js';

const { AvailableModel, Model } = pkg;

const MODEL_HEADER_KEY = 'x-goog-ext-525001261-jspb';
const HEX_MODEL_ID_REGEX = /^[0-9a-f]{16}$/i;
const DISCOVERY_CACHE_TTL_MS = 30 * 60 * 1000;

// Mapeamento conhecido de model_number exigido no índice [14] do cabeçalho x-goog-ext-525001261-jspb e inner[79]
const KNOWN_MODEL_NUMBERS = Object.freeze({
  e6fa609c3fa255c0: 3, // 4 Neon / Pro
  '9d8ca3786ebdfbea': 3, // Basic Pro
  '56fdd199312815e2': 1, // 4 Hydrogen / Flash
  fbb127bbb056c959: 1, // Basic Flash
  '8c46e95b1a07cecc': 6, // Auto / Lite
  cf41b0e0dd7d53e5: 6, // Basic Lite
  '5bf011840784117a': 15, // Thinking
  '95a4c0abcba24364': 3 // 4 Carbon
});

let cachedAccountModels = null;
let lastDiscoveryTimestamp = 0;

onSessionUpdated(() => {
  cachedAccountModels = null;
  lastDiscoveryTimestamp = 0;
});

/**
 * Normaliza um cabeçalho x-goog-ext-525001261-jspb (ex: copiado do DevTools)
 * removendo os 2 últimos campos dinâmicos (extended_thinking e sessionId) que o SDK
 * acrescenta automaticamente em cada chamada de _stream().
 */
export function buildCustomModelFromHeader(rawHeaderValue, modelName = 'custom-gemini-model') {
  if (!rawHeaderValue || typeof rawHeaderValue !== 'string') return null;

  try {
    const parsed = JSON.parse(rawHeaderValue.trim());
    if (!Array.isArray(parsed) || typeof parsed[4] !== 'string') {
      return null;
    }
    const baseArray = parsed.length > 15 ? parsed.slice(0, 15) : parsed;
    return {
      model_id: baseArray[4],
      model_name: modelName,
      display_name: modelName,
      model_header: {
        [MODEL_HEADER_KEY]: JSON.stringify(baseArray),
        'x-goog-ext-73010989-jspb': '[0]',
        'x-goog-ext-73010990-jspb': '[0,0,0]'
      }
    };
  } catch {
    return null;
  }
}

function extractFramesFromBatchResponse(rawText) {
  if (!rawText || typeof rawText !== 'string') return [];
  const results = [];
  const cleaned = rawText.replace(/^\)\]\}'\s*/, '');

  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('[')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (Array.isArray(item) && item[0] === 'wrb.fr') {
            results.push(item);
          }
        }
      }
    } catch {
      // Ignora linhas de contagem de bytes do protocolo batchexecute
    }
  }
  return results;
}

function slugifyModelName(name, fallbackId) {
  if (!name || typeof name !== 'string') return `model-${fallbackId.slice(0, 8)}`;
  return (
    name
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || `model-${fallbackId.slice(0, 8)}`
  );
}

function parseModelsFromOtAQ7bPayload(rootNode) {
  const foundById = new Map();
  const explicitHeadersById = new Map();

  function walk(node) {
    if (!Array.isArray(node)) return;

    if (
      node.length >= 12 &&
      node[0] === 1 &&
      typeof node[4] === 'string' &&
      HEX_MODEL_ID_REGEX.test(node[4])
    ) {
      const id = node[4].toLowerCase();
      const baseArray = node.length > 15 ? node.slice(0, 15) : node;
      explicitHeadersById.set(id, JSON.stringify(baseArray));
    }

    const candidateHex = [
      node[0],
      node[1],
      Array.isArray(node[0]) ? node[0][0] : null
    ].find((v) => typeof v === 'string' && HEX_MODEL_ID_REGEX.test(v));

    if (candidateHex && node.length >= 2 && node[0] !== 1) {
      const id = candidateHex.toLowerCase();
      const flatStrings = [];
      for (const item of node) {
        if (typeof item === 'string' && !HEX_MODEL_ID_REGEX.test(item) && item.trim().length > 0) {
          flatStrings.push(item.trim());
        } else if (
          Array.isArray(item) &&
          typeof item[0] === 'string' &&
          !HEX_MODEL_ID_REGEX.test(item[0])
        ) {
          flatStrings.push(item[0].trim());
        }
      }

      const displayName = flatStrings[0] || `gemini-${id.slice(0, 6)}`;
      const description = flatStrings[1] || '';

      const flatNumbers = node
        .flat(2)
        .filter((v) => typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 30);

      let capacity = 1;
      let capacityField = 12;
      let modelNumber = KNOWN_MODEL_NUMBERS[id] || 1;

      if (typeof node[11] === 'number' && node[11] > 0) {
        capacity = node[11];
        capacityField = 12;
      } else if (typeof node[12] === 'number' && node[12] > 0) {
        capacity = node[12];
        capacityField = 13;
      } else if (flatNumbers.includes(4)) {
        capacity = 4;
      } else if (flatNumbers.includes(2)) {
        capacity = 2;
      }

      if (typeof node[14] === 'number' && node[14] > 0) {
        modelNumber = node[14];
      }

      const existing = foundById.get(id);
      const hasBetterName =
        !existing ||
        (existing.display_name.startsWith('gemini-') && !displayName.startsWith('gemini-'));

      if (hasBetterName) {
        foundById.set(id, {
          model_id: id,
          display_name: displayName,
          model_name: slugifyModelName(displayName, id),
          description,
          capacity,
          capacity_field: capacityField,
          model_number: modelNumber
        });
      }
    }

    for (const child of node) {
      if (Array.isArray(child)) {
        walk(child);
      }
    }
  }

  walk(rootNode);

  const models = [];
  for (const [id, meta] of foundById.entries()) {
    // Ignora hashes auxiliares sem nome de interface (ex: "gemini-1bc6b5" sem descrição)
    if (meta.display_name.startsWith('gemini-') && !meta.description) {
      continue;
    }

    const explicitHeader = explicitHeadersById.get(id);
    if (explicitHeader) {
      const built = buildCustomModelFromHeader(explicitHeader, meta.model_name);
      if (built) {
        built.display_name = meta.display_name;
        built.description = meta.description;
        built.capacity = meta.capacity;
        models.push(built);
        continue;
      }
    }

    const available = new AvailableModel({
      model_id: meta.model_id,
      model_name: meta.model_name,
      display_name: meta.display_name,
      description: meta.description,
      capacity: meta.capacity,
      capacity_field: meta.capacity_field,
      model_number: meta.model_number,
      is_available: true
    });

    models.push({
      model_id: meta.model_id,
      model_name: meta.model_name,
      display_name: meta.display_name,
      description: meta.description,
      capacity: meta.capacity,
      model_number: meta.model_number,
      model_header: available.model_header
    });
  }

  return models;
}

/**
 * Ordena os modelos descobertos colocando os modelos multimodais completos (Neon, Carbon, Auto)
 * antes dos modelos leves de texto rápido (Hydrogen / Flash).
 */
export function prioritizeDiscoveredModels(
  models = [],
  { preferFastText = false, forVideo = false } = {}
) {
  const scoreModel = (m) => {
    const label = `${m.model_name || ''} ${m.display_name || ''} ${m.description || ''}`.toLowerCase();
    if (forVideo) {
      // Na geração de vídeo, "Auto" e "4 Hydrogen" acionam o Veo diretamente sem erro de plano
      if (label.includes('auto')) return 1;
      if (label.includes('hydrogen') || label.includes('flash')) return 2;
      if (label.includes('neon')) return 3;
      if (label.includes('carbon')) return 4;
      return 5;
    }
    if (preferFastText) {
      if (label.includes('auto')) return 1;
      if (label.includes('hydrogen') || label.includes('flash')) return 2;
      if (label.includes('neon')) return 3;
      if (label.includes('carbon')) return 4;
      return 5;
    }
    if (label.includes('auto')) return 1;
    if (label.includes('neon')) return 2;
    if (label.includes('carbon')) return 3;
    if (label.includes('hydrogen') || label.includes('flash')) return 4;
    return 5;
  };

  return [...models].sort((a, b) => scoreModel(a) - scoreModel(b));
}

export async function discoverAccountModels(client, { forceRefresh = false } = {}) {
  const envOverride = buildCustomModelFromHeader(config.GEMINI_MODEL_HEADER, 'env-custom-model');

  if (
    !forceRefresh &&
    cachedAccountModels &&
    Date.now() - lastDiscoveryTimestamp < DISCOVERY_CACHE_TTL_MS
  ) {
    return envOverride ? [envOverride, ...cachedAccountModels] : cachedAccountModels;
  }

  if (!client || typeof client._batchExecute !== 'function') {
    return envOverride ? [envOverride] : [];
  }

  const payloadsToTry = ['[]', 'null', '[null]'];

  for (const payloadStr of payloadsToTry) {
    try {
      const rpcItem = {
        rpcid: 'otAQ7b',
        serialize: () => ['otAQ7b', payloadStr, null, 'generic']
      };
      const res = await client._batchExecute([rpcItem], 1, false, '/app');
      const frames = extractFramesFromBatchResponse(res?.data);

      for (const frame of frames) {
        if (typeof frame[2] !== 'string') continue;
        try {
          const innerJson = JSON.parse(frame[2]);
          const discovered = parseModelsFromOtAQ7bPayload(innerJson);
          if (discovered.length > 0) {
            cachedAccountModels = prioritizeDiscoveredModels(discovered);
            lastDiscoveryTimestamp = Date.now();
            console.log(
              `[GEMINI MODELS] Modelos ativos na conta: ${cachedAccountModels
                .map((m) => `${m.display_name} [name="${m.model_name}", id=${m.model_id}, cap=${m.capacity}, num=${m.model_number || 1}]`)
                .join(' | ')}`
            );
            return envOverride ? [envOverride, ...cachedAccountModels] : cachedAccountModels;
          }
        } catch {
          // Tenta próximo frame
        }
      }
    } catch (err) {
      console.warn(`[GEMINI MODELS] Aviso ao consultar otAQ7b (${payloadStr}): ${err.message}`);
    }
  }

  cachedAccountModels = [];
  lastDiscoveryTimestamp = Date.now();
  return envOverride ? [envOverride] : [];
}

export function listBuiltInSdkModels() {
  const keys = [
    'UNSPECIFIED',
    'BASIC_PRO',
    'BASIC_FLASH',
    'BASIC_LITE',
    'BASIC_THINKING',
    'PLUS_PRO',
    'PLUS_FLASH',
    'PLUS_LITE',
    'ADVANCED_PRO',
    'ADVANCED_FLASH',
    'ADVANCED_LITE'
  ];

  return keys
    .filter((key) => Model[key])
    .map((key) => ({
      constant: key,
      model_name: Model[key].model_name,
      model_id: Model.modelId ? Model.modelId(Model[key]) || null : null,
      advanced_only: Boolean(Model[key].advanced_only)
    }));
}
