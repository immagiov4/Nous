import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  DEFAULT_STT_FALLBACK_MODEL,
  DEFAULT_STT_MODEL,
  STT_ATTEMPT_TIMEOUTS_MS,
  sttClient,
} from '../../../src/services/speech/sttClient.js';

const ORIGINAL_OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;

describe('OpenRouter STT client', () => {
  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = 'test-openrouter-key';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (ORIGINAL_OPENROUTER_API_KEY === undefined) {
      delete process.env.OPENROUTER_API_KEY;
    } else {
      process.env.OPENROUTER_API_KEY = ORIGINAL_OPENROUTER_API_KEY;
    }
  });

  test('sends browser audio to the dedicated transcription endpoint', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            text: 'Testo trascritto.',
            usage: {
              cost: 0.00005,
              seconds: 2,
            },
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'X-Generation-Id': 'generation-1',
            },
          }
        )
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await sttClient.transcribeAudio({
      data: 'ZmFrZS1hdWRpbw==',
      format: 'webm',
      language: 'it',
    });

    expect(DEFAULT_STT_MODEL).toBe('nvidia/parakeet-tdt-0.6b-v3');
    expect(STT_ATTEMPT_TIMEOUTS_MS).toEqual([20_000, 25_000, 30_000]);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://openrouter.ai/api/v1/audio/transcriptions',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer test-openrouter-key',
          'Content-Type': 'application/json',
        }),
      })
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      input_audio: {
        data: 'ZmFrZS1hdWRpbw==',
        format: 'webm',
      },
      language: 'it',
      model: 'nvidia/parakeet-tdt-0.6b-v3',
    });
    expect(result).toEqual({
      text: 'Testo trascritto.',
      usage: {
        cost: 0.00005,
        seconds: 2,
      },
      generationId: 'generation-1',
    });
  });

  test('rejects successful responses without transcription text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ usage: { seconds: 1 } }), { status: 200 }))
    );

    await expect(
      sttClient.transcribeAudio({
        data: 'ZmFrZS1hdWRpbw==',
        format: 'webm',
      })
    ).rejects.toThrow('Il servizio STT non ha completato la richiesta. Riprova tra poco.');
  });

  test('hides provider failures behind a stable service error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { message: 'provider internal detail' } }), {
            status: 503,
          })
      )
    );

    await expect(
      sttClient.transcribeAudio({
        data: 'ZmFrZS1hdWRpbw==',
        format: 'webm',
      })
    ).rejects.toThrow('Il servizio STT non ha completato la richiesta. Riprova tra poco.');
  });

  test('logs the provider error code and its standard reason without echoed audio or text', async () => {
    const data = 'cHJpdmF0ZSBhdWRpbw==';
    const privateText = 'private spoken phrase';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: {
                code: 422,
                message: `Invalid audio ${data}: ${privateText}`,
                metadata: { raw: privateText },
              },
            }),
            { status: 422 }
          )
      )
    );

    await expect(sttClient.transcribeAudio({ data, format: 'webm' })).rejects.toThrow();
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        failureClass: 'permanent',
        providerError: { code: 422, reason: 'Unprocessable Entity' },
      })
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(data);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(privateText);
  });

  test.each([400, 401, 402, 403, 413, 422])('does not retry HTTP %i', async status => {
    const fetchMock = vi.fn(async () => new Response(null, { status }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(sttClient.transcribeAudio({ data: 'YWJj', format: 'webm' })).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('caller abort reaches the active provider request and prevents another attempt', async () => {
    const controller = new AbortController();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(
      (_url: string, { signal }: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
    );
    vi.stubGlobal('fetch', fetchMock);
    const transcribing = sttClient.transcribeAudio(
      { data: 'YWJj', format: 'webm' },
      controller.signal
    );
    controller.abort();
    await expect(transcribing).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.lastCall?.[1].signal?.aborted).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ failureClass: 'aborted' })
    );
  });

  test('uses progressive timeouts and the stable fallback only for the third attempt', async () => {
    const timeoutMock = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() => new AbortController().signal);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ text: 'Fallback riuscito.' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    vi.stubGlobal('fetch', fetchMock);

    const result = await sttClient.transcribeAudio({
      data: 'ZmFrZS1hdWRpbw==',
      format: 'webm',
      language: 'it',
    });

    expect(DEFAULT_STT_FALLBACK_MODEL).toBe('openai/whisper-large-v3-turbo');
    expect(timeoutMock.mock.calls.map(([timeoutMs]) => timeoutMs)).toEqual([
      20_000, 25_000, 30_000,
    ]);
    expect(fetchMock.mock.calls.map(call => JSON.parse(String(call[1]?.body)).model)).toEqual([
      'nvidia/parakeet-tdt-0.6b-v3',
      'nvidia/parakeet-tdt-0.6b-v3',
      'openai/whisper-large-v3-turbo',
    ]);
    expect(result.text).toBe('Fallback riuscito.');
  });
});
