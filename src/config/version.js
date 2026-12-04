import fs from 'node:fs';

// Fonte única da versão: package.json
let version = '0.0.0';
try {
  const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  version = pkg.version || version;
} catch {
  // mantém fallback
}

export const APP_VERSION = version;
