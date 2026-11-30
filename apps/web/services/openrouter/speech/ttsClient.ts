import type { LessonPlaybackBlock } from '@shared/playback/lessonPlayback';
import * as z from 'zod';
import { fetchWithSupabaseAuth } from '../../auth/supabaseAuth.ts';
import { getBackendUrl } from '../transport/config.ts';
import type { TtsModelsResponse, TtsStatusResponse } from '../transport/types.ts';

const TTS_DISCOVERY_REQUEST_TIMEOUT_MS = 5_000;

interface GenerateSpeechPayload {
  block?: LessonPlaybackBlock;
  target?: { projectId: string; sectionId: string };
  model: string;
  text: string;
  voice: string;
  speed: number;
}

export interface SpeechAudioResponse {
  audioBuffer: ArrayBuffer;
  contentType: string;
}

const TtsErrorResponseSchema = z.object({
  error: z.string().optional(),
  retryAfterMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  maxRetryDelayMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});

const TtsVoicesResponseSchema = z.object({
  voices: z.array(z.object({ id: z.string(), name: z.string(), language: z.string() })),
});

export class TtsRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retry: Pick<
      z.infer<typeof TtsErrorResponseSchema>,
      'retryAfterMs' | 'maxRetryDelayMs'
    > = {}
  ) {
    super(message);
    this.name = 'TtsRequestError';
  }
}

export const requestSpeechAudio = async (
  payload: GenerateSpeechPayload
): Promise<SpeechAudioResponse> => {
  const response = await fetchWithSupabaseAuth(`${getBackendUrl()}/api/tts`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const parsed = TtsErrorResponseSchema.safeParse(await response.json().catch(() => ({})));
    const errorData = parsed.success ? parsed.data : {};
    throw new TtsRequestError(
      `TTS API error: ${response.status} - ${errorData.error || 'Unknown error'}`,
      response.status,
      { retryAfterMs: errorData.retryAfterMs, maxRetryDelayMs: errorData.maxRetryDelayMs }
    );
  }

  return {
    audioBuffer: await response.arrayBuffer(),
    contentType: response.headers.get('content-type') || 'audio/mpeg',
  };
};

export const requestTtsStatus = async (): Promise<TtsStatusResponse> => {
  const response = await fetchWithSupabaseAuth(`${getBackendUrl()}/api/status`, {
    method: 'GET',
    signal: AbortSignal.timeout(TTS_DISCOVERY_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Status check failed: ${response.status}`);
  }

  return (await response.json()) as TtsStatusResponse;
};

export const requestTtsVoices = async () => {
  const response = await fetchWithSupabaseAuth(`${getBackendUrl()}/api/voices`, {
    method: 'GET',
    signal: AbortSignal.timeout(TTS_DISCOVERY_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`TTS voice discovery failed: ${response.status}`);
  }

  return TtsVoicesResponseSchema.parse(await response.json()).voices;
};

export const requestTtsModels = async (): Promise<TtsModelsResponse> => {
  const response = await fetchWithSupabaseAuth(`${getBackendUrl()}/api/tts/models`, {
    method: 'GET',
    signal: AbortSignal.timeout(TTS_DISCOVERY_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`TTS model discovery failed: ${response.status}`);
  }

  return (await response.json()) as TtsModelsResponse;
};
