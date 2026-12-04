import { Router } from 'express';
import { getSessionStatus, postRefreshCookies } from '../controllers/sessionController.js';
import { authMiddleware } from '../middlewares/auth.js';

const router = Router();

router.get('/session-status', authMiddleware, getSessionStatus);
router.post('/refresh-cookies', authMiddleware, postRefreshCookies);
// Alias legado de /refresh-cookies (agora também protegido por API Key)
router.post('/renew-cookies', authMiddleware, postRefreshCookies);

export default router;
