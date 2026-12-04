# Política de Segurança

## Versões suportadas

Somente a versão mais recente da branch `main` recebe correções de segurança.

## Como reportar uma vulnerabilidade

**Não abra uma issue pública.** Use o [relato privado de vulnerabilidades do GitHub](https://github.com/AlefdeJesus/Open-Gemini-API/security/advisories/new) ("Security" → "Report a vulnerability"). Inclua passos para reproduzir, impacto e a versão afetada. Respondemos assim que possível.

## O que este projeto protege (e o que não)

Esta API dá acesso à **sua conta Google** via cookies de sessão. Por isso:

- Nunca publique o `.env`, `storage/chrome-profile/` nem logs que contenham cookies/tokens.
- Em produção use `NODE_ENV=production`, uma `API_SECRET_KEY` forte (o servidor recusa iniciar sem ela), HTTPS e `CORS_ORIGIN` restrito.
- Se um cookie vazar: saia de todos os dispositivos em <https://myaccount.google.com/device-activity>, apague `storage/chrome-profile/` e faça `npm run login` novamente.
- Não use `NODE_TLS_REJECT_UNAUTHORIZED=0` em produção.

## Fora de escopo

- Mudanças no site do Google que quebrem o `gemini-web-sdk`.
- Bloqueio, limite ou suspensão da conta Google causados por automação (veja o aviso no [README](README.md)).
