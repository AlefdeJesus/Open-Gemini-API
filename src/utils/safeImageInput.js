import dns from 'node:dns/promises';
import net from 'node:net';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15000;

export class UnsafeImageInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsafeImageInputError';
  }
}

export function detectImageExtension(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return '.jpg';
  if (buffer.subarray(1, 4).toString('latin1') === 'PNG') return '.png';
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') {
    return '.webp';
  }
  return null;
}

export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('::ffff:')) return isPrivateAddress(lower.slice(7));
    return lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb');
  }
  return true;
}

async function assertPublicHost(hostname) {
  if (net.isIP(hostname)) {
    if (isPrivateAddress(hostname)) throw new UnsafeImageInputError('URL de imagem aponta para endereço de rede privado.');
    return;
  }
  const records = await dns.lookup(hostname, { all: true });
  if (records.length === 0 || records.some((r) => isPrivateAddress(r.address))) {
    throw new UnsafeImageInputError('URL de imagem resolve para endereço de rede privado.');
  }
}

async function downloadRemoteImage(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeImageInputError('URL de imagem inválida.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new UnsafeImageInputError('Apenas URLs http(s) são aceitas para imagem de referência.');
  }
  await assertPublicHost(url.hostname);

  // redirect: 'error' impede bypass do filtro de IP via redirecionamento para rede interna
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new UnsafeImageInputError(`Falha ao baixar imagem de referência (HTTP ${res.status}).`);

  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_IMAGE_BYTES) throw new UnsafeImageInputError('Imagem de referência excede 10 MB.');

  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > MAX_IMAGE_BYTES) throw new UnsafeImageInputError('Imagem de referência excede 10 MB.');
  return buffer;
}

/**
 * Converte a entrada do usuário (data URI, base64 puro ou URL pública) em Buffer validado.
 * Caminhos de arquivo locais NÃO são aceitos (evita leitura arbitrária de arquivos do servidor).
 */
export async function resolveSafeImageInput(input) {
  if (!input || typeof input !== 'string') return null;
  const str = input.trim();

  let buffer = null;
  if (/^https?:\/\//i.test(str)) {
    buffer = await downloadRemoteImage(str);
  } else if (str.startsWith('data:image/')) {
    buffer = Buffer.from(str.replace(/^data:image\/[\w.+-]+;base64,/, ''), 'base64');
  } else if (/^[A-Za-z0-9+/=\r\n]{100,}$/.test(str)) {
    buffer = Buffer.from(str, 'base64');
  } else {
    throw new UnsafeImageInputError(
      "Formato de 'image' não suportado. Envie uma URL http(s) pública, data URI (data:image/...;base64,...) ou base64."
    );
  }

  if (buffer.length > MAX_IMAGE_BYTES) throw new UnsafeImageInputError('Imagem de referência excede 10 MB.');
  const ext = detectImageExtension(buffer);
  if (!ext) throw new UnsafeImageInputError('O conteúdo enviado não é uma imagem JPEG, PNG ou WebP válida.');

  return { buffer, ext };
}
