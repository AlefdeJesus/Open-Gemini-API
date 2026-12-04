// Serializa o acesso ao diretório CHROME_PROFILE_DIR para evitar erro de bloqueio (SingletonLock)
// caso o renovador de cookies e o downloader de vídeo precisem do perfil do Chrome simultaneamente.

let profileQueue = Promise.resolve();

export function runWithChromeProfileLock(taskFn) {
  const next = profileQueue.then(() => taskFn());
  profileQueue = next.catch(() => {});
  return next;
}

export function getChromeTlsArgs() {
  if (
    process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' ||
    process.env.STRICT_SSL === 'false' ||
    process.env.IGNORE_SSL_ERRORS === 'true'
  ) {
    return ['--ignore-certificate-errors'];
  }
  return [];
}
