import { beforeEach, describe, expect, test, vi } from 'vitest';

const fetchWithSupabaseAuthMock = vi.hoisted(() => vi.fn());

vi.mock('../../../../services/auth/supabaseAuth.ts', () => ({
  fetchWithSupabaseAuth: fetchWithSupabaseAuthMock,
}));

vi.mock('../../../../services/openrouter/transport/config.ts', () => ({
  getBackendUrl: () => 'http://localhost:3301',
}));

const { MAX_STT_AUDIO_BYTES, requestSpeechTranscription } = await import(
  '../../../../services/openrouter/speech/sttClient.ts'
);

describe('requestSpeechTranscription', () => {
  beforeEach(() => {
    fetchWithSupabaseAuthMock.mockReset();
  });

  test.each([
    ['audio/webm;codecs=opus', 'webm'],
    ['audio/mp4', 'm4a'],
  ] as const)('sends %s bytes to the authenticated STT route', async (mime, format) => {
    fetchWithSupabaseAuthMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          text: 'Testo trascritto.',
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      )
    );

    const audio = new Blob(['fake audio'], { type: mime });
    const text = await requestSpeechTranscription(audio, format, 'it');

    expect(text).toBe('Testo trascritto.');
    expect(fetchWithSupabaseAuthMock).toHaveBeenCalledWith(
      `http://localhost:3301/api/stt?format=${format}&language=it`,
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: audio,
      })
    );
  });

  test('rejects an oversized recording before opening the upload', async () => {
    const audio = new Blob([new Uint8Array(MAX_STT_AUDIO_BYTES + 1)]);
    await expect(requestSpeechTranscription(audio, 'webm', 'it')).rejects.toThrow();
    expect(fetchWithSupabaseAuthMock).not.toHaveBeenCalled();
  });

  test('caller cancellation reaches the upload signal', async () => {
    fetchWithSupabaseAuthMock.mockImplementation(
      (_url, { signal }: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
    );
    const caller = new AbortController();
    const upload = requestSpeechTranscription(new Blob(['audio']), 'webm', 'it', caller.signal);
    caller.abort();
    await expect(upload).rejects.toThrow('aborted');
  });

  test('returns a stable error without retrying a rejected backend request', async () => {
    fetchWithSupabaseAuthMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'provider detail' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(requestSpeechTranscription(new Blob(['audio']), 'webm', 'it')).rejects.toThrow(
      'Trascrizione non riuscita. Riprova.'
    );
    expect(fetchWithSupabaseAuthMock).toHaveBeenCalledTimes(1);
  });
});
