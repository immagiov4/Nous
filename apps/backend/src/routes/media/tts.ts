// Exposes text-to-speech routes for the backend API.
import { segmentLessonPlayback } from '@shared/playback/lessonPlayback';
import { LessonPlaybackBlockSchema } from '@shared/playback/lessonPlaybackSchema';
import { type Request, type Response, Router } from 'express';
import * as z from 'zod';
import { getCurrentUser } from '../../auth/currentUser.js';
import {
  ensureGlobalModelConfigReady,
  getResolvedModelConfigForUser,
} from '../../config/modelConfig.js';
import { prepareSpeech, synthesizeSpeech } from '../../services/speech/speechPreparation.js';
import {
  MAX_TTS_TEXT_CHARS,
  OpenRouterTtsError,
  ttsClient,
} from '../../services/speech/ttsClient.js';
import {
  LessonPlaybackStaleError,
  LessonPlaybackTargetError,
} from '../../workflows/playback/lessonPlaybackApi.js';

const router = Router();
const speechTargetSchema = z
  .object({ projectId: z.string().trim().min(1), sectionId: z.string().trim().min(1) })
  .strict();
const speechSourceSchema = z
  .object({
    block: LessonPlaybackBlockSchema.optional(),
    target: speechTargetSchema.optional(),
  })
  .refine(source => Boolean(source.block) === Boolean(source.target));
const TTS_AUDIO_CACHE_MAX_AGE_SECONDS = 3_600;
const TTS_MODELS_UNAVAILABLE = 'Impossibile recuperare i modelli TTS.';

/**
 * GET /api/tts/models
 * Describe the reader's profile-selected speech model.
 */
router.get('/models', async (req: Request, res: Response) => {
  if (res.destroyed) return;
  try {
    if (!ensureGlobalModelConfigReady()) {
      return res.status(503).json({ success: false, error: TTS_MODELS_UNAVAILABLE });
    }
    const { ttsModel } = await getResolvedModelConfigForUser(getCurrentUser(req));
    if (res.destroyed) return;
    const models = await ttsClient.listModels();
    res.json({
      success: true,
      defaultModel: ttsModel,
      models: models.filter(model => model.id === ttsModel),
    });
  } catch (error) {
    console.error('[TTS Models Route] Error:', error);
    res.status(502).json({
      success: false,
      error: TTS_MODELS_UNAVAILABLE,
    });
  }
});

const sendSpeechError = (res: Response, error: unknown) => {
  if (error instanceof LessonPlaybackTargetError)
    return res.status(404).json({ success: false, error: 'Lezione non trovata.' });
  if (error instanceof LessonPlaybackStaleError)
    return res
      .status(409)
      .json({ success: false, error: 'La lezione è cambiata. Riaprila per ascoltarla.' });
  console.error('[TTS Route] Error:', error);
  res.status(502).json({
    success: false,
    error: 'Generazione vocale non riuscita.',
    ...(error instanceof OpenRouterTtsError
      ? {
          retryAfterMs: error.failure.retryAfterMs,
          maxRetryDelayMs: error.failure.maxRetryDelayMs,
        }
      : {}),
  });
};

/**
 * POST /api/tts
 * Generate speech from text
 *
 * Body: { text: string, voice?: string, speed?: number }
 * Returns: audio binary data
 */
router.post('/', async (req: Request, res: Response) => {
  try {
    const { text, speed, voice } = req.body;
    const user = getCurrentUser(req);
    const modelConfig = await getResolvedModelConfigForUser(user);

    if (!text || typeof text !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'Il testo è obbligatorio e deve essere una stringa.',
      });
    }

    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const signal = controller.signal;
    const source = speechSourceSchema.safeParse(req.body);
    if (!source.success)
      return res.status(400).json({ success: false, error: 'Richiesta di ascolto non valida.' });
    const { block: sourceBlock, target } = source.data;
    if (!target && text.trim().length > MAX_TTS_TEXT_CHARS)
      return res.status(400).json({
        success: false,
        error: `Testo troppo lungo. Massimo ${MAX_TTS_TEXT_CHARS} caratteri per richiesta.`,
      });
    const blocks = sourceBlock
      ? [sourceBlock]
      : segmentLessonPlayback([{ type: 'markdown', markdown: text }]);
    const prepared = [];
    for (const source of blocks) {
      const { prepared: _clientPrepared, audio: _clientAudio, ...raw } = source;
      const block = { ...raw, audio: [] };
      prepared.push(
        await prepareSpeech({
          userId: user.id,
          block,
          target,
          config: modelConfig,
          signal,
        })
      );
    }
    const speech = prepared.map(result => result.block.speech).join(' ');
    const generatedAudio = await synthesizeSpeech({
      text: speech,
      signal,
      model: modelConfig.ttsModel,
      voice: typeof voice === 'string' && voice.trim() ? voice.trim() : modelConfig.ttsVoice,
      speed,
    });

    res.set({
      'Content-Type': generatedAudio.contentType,
      'Content-Length': generatedAudio.audioBuffer.byteLength.toString(),
      'Cache-Control': `public, max-age=${TTS_AUDIO_CACHE_MAX_AGE_SECONDS}`,
    });

    if (generatedAudio.generationId) {
      res.set('X-Generation-Id', generatedAudio.generationId);
    }

    res.send(Buffer.from(generatedAudio.audioBuffer));
  } catch (error) {
    sendSpeechError(res, error);
  }
});

export default router;
