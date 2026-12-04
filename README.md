<div align="center">

# ✦ Gemini Custom API

**Transforme sua conta Google Gemini em uma API REST: texto, imagens, vídeos (Veo), áudio e Deep Research.**

![Node](https://img.shields.io/badge/node-%3E%3D18-3c873a)
![License](https://img.shields.io/badge/license-MIT-blue)
![Status](https://img.shields.io/badge/status-experimental-orange)

[Início rápido](#-início-rápido-5-minutos) · [Playground](#-playground-interativo) · [Endpoints](#-endpoints) · [Deploy](docs/DEPLOY.md) · [Problemas comuns](docs/TROUBLESHOOTING.md)

</div>

---

> [!WARNING]
> **Projeto não oficial.** Usa o pacote comunitário [`gemini-web-sdk`](https://www.npmjs.com/package/gemini-web-sdk), que fala com a **interface web** do Gemini usando os cookies da sua conta (não é a API oficial do Google Cloud/Vertex).
> - Use **apenas com sua própria conta**, para fins pessoais e educacionais. Automatizar a interface web pode violar os Termos de Serviço do Google e **a conta pode ser limitada ou suspensa**. Considere uma conta secundária.
> - A API **dá acesso à sua conta**: nunca exponha o servidor sem `API_SECRET_KEY` forte e nunca publique seu `.env` ou a pasta `storage/chrome-profile/`.
> - Mudanças no site do Google podem quebrar o SDK a qualquer momento.
> - Para produção/comercial, prefira a [API oficial do Gemini](https://ai.google.dev/).

## ✨ O que ela faz

| | Recurso | Rota |
|---|---|---|
| 💬 | Texto (com instrução de sistema e escolha de modelo) | `POST /generate-text` |
| 🖼️ | Imagens em alta resolução | `POST /generate-image` |
| 🎬 | Vídeos `.mp4` com Veo (1 pedido = 1 vídeo) | `POST /generate-video` |
| 🎙️ | Narração neural (Edge TTS) ou história criada pelo Gemini | `POST /generate-audio` |
| 🔎 | Deep Research | `POST /research` |
| 🧪 | Painel web para testar tudo sem código | `GET /playground/` |

Inclui: autenticação por API Key (comparação em tempo constante), rate limit, limpeza automática de mídias, renovação automática de sessão e integração fácil com **n8n**.

## 🚀 Início rápido (5 minutos)

**Requisitos:** Node.js 18+, Google Chrome ou Chromium e uma conta Google com acesso ao [Gemini](https://gemini.google.com).

```bash
git clone https://github.com/AlefdeJesus/Open-Gemini-API.git
cd Open-Gemini-API
npm install
cp .env.example .env        # Windows (cmd): copy .env.example .env
```

1. **Defina sua chave** no `.env` (`API_SECRET_KEY`). Gere uma forte com:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
2. **Faça login no Google** (abre o Chrome; entre na sua conta e aguarde o Gemini carregar):
   ```bash
   npm run login
   ```
3. **Suba o servidor:**
   ```bash
   npm start
   ```
4. **Abra o playground:** <http://localhost:3333/playground/>, cole a API Key e teste. 🎉

Ou via terminal:

```bash
curl -X POST http://localhost:3333/generate-text \
  -H "Content-Type: application/json" \
  -H "x-api-key: SUA_CHAVE" \
  -d '{"prompt":"Explique computação quântica em 3 tópicos."}'
```

## 🧪 Playground interativo

Abra `http://localhost:3333/playground/`: formulários para cada endpoint, seletor dinâmico de **modelos** e **vozes**, player embutido para vídeo/imagem/áudio, cronômetro e o **comando cURL equivalente** de cada chamada. A chave fica só na aba do seu navegador (`sessionStorage`).

## 📡 Endpoints

Todas as rotas ficam na raiz (`http://localhost:3333/<rota>`). Rotas marcadas com 🔒 exigem `x-api-key: <chave>` ou `Authorization: Bearer <chave>`.

| Método | Rota | | Descrição |
|---|---|---|---|
| `GET` | `/health` | | Status, versão e uptime |
| `GET` | `/voices` | | Catálogo de vozes do Edge TTS |
| `GET` | `/models` | 🔒 | Modelos Gemini disponíveis na **sua** conta (`?refresh=true` força nova consulta) |
| `POST` | `/generate-text` | 🔒 | `prompt`, `systemMessage?`, `model?` |
| `POST` | `/generate-image` | 🔒 | `prompt`, `model?` (`?stream=true` devolve o binário) |
| `POST` | `/generate-video` | 🔒 | `prompt`, `aspectRatio?`, `image?`, `model?` |
| `GET` | `/recent-videos` | 🔒 | Baixa vídeo já pronto do histórico (`?cid=`), **sem gastar cota** |
| `POST` | `/generate-audio` | 🔒 | `text` (narrar roteiro) **ou** `prompt` (Gemini cria a história) |
| `POST` | `/research` | 🔒 | `query` |
| `GET` | `/session-status` | 🔒 | Confere se a sessão Google está ativa |
| `POST` | `/refresh-cookies` | 🔒 | Renova a sessão agora (`/renew-cookies` é alias antigo) |
| `GET` | `/media/:arquivo` | | Arquivos gerados (apagados após `MEDIA_MAX_AGE_HOURS`) |

Exemplos prontos em **cURL, PowerShell, JavaScript, Python e n8n**: [REQUISICOES.md](REQUISICOES.md) · [requests.http](requests.http) (VS Code REST Client).

### 🎬 Sobre vídeos (leia antes de testar)

- Gerar vídeo leva **1 a 3 minutos**; configure timeouts de cliente/proxy ≥ 10 min.
- Cada chamada envia **um único pedido** ao Google. **Não repita a requisição** enquanto espera: contas têm cota diária de vídeos (a mensagem "Limite atingido · Redefinido às HH:MM" aparece no Gemini).
- Se a geração terminar mas o download falhar, a API responde `502 VIDEO_DOWNLOAD_FAILED` com o `cid`; recupere o arquivo depois com `GET /recent-videos?cid=...`, sem gastar cota.
- Escolha de modelo: veja `GET /models`. Se omitir `model`, a API usa o modelo **Auto** da conta.

## ⚙️ Configuração

Todas as variáveis estão comentadas em [`.env.example`](.env.example). As principais:

| Variável | Para quê |
|---|---|
| `API_SECRET_KEY` | Chave dos seus clientes. **Obrigatória e forte em produção** (o servidor recusa iniciar sem ela) |
| `BASE_URL` | URL pública usada nos links de mídia |
| `TRUST_PROXY` | `1` se estiver atrás de Nginx/Cloudflare |
| `CORS_ORIGIN` | Restrinja em produção (padrão `*`) |
| `GEMINI_TIMEOUT_MS` | Espera máxima por geração/download (padrão 5 min) |
| `MEDIA_MAX_AGE_HOURS` | Retenção das mídias geradas |

## 🧰 Comandos

| Comando | O que faz |
|---|---|
| `npm start` / `npm run dev` | Inicia o servidor (o `dev` recarrega ao salvar) |
| `npm run login` | Abre o Chrome para você logar e salva a sessão |
| `npm run refresh-cookies` | Testa a renovação silenciosa da sessão |
| `npm run clean-profile` | Apaga o perfil do Chrome (reinicia a sessão) |
| `npm test` | Roda os testes (não precisam de conta Google) |

## 🏗️ Como funciona

```mermaid
flowchart LR
  C["Cliente (n8n, app, curl, playground)"] -->|"x-api-key"| A["Express API"]
  A --> G["gemini-web-sdk"]
  A --> T["Edge TTS"]
  G -->|"cookies da sessão"| W["Gemini Web (Google)"]
  A --> D["mediaDownloader (cookies + Chrome fallback)"]
  D --> M[("storage/media")]
  A -->|"/media/arquivo"| C
  R["cookieRefresher (Chrome headless)"] -.->|"renova a cada N horas"| G
```

<details>
<summary><b>📁 Estrutura do projeto</b></summary>

```text
├── public/                      # Playground (HTML/CSS/JS estáticos)
├── scripts/                     # login-gemini, refresh-cookies, inspect-video-rpc (debug)
├── src/
│   ├── server.js · app.js       # Entrada HTTP e configuração do Express
│   ├── config/                  # env.js, version.js, voicesCatalog.js
│   ├── routes/ · controllers/   # Camada HTTP
│   ├── middlewares/             # auth (API Key) e rate limit
│   ├── errors/                  # AppError e mapeamento de erros do SDK
│   ├── utils/                   # validadores, URL base, entrada segura de imagem
│   └── services/
│       ├── geminiService.js     # Fachada dos serviços
│       ├── gemini/              # cliente, modelos, texto, imagem, vídeo
│       ├── tts/                 # processamento de texto e Edge TTS
│       ├── session/             # estado das credenciais
│       ├── browser/             # localização do Chrome
│       ├── cookieRefresher.js   # login e renovação de sessão (Puppeteer)
│       ├── mediaDownloader.js   # download autenticado de vídeo/imagem
│       └── cleanupService.js    # retenção de mídias
└── test/                        # node:test
```
</details>

## 🛡️ Segurança em resumo

- Rotas que usam sua conta (`/models`, `/session-status`, `/refresh-cookies`, `/recent-videos`, `/generate-*`) exigem API Key.
- `prepareImageFile` só aceita URL pública, data URI ou base64 (bloqueia caminhos locais e redes privadas).
- Respostas JSON não expõem caminhos do servidor.
- **Nunca** versione `.env` nem `storage/chrome-profile/` (estão no `.gitignore`). Reportar vulnerabilidades: [SECURITY.md](SECURITY.md).

## 🤝 Contribuindo

PRs são bem-vindos! Veja [CONTRIBUTING.md](CONTRIBUTING.md) e o [Código de Conduta](CODE_OF_CONDUCT.md). Histórico de versões em [CHANGELOG.md](CHANGELOG.md).

## 📄 Licença

[MIT](LICENSE). Este projeto não é afiliado, endossado ou patrocinado pelo Google.
