import { type Request, type Response, Router } from 'express';

import { getCurrentUser } from '../../auth/currentUser.js';
import {
  getResolvedModelConfigForUser,
  resolveImageModelConfig,
} from '../../config/modelConfig.js';
import {
  DEFAULT_IMAGE_MODEL,
  imageClient,
  OPENAI_IMAGE_REQUIRES_WORKFLOW,
  toGeneratedImageDataUrl,
} from '../../services/visuals/imageClient.js';

const router = Router();
const MAX_IMAGE_PROMPT_CHARS = 12_000;

router.get('/models', async (req: Request, res: Response) => {
  try {
    const currentUser = getCurrentUser(req);
    const modelConfig = await getResolvedModelConfigForUser(currentUser);
    const { provider, model } = resolveImageModelConfig(modelConfig);
    if (provider !== 'openrouter') {
      return res.json({
        success: true,
        available: provider !== 'openai',
        defaultModel: model,
        selectedModel: model,
        models: [{ id: model, name: model }],
      });
    }
    const models = await imageClient.listModels();
    return res.json({
      success: true,
      available: true,
      defaultModel: DEFAULT_IMAGE_MODEL,
      selectedModel: model,
      models,
    });
  } catch (error) {
    console.error('[Image Models Route] Error:', error);
    return res.status(502).json({
      success: false,
      error: 'Impossibile recuperare i modelli immagini.',
    });
  }
});

router.post('/generate', async (req: Request, res: Response) => {
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
  if (!prompt || prompt.length > MAX_IMAGE_PROMPT_CHARS) {
    return res.status(400).json({
      success: false,
      error: 'Descrizione immagine non valida.',
    });
  }

  try {
    const currentUser = getCurrentUser(req);
    const modelConfig = await getResolvedModelConfigForUser(currentUser);
    const selection = resolveImageModelConfig(modelConfig);
    if (selection.provider === 'openai') {
      return res.status(422).json({
        success: false,
        code: OPENAI_IMAGE_REQUIRES_WORKFLOW,
        error: 'Generazione immagine non disponibile per questa richiesta.',
      });
    }
    const image = await imageClient.generateImage({ prompt, ...selection });
    if (image.generationId) {
      res.set('X-Generation-Id', image.generationId);
    }

    return res.json({
      success: true,
      dataUrl: toGeneratedImageDataUrl(image),
      mediaType: image.mediaType,
      usage: image.usage,
    });
  } catch (error) {
    console.error('[Images Route] Error:', error);
    return res.status(502).json({
      success: false,
      error: 'Generazione immagine non riuscita.',
    });
  }
});

export default router;
