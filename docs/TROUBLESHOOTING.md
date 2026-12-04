# 🩺 Problemas comuns

| Sintoma / código | Causa provável | Como resolver |
|---|---|---|
| `401 MISSING_API_KEY` / `INVALID_API_KEY` | Chave ausente ou diferente de `API_SECRET_KEY` | Envie `x-api-key: <chave>` ou `Authorization: Bearer <chave>` |
| `401 GEMINI_AUTH_REQUIRED` / `GEMINI_AUTH_EXPIRED` | Sessão Google expirada | `npm run login` (se persistir: `npm run clean-profile` e logar de novo) |
| Servidor encerra ao iniciar com `[ERRO DE SEGURANÇA]` | `NODE_ENV=production` sem chave forte | Gere e defina `API_SECRET_KEY` (≥ 16 caracteres) |
| `self-signed certificate in certificate chain` | Proxy corporativo com inspeção SSL | Preferível: `NODE_EXTRA_CA_CERTS=/caminho/ca.pem`. Último recurso: `NODE_TLS_REJECT_UNAUTHORIZED=0` (só em desenvolvimento) |
| `Chrome não foi encontrado` | Chrome/Chromium ausente | Instale ou defina `PUPPETEER_EXECUTABLE_PATH` |
| `422 NO_VIDEO_GENERATED` | O Gemini recusou ou a conta não tem Veo | Teste o mesmo prompt em gemini.google.com; veja `GET /models` |
| `429 GOOGLE_VIDEO_CAPACITY_LIMIT` | Cota diária de vídeos esgotada | Aguarde o horário de reset exibido no Gemini |
| `502 VIDEO_DOWNLOAD_FAILED` | Vídeo gerado, mas o download falhou | `GET /recent-videos?cid=<cid da resposta>` (não gasta cota) |
| `404 NO_RECENT_VIDEO_FOUND` | Nenhum vídeo pronto nas conversas recentes | Informe o `cid` correto ou gere um vídeo |
| `This feature ... is not available for your account plan` | Modelo sem suporte a mídia no seu plano | Use `model` omitido (Auto) ou outro listado em `/models` |
| Rate limit (`429 RATE_LIMIT_EXCEEDED`) | Muitas requisições por IP | Ajuste `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS` |
| Atrás de Nginx, todos os clientes aparecem com o mesmo IP | Falta `TRUST_PROXY=1` | Defina no `.env` |

## Dicas

- **Teste sem código:** `http://localhost:3333/playground/`.
- **Diagnóstico da sessão:** `GET /session-status` (com a API Key).
- **Logs:** cada serviço registra prefixos como `[VIDEO GENERATION]`, `[GEMINI AUTH]` e `[MEDIA DOWNLOADER]`.
- **Gerando vídeo:** não repita a requisição enquanto aguarda; cada pedido consome cota da conta.
