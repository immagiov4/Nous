import { type Request, type RequestHandler, type Response, Router, raw } from 'express';

import {
  type SttAudioFormat,
  SUPPORTED_STT_AUDIO_FORMATS,
  sttClient,
} from '../../services/speech/sttClient.js';

import { isRecord } from '../../utils/validation.js';

const router = Router();
const MAX_STT_AUDIO_BYTES = 12 * 1024 * 1024;
export const parseSttAudio: RequestHandler = raw({
  type: 'application/octet-stream',
  limit: MAX_STT_AUDIO_BYTES,
});
const NON_BASE64_CHARACTER = /[^A-Za-z0-9+/]/u;
const LANGUAGE_CODE_PATTERN = /^[a-z]{2}$/;
const supportedFormats = new Set<string>(SUPPORTED_STT_AUDIO_FORMATS);

function base64Padding(data: string) {
  if (data.endsWith('==')) return 2;
  return data.endsWith('=') ? 1 : 0;
}

const isSupportedFormat = (value: unknown): value is SttAudioFormat =>
  typeof value === 'string' && supportedFormats.has(value);

function parseTranscriptionRequest(req: Request) {
  const body: unknown = req.body;
  const rawAudio = Buffer.isBuffer(body) ? body : undefined;
  const legacy = isRecord(body) ? body : {};
  const { format, language } = rawAudio ? req.query : legacy;
  const data = typeof legacy.data === 'string' ? legacy.data : '';

  const padding = base64Padding(data);
  const bytes = Math.floor((data.length * 3) / 4) - padding;
  if (bytes > MAX_STT_AUDIO_BYTES) return { status: 413, error: 'Registrazione troppo lunga.' };

  const validBase64 =
    bytes > 0 &&
    data.length % 4 === 0 &&
    !NON_BASE64_CHARACTER.test(padding ? data.slice(0, -padding) : data);
  if (rawAudio ? rawAudio.length === 0 : !validBase64)
    return { status: 400, error: 'Audio non valido.' };

  if (!isSupportedFormat(format)) return { status: 400, error: 'Formato audio non supportato.' };

  if (
    language !== undefined &&
    (typeof language !== 'string' || !LANGUAGE_CODE_PATTERN.test(language))
  )
    return { status: 400, error: 'Codice lingua non valido.' };

  return { request: { data: rawAudio?.toString('base64') ?? data, format, language } };
}

router.post('/', async (req: Request, res: Response) => {
  const input = parseTranscriptionRequest(req);
  if (!input.request) return res.status(input.status).json({ success: false, error: input.error });

  const controller = new AbortController();
  const abortOnDisconnect = () => controller.abort();
  res.once('close', abortOnDisconnect);

  try {
    if (res.destroyed) controller.abort();
    const transcription = await sttClient.transcribeAudio(input.request, controller.signal);
    if (controller.signal.aborted) return;

    if (transcription.generationId) {
      res.set('X-Generation-Id', transcription.generationId);
    }

    return res.json({
      success: true,
      text: transcription.text,
      usage: transcription.usage,
    });
  } catch (error) {
    if (controller.signal.aborted) return;
    console.error('[STT Route] Error:', error);
    return res.status(502).json({
      success: false,
      error: 'Trascrizione non riuscita.',
    });
  } finally {
    res.off('close', abortOnDisconnect);
  }
});

export default router;
