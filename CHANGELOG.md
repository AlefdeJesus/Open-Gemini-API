# Changelog

Formato baseado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/) e [SemVer](https://semver.org/lang/pt-BR/).

## [1.1.0] - Preparação para release público

### Adicionado
- **Playground interativo** em `/playground/` (formulários, player de mídia, cURL equivalente).
- `GET /models` (descoberta dinâmica de modelos da conta) e `GET /recent-videos` (recupera vídeo do histórico sem gastar cota).
- `TRUST_PROXY` configurável; `src/config/version.js` (versão lida do `package.json`).
- `SECURITY.md`, `CODE_OF_CONDUCT.md`, workflows de CI e templates de issue/PR.
- `docs/DEPLOY.md` e `docs/TROUBLESHOOTING.md`.

### Corrigido
- **Vídeo:** 1 requisição agora envia **um único** pedido ao Google (antes o retry interno do SDK criava vários vídeos e esgotava a cota diária).
- **Vídeo:** download passou a reenviar os cookies da sessão a cada redirecionamento, valida que o arquivo é MP4 e não devolve mais "sucesso" sem o arquivo (`502 VIDEO_DOWNLOAD_FAILED` com `cid`).

### Segurança
- `/models`, `/session-status` e `/renew-cookies` agora exigem API Key; respostas não expõem fragmentos de token.
- Em `NODE_ENV=production` o servidor recusa iniciar sem `API_SECRET_KEY` forte.
- Imagem de referência: bloqueio de leitura de arquivos locais e de SSRF (redes privadas), limite de 10 MB e validação por magic bytes; arquivo temporário fora de `/media`.
- Respostas JSON não incluem mais `caminhoLocal` nem URLs autenticadas do Google; nomes de vídeo com 96 bits de entropia.
- Cookies só são enviados a hosts do Google; CORS sem `credentials` quando origem é `*`.

### Removido
- Rota/handler duplicado de renovação de cookies; automação Puppeteer de criação de vídeo (agora 100% via SDK).

## [1.0.0]
- Versão inicial modularizada (texto, imagem, vídeo, áudio, research, rate limit, limpeza de mídia).
