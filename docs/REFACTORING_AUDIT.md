# 🏛️ Arquitetura e Decisões Técnicas

Este documento resume a arquitetura interna e as proteções de segurança implementadas no projeto para referência de mantenedores e contribuidores.

---

## 1. Divisão em Camadas

| Camada | Diretório | Responsabilidade |
|---|---|---|
| **Configuração** | `src/config/` | Validação de variáveis de ambiente (`env.js`), versão única (`version.js`) e catálogo de vozes (`voicesCatalog.js`). |
| **Rotas & Controllers** | `src/routes/` · `src/controllers/` | Extração de parâmetros HTTP com *allowlist*, streaming opcional (`?stream=true`) e formatação de respostas sem expor caminhos locais. |
| **Middlewares** | `src/middlewares/` | Autenticação por API Key em tempo constante (`SHA-256` + `crypto.timingSafeEqual`) e Rate Limiting por IP (`express-rate-limit`). |
| **Serviços Gemini** | `src/services/gemini/` | Cliente autenticado, descoberta dinâmica de modelos (`otAQ7b`), geração de texto, imagem, vídeo (Veo) e Deep Research. |
| **Serviços TTS** | `src/services/tts/` | Limpeza fonética, prosódia e síntese neural via Microsoft Edge TTS (`msedge-tts`). |
| **Sessão & Download** | `src/services/session/` · `src/services/` | Sincronização de cookies em memória/disco (`sessionStore.js`), auto-renovação headless (`cookieRefresher.js`), download autenticado (`mediaDownloader.js`) e limpeza por TTL (`cleanupService.js`). |
| **Playground** | `public/` | Interface web estática sem dependências externas, compatível com a política CSP do `helmet`. |

---

## 2. Decisões Críticas de Engenharia

### 2.1. Geração de Vídeo (Veo) sem Queima Duplicada de Cota
No `gemini-web-sdk` (`v2.3.0`), quando o Google inicia a renderização assíncrona de vídeo em segundo plano, o stream HTTP inicial é encerrado antes da conclusão, disparando `APIError('Stream interrupted or truncated.')`. Como `_generate()` possui `retries = 5` por padrão, o SDK reenviaria o prompt diversas vezes em uma única chamada.

Para proteger a cota diária da conta:
1. `createSingleAttemptClient()` em `src/services/gemini/videoService.js` força `retries = 0`.
2. Quando o stream fecha após abrir uma conversa (`cid`), `pollAsyncVideoGeneration()` monitora passivamente o histórico (`READ_CHAT`, zero consumo de cota) a cada 10s até o `.mp4` finalizar.
3. Caso o download falhe temporariamente, `GET /recent-videos` permite recuperar o `.mp4` já pronto do histórico sem nova geração.

### 2.2. Download Autenticado de Vídeo (`.mp4`)
O download de vídeos em `contribution.usercontent.google.com` realiza redirecionamentos entre subdomínios Google nos quais clientes HTTP padrão descartam o cabeçalho `Cookie`, resultando em `HTTP 403`.

O serviço `src/services/mediaDownloader.js` resolve isso em duas camadas:
1. **Camada 1 (HTTP direto):** segue redirecionamentos manualmente (`redirect: 'manual'`), reenviando o jar completo de cookies exclusivamente para domínios oficiais do Google (`google.com`, `googleusercontent.com`) e validando o átomo `ftyp` do container MP4 antes de salvar.
2. **Camada 2 (Fallback via Chrome CDP):** caso o HTTP direto não obtenha o binário válido, utiliza `Browser.setDownloadBehavior` em sessão autenticada.

### 2.3. Controles de Segurança Aplicados
- **Fail-fast em produção:** `NODE_ENV=production` aborta o boot caso `API_SECRET_KEY` esteja ausente, use valor de exemplo ou tenha menos de 16 caracteres.
- **Proteção contra LFI e SSRF:** `src/utils/safeImageInput.js` rejeita caminhos locais de disco, bloqueia IPs privados/loopback/link-local (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, IPv6 locais), desabilita redirects abertos e valida *magic bytes* de imagem (`JPEG`, `PNG`, `WebP`) até 10 MB, gravando arquivos temporários fora de `STORAGE_DIR`.
- **Isolamento de metadados internos:** `stripInternalFields()` remove `caminhoLocal` e URLs internas autenticadas antes de serializar respostas JSON, e os arquivos em `/media` usam 96 bits de entropia aleatória (`crypto.randomBytes(12)`).
