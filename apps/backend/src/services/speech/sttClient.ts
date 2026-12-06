import { STATUS_CODES } from 'node:http';
import { readDiagnosticResponseText } from '../../utils/sanitizeDiagnosticText.js';
import { isRecord } from '../../utils/validation.js';
import { getOpenRouterJsonHeaders, OPENROUTER_API_BASE_URL } from '../providers/openRouterApi.js';

export const DEFAULT_STT_MODEL = process.env.MODEL_STT || 'nvidia/parakeet-tdt-0.6b-v3';
export const DEFAULT_STT_FALLBACK_MODEL =
  process.env.MODEL_STT_FALLBACK || 'openai/whisper-large-v3-turbo';
export const STT_ATTEMPT_TIMEOUTS_MS = [20_000, 25_000, 30_000] as const;
export const SUPPORTED_STT_AUDIO_FORMATS = [
  'aac',
  'flac',
  'm4a',
  'mp3',
  'ogg',
  'wav',
  'webm',
] as const;

export type SttAudioFormat = (typeof SUPPORTED_STT_AUDIO_FORMATS)[number];

interface TranscribeAudioRequest {
  data: string;
  format: SttAudioFormat;
  language?: string;
}

interface TranscriptionResult {
  generationId?: string;
  text: string;
  usage?: Record<string, unknown>;
}

const PERMANENT_STATUSES = new Set([400, 401, 402, 403, 413, 422]);

async function readSttProviderError(response: Response) {
  const detail = await readDiagnosticResponseText(response);
  let payload: unknown;
  try {
    payload = JSON.parse(detail);
  } catch {
    return undefined;
  }
  if (!isRecord(payload) || !isRecord(payload.error) || typeof payload.error.code !== 'number')
    return undefined;

  // Provider prose and raw metadata can echo audio or a transcript.
  const code = payload.error.code;
  const reason = STATUS_CODES[code];
  return reason ? { code, reason } : undefined;
}

class SttResponseError extends Error {
  constructor(
    readonly status: number,
    readonly providerError: Awaited<ReturnType<typeof readSttProviderError>>
  ) {
    super('Il servizio STT non ha completato la richiesta.');
  }
}

function providerHeaders() {
  try {
    return getOpenRouterJsonHeaders();
  } catch (cause) {
    console.warn('[Nous] OpenRouter STT request failed', { failureClass: 'permanent' });
    throw new Error('Il servizio STT non ha completato la richiesta. Riprova tra poco.', { cause });
  }
}

async function transcribeAttempt(
  headers: ReturnType<typeof providerHeaders>,
  body: string,
  signal: AbortSignal
): Promise<TranscriptionResult> {
  const response = await fetch(`${OPENROUTER_API_BASE_URL}/audio/transcriptions`, {
    method: 'POST',
    headers,
    body,
    signal,
  });
  if (!response.ok) {
    const providerError = await readSttProviderError(response);
    throw new SttResponseError(response.status, providerError);
  }

  const payload: unknown = await response.json().catch(() => null);
  signal.throwIfAborted();
  if (!isRecord(payload) || typeof payload.text !== 'string' || !payload.text.trim()) {
    throw new Error('Il servizio STT non ha restituito una trascrizione valida.');
  }

  return {
    text: payload.text.trim(),
    usage: isRecord(payload.usage) ? payload.usage : undefined,
    generationId: response.headers.get('x-generation-id') || undefined,
  };
}

function reportAttemptFailure(
  cause: unknown,
  attempt: number,
  model: string,
  signal?: AbortSignal
) {
  const status = cause instanceof SttResponseError ? cause.status : undefined;
  const permanent = status !== undefined && PERMANENT_STATUSES.has(status);
  let failureClass = permanent ? 'permanent' : 'transient';
  if (signal?.aborted) failureClass = 'aborted';
  console.warn('[Nous] OpenRouter STT request failed', {
    attempt,
    status,
    model,
    failureClass,
    providerError: cause instanceof SttResponseError ? cause.providerError : undefined,
  });
  return failureClass;
}

class STTClient {
  async transcribeAudio(
    request: TranscribeAudioRequest,
    signal?: AbortSignal
  ): Promise<TranscriptionResult> {
    const headers = providerHeaders();
    let serialized: { model: string; body: string } | undefined;
    const runAttempt = async (attemptIndex: number): Promise<TranscriptionResult> => {
      const isFinalAttempt = attemptIndex === STT_ATTEMPT_TIMEOUTS_MS.length - 1;
      const model = isFinalAttempt ? DEFAULT_STT_FALLBACK_MODEL : DEFAULT_STT_MODEL;

      try {
        signal?.throwIfAborted();
        if (serialized?.model !== model) {
          serialized = {
            model,
            body: JSON.stringify({
              input_audio: { data: request.data, format: request.format },
              language: request.language,
              model,
            }),
          };
        }
        const timeout = AbortSignal.timeout(STT_ATTEMPT_TIMEOUTS_MS[attemptIndex]);
        return await transcribeAttempt(
          headers,
          serialized.body,
          signal ? AbortSignal.any([signal, timeout]) : timeout
        );
      } catch (cause) {
        const failureClass = reportAttemptFailure(cause, attemptIndex + 1, model, signal);
        if (failureClass !== 'transient' || isFinalAttempt) {
          throw new Error('Il servizio STT non ha completato la richiesta. Riprova tra poco.', {
            cause,
          });
        }
        return runAttempt(attemptIndex + 1);
      }
    };

    return runAttempt(0);
  }
}

export const sttClient = new STTClient();
