import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import request from 'supertest';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const sttClientMocks = vi.hoisted(() => ({
  transcribeAudio: vi.fn(),
}));

vi.mock('../../../src/services/speech/sttClient.js', () => ({
  DEFAULT_STT_MODEL: 'nvidia/parakeet-tdt-0.6b-v3',
  SUPPORTED_STT_AUDIO_FORMATS: ['aac', 'flac', 'm4a', 'mp3', 'ogg', 'wav', 'webm'],
  sttClient: {
    transcribeAudio: sttClientMocks.transcribeAudio,
  },
}));

const { createApp } = await import('../../../src/index.js');

const VALID_AUDIO_DATA = Buffer.from('fake webm audio').toString('base64');

describe('POST /api/stt', () => {
  beforeEach(() => {
    sttClientMocks.transcribeAudio.mockReset();
    sttClientMocks.transcribeAudio.mockResolvedValue({
      text: 'Questa è una trascrizione.',
      usage: {
        cost: 0.000025,
        seconds: 1,
      },
      generationId: 'stt-gen-123',
    });
  });

  test('requires base64 audio data and a supported format', async () => {
    const missingAudio = await request(createApp()).post('/api/stt').send({});
    const unsupportedFormat = await request(createApp()).post('/api/stt').send({
      data: VALID_AUDIO_DATA,
      format: 'avi',
    });

    expect(missingAudio.status).toBe(400);
    expect(missingAudio.body).toEqual({
      success: false,
      error: 'Audio non valido.',
    });
    expect(unsupportedFormat.status).toBe(400);
    expect(unsupportedFormat.body).toEqual({
      success: false,
      error: 'Formato audio non supportato.',
    });
  });

  test('rejects malformed base64 and invalid language codes', async () => {
    const malformedAudio = await request(createApp()).post('/api/stt').send({
      data: 'not-base64!',
      format: 'webm',
    });
    const invalidLanguage = await request(createApp()).post('/api/stt').send({
      data: VALID_AUDIO_DATA,
      format: 'webm',
      language: 'italiano',
    });

    expect(malformedAudio.status).toBe(400);
    expect(malformedAudio.body.error).toBe('Audio non valido.');
    expect(invalidLanguage.status).toBe(400);
    expect(invalidLanguage.body.error).toBe('Codice lingua non valido.');
  });

  test('returns the Parakeet transcription and tracking header', async () => {
    const response = await request(createApp()).post('/api/stt').send({
      data: VALID_AUDIO_DATA,
      format: 'webm',
      language: 'it',
      model: 'client/model-must-be-ignored',
    });

    expect(response.status).toBe(200);
    expect(response.headers['x-generation-id']).toBe('stt-gen-123');
    expect(response.body).toEqual({
      success: true,
      text: 'Questa è una trascrizione.',
      usage: {
        cost: 0.000025,
        seconds: 1,
      },
    });
    expect(sttClientMocks.transcribeAudio).toHaveBeenCalledWith(
      {
        data: VALID_AUDIO_DATA,
        format: 'webm',
        language: 'it',
      },
      expect.any(AbortSignal)
    );
  });

  test.each([
    'webm',
    'm4a',
  ])('accepts a binary %s recording and forwards its metadata', async format => {
    const bytes = Buffer.from([0, 1, 255, 0, 128]);
    const response = await request(createApp())
      .post(`/api/stt?format=${format}&language=en`)
      .type('application/octet-stream')
      .send(bytes);

    expect(response.status).toBe(200);
    expect(sttClientMocks.transcribeAudio).toHaveBeenCalledWith(
      { data: bytes.toString('base64'), format, language: 'en' },
      expect.any(AbortSignal)
    );
  });

  test('rejects oversized binary or malformed legacy data before transcription', async () => {
    const audioLimit = 12 * 1024 * 1024;
    const app = createApp();
    const raw = await request(app)
      .post('/api/stt?format=webm')
      .type('application/octet-stream')
      .send(Buffer.alloc(audioLimit + 1));
    expect(raw.status).toBe(413);
    const legacy = await request(app)
      .post('/api/stt')
      .send({
        data: '!'.repeat((audioLimit * 4) / 3 + 4),
        format: 'webm',
      });
    expect(legacy.status).toBe(413);
    expect(sttClientMocks.transcribeAudio).not.toHaveBeenCalled();
  });

  test('aborts the provider request when the caller disconnects during transcription', async () => {
    const server = createApp().listen(0, '127.0.0.1');
    const { promise: started, resolve: onStart } = Promise.withResolvers<AbortSignal>();
    sttClientMocks.transcribeAudio.mockImplementationOnce((_input, signal: AbortSignal) => {
      onStart(signal);
      return new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      );
    });
    try {
      await new Promise<void>(resolve => server.once('listening', resolve));
      const address = server.address();
      assert(address && typeof address !== 'string');
      const body = Buffer.from('audio');
      const req = httpRequest({
        host: address.address,
        port: address.port,
        path: '/api/stt?format=webm',
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length },
      });
      req.on('error', () => {});
      req.end(body);
      const signal = await started;
      expect(signal.aborted).toBe(false);
      req.destroy();
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test('returns a safe gateway error when transcription fails', async () => {
    sttClientMocks.transcribeAudio.mockRejectedValueOnce(new Error('provider secret detail'));

    const response = await request(createApp()).post('/api/stt').send({
      data: VALID_AUDIO_DATA,
      format: 'webm',
    });

    expect(response.status).toBe(502);
    expect(response.body).toEqual({
      success: false,
      error: 'Trascrizione non riuscita.',
    });
  });
});
