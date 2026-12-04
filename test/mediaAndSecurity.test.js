import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  detectImageExtension,
  isPrivateAddress,
  resolveSafeImageInput,
  UnsafeImageInputError
} from '../src/utils/safeImageInput.js';
import { looksLikeImage, looksLikeMp4 } from '../src/services/mediaDownloader.js';

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('safeImageInput (proteção contra LFI / SSRF)', () => {
  it('detecta PNG e JPEG por magic bytes', () => {
    assert.equal(detectImageExtension(Buffer.from(PNG_1X1_BASE64, 'base64')), '.png');
    assert.equal(detectImageExtension(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), '.jpg');
    assert.equal(detectImageExtension(Buffer.from('<html>não é imagem</html>')), null);
  });

  it('classifica endereços privados e metadados de nuvem', () => {
    for (const ip of ['127.0.0.1', '10.0.0.5', '192.168.1.10', '172.16.0.1', '169.254.169.254', '::1', 'fd00::1']) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
    for (const ip of ['8.8.8.8', '142.250.78.14', '2606:4700:4700::1111']) {
      assert.equal(isPrivateAddress(ip), false, ip);
    }
  });

  it('aceita data URI de imagem válida', async () => {
    const out = await resolveSafeImageInput(`data:image/png;base64,${PNG_1X1_BASE64}`);
    assert.equal(out.ext, '.png');
  });

  it('rejeita caminhos de arquivo locais (LFI)', async () => {
    await assert.rejects(resolveSafeImageInput('C:/Windows/win.ini'), UnsafeImageInputError);
    await assert.rejects(resolveSafeImageInput('/etc/passwd'), UnsafeImageInputError);
    await assert.rejects(resolveSafeImageInput('.env'), UnsafeImageInputError);
  });

  it('rejeita URLs que apontam para a rede interna (SSRF)', async () => {
    await assert.rejects(resolveSafeImageInput('http://127.0.0.1:3333/health'), UnsafeImageInputError);
    await assert.rejects(resolveSafeImageInput('http://169.254.169.254/latest/meta-data'), UnsafeImageInputError);
    await assert.rejects(resolveSafeImageInput('file:///etc/passwd'), UnsafeImageInputError);
  });

  it('rejeita conteúdo base64 que não é imagem', async () => {
    const fake = Buffer.from('a'.repeat(300)).toString('base64');
    await assert.rejects(resolveSafeImageInput(fake), UnsafeImageInputError);
  });
});

describe('mediaDownloader (validação de arquivos baixados)', () => {
  it('reconhece MP4 pelo átomo ftyp e rejeita HTML/JPEG', () => {
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(32)]);
    assert.equal(looksLikeMp4(mp4), true);
    assert.equal(looksLikeMp4(Buffer.from('<!doctype html><html></html>')), false);
    assert.equal(looksLikeMp4(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), false);
  });

  it('reconhece imagens JPEG/PNG', () => {
    assert.equal(looksLikeImage(Buffer.from(PNG_1X1_BASE64, 'base64')), true);
    assert.equal(looksLikeImage(Buffer.from('texto qualquer aqui')), false);
  });
});
