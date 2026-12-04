import config from '../config/env.js';

const SAFE_HOST_REGEX = /^(?:[a-zA-Z0-9-]+\.)*[a-zA-Z0-9-]+(?::\d{1,5})?$|^\[[0-9a-fA-F:]+\](?::\d{1,5})?$/;

function sanitizeHost(rawHost) {
  if (!rawHost || typeof rawHost !== 'string') return null;
  const first = rawHost.split(',')[0].trim();
  return SAFE_HOST_REGEX.test(first) ? first : null;
}

function sanitizeProto(rawProto, fallback = 'https') {
  if (!rawProto || typeof rawProto !== 'string') return fallback;
  const first = rawProto.split(',')[0].trim().toLowerCase();
  return first === 'http' || first === 'https' ? first : fallback;
}

/**
 * Resolve a URL base pública para compor links de mídia (/media/...).
 * Se BASE_URL estiver configurada com domínio público no .env, ela tem prioridade absoluta
 * (impedindo Host Header Injection em produção).
 */
export function getRequestBaseUrl(req) {
  if (
    config.BASE_URL &&
    !config.BASE_URL.includes('localhost') &&
    !config.BASE_URL.includes('127.0.0.1')
  ) {
    return config.BASE_URL.replace(/\/+$/, '');
  }

  const forwardedHost = sanitizeHost(req.get?.('x-forwarded-host'));
  const directHost = sanitizeHost(req.get?.('host'));
  const host = forwardedHost || directHost;
  const proto = sanitizeProto(req.get?.('x-forwarded-proto') || req.protocol, 'https');

  if (host && !host.includes('localhost') && !host.includes('127.0.0.1')) {
    return `${proto}://${host}`.replace(/\/+$/, '');
  }

  return (config.BASE_URL || `http://${directHost || 'localhost:3333'}`).replace(/\/+$/, '');
}
