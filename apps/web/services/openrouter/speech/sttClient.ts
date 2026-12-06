import { fetchWithSupabaseAuth } from '../../auth/supabaseAuth.ts';
import { getBackendUrl } from '../transport/config.ts';

export const MAX_STT_AUDIO_BYTES = 12 * 1024 * 1024;
const STT_TOTAL_REQUEST_TIMEOUT_MS = 80_000;

export type SttAudioFormat = 'aac' | 'flac' | 'm4a' | 'mp3' | 'ogg' | 'wav' | 'webm';

interface SttResponse {
  text?: unknown;
}

export const requestSpeechTranscription = async (
  audio: Blob,
  format: SttAudioFormat,
  language = 'it',
  signal?: AbortSignal
): Promise<string> => {
  if (audio.size > MAX_STT_AUDIO_BYTES) {
    throw new Error('Registrazione troppo lunga.');
  }
  const metadata = new URLSearchParams({ format, language });
  const timeout = AbortSignal.timeout(STT_TOTAL_REQUEST_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  requestSignal.throwIfAborted();
  const response = await fetchWithSupabaseAuth(`${getBackendUrl()}/api/stt?${metadata}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: audio,
    signal: requestSignal,
  });

  if (!response.ok) {
    throw new Error('Trascrizione non riuscita. Riprova.');
  }

  const payload: SttResponse = await response.json().catch(() => ({}));
  if (typeof payload.text !== 'string' || !payload.text.trim()) {
    throw new Error('Trascrizione non riuscita. Riprova.');
  }

  return payload.text.trim();
};
