import { Router } from 'express';
import { getHealth, getModels, getVoices } from '../controllers/publicController.js';
import { authMiddleware } from '../middlewares/auth.js';

const router = Router();

router.get('/health', getHealth);
router.get('/voices', getVoices);
// /models consulta a conta Google (pode abrir o Chrome): exige API Key
router.get('/models', authMiddleware, getModels);

export default router;
