import { Router } from 'express';
import { getHealth, getModels, getVoices } from '../controllers/publicController.js';

const router = Router();

router.get('/health', getHealth);
router.get('/voices', getVoices);
router.get('/models', getModels);

export default router;
