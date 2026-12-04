import express from 'express';
import path from 'node:path';
import helmet from 'helmet';
import cors from 'cors';
import config from './config/env.js';
import { globalErrorMiddleware, notFoundMiddleware } from './errors/errorHandler.js';
import apiLimiter from './middlewares/limiter.js';
import apiRouter from './routes/index.js';

const app = express();

// Só confie em X-Forwarded-For se houver proxy reverso real (TRUST_PROXY=1). Sem proxy, qualquer cliente
// poderia forjar o cabeçalho e burlar o rate limit por IP.
app.set('trust proxy', config.TRUST_PROXY);

app.use(
  helmet({
    // Permite carregamento de vídeos, imagens e áudios gerados em players e origens externas
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginEmbedderPolicy: false
  })
);

app.use(
  cors({
    origin: config.CORS_ORIGIN,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-api-key'],
    // credentials + origin '*' é inválido nos navegadores; só habilita com origem explícita
    credentials: config.CORS_ORIGIN !== '*'
  })
);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Serve os arquivos de mídia gerados (.mp4, .jpg, .png, .mp3) estaticamente em /media
const mediaStaticMiddleware = express.static(config.STORAGE_DIR, {
  dotfiles: 'ignore',
  etag: true,
  maxAge: '1d',
  setHeaders: (res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  }
});

app.use('/media', mediaStaticMiddleware);

// Painel interativo (HTML/JS estáticos, sem segredos). A API Key é digitada no navegador pelo usuário.
app.use('/playground', express.static(path.join(config.PROJECT_ROOT, 'public'), { index: 'index.html' }));

app.use('/', apiLimiter);
app.use('/', apiRouter);

app.get('/', (_req, res) => {
  res.status(200).json({
    sucesso: true,
    mensagem: 'API Gemini Web SDK online. Abra o playground para testar.',
    playground: `${config.BASE_URL}/playground/`,
    healthCheck: `${config.BASE_URL}/health`
  });
});

app.use(notFoundMiddleware);
app.use(globalErrorMiddleware);

export default app;
