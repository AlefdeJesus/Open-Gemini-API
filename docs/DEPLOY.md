# 🌐 Deploy em servidor Linux (VPS)

> [!CAUTION]
> Sua API dá acesso à sua conta Google. Em produção use **`NODE_ENV=production`**, uma **`API_SECRET_KEY` forte**, **HTTPS** e (se possível) um firewall limitando quem acessa.

## 1. Pré-requisitos

```bash
sudo apt update && sudo apt install -y chromium-browser || sudo apt install -y chromium
```

Rode o servidor com um **usuário comum** (não root): o Chrome usa `--no-sandbox` no modo headless.

## 2. Autenticação na VPS

A VPS normalmente não tem tela. Escolha uma opção:

**A) Logar no seu PC e copiar a sessão (mais simples)**
1. No seu computador: `npm run login`.
2. Copie as linhas `GEMINI_*` do `.env` do PC para o `.env` da VPS (use `scp`/gerenciador de segredos; **nunca** por chat/e-mail).
3. A VPS passa a renovar a sessão sozinha em modo headless.

**B) Login via VNC/noVNC** (desktop remoto na VPS): abra um terminal dentro da sessão gráfica e rode `npm run login`.

## 3. Rodar com PM2

```bash
npm install -g pm2
pm2 start src/server.js --name gemini-api --node-args="--max-http-header-size=65536"
pm2 startup && pm2 save
```

No `.env` de produção:

```env
NODE_ENV=production
API_SECRET_KEY=<chave forte>
BASE_URL=https://api.seudominio.com
TRUST_PROXY=1
CORS_ORIGIN=https://seu-app.com
```

## 4. Nginx com timeout estendido

Vídeo e Deep Research demoram: **timeouts ≥ 900 s**.

```nginx
server {
    listen 80;
    server_name api.seudominio.com;

    client_max_body_size 20M;
    proxy_buffer_size 128k;
    proxy_buffers 4 256k;
    proxy_busy_buffers_size 256k;

    location / {
        proxy_pass http://127.0.0.1:3333;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_connect_timeout 60s;
        proxy_send_timeout    900s;
        proxy_read_timeout    900s;
        send_timeout          900s;
        proxy_buffering       off;
    }
}
```

Ative HTTPS com `sudo certbot --nginx -d api.seudominio.com`.

## 5. Checklist de produção

- [ ] `NODE_ENV=production` e `API_SECRET_KEY` forte (o servidor recusa iniciar sem ela)
- [ ] `TRUST_PROXY=1` apenas se houver Nginx/Cloudflare na frente
- [ ] HTTPS ativo e `BASE_URL` com `https://`
- [ ] `CORS_ORIGIN` restrito
- [ ] `.env` com permissão `chmod 600 .env`
- [ ] **Sem** `NODE_TLS_REJECT_UNAUTHORIZED=0`
- [ ] Timeouts do proxy ≥ 900 s
