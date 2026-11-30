import { createServer } from 'node:http';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/services/speech/speechPreparationCache.js', () => ({
  speechPreparationCache: {
    resolve: async (
      _owner: string,
      _key: string,
      _parse: unknown,
      prepare: () => Promise<unknown>
    ) => prepare(),
  },
}));

const narration = vi.hoisted(() => vi.fn());
vi.mock('../../../src/services/providers/structuredGeneration.js', () => ({
  generateStructuredOutput: narration,
}));

const generateSpeech = vi.hoisted(() => vi.fn());
vi.mock('../../../src/services/speech/ttsClient.js', async original => {
  const tts = await original<typeof import('../../../src/services/speech/ttsClient.js')>();
  return {
    ...tts,
    ttsClient: { generateSpeech, listModels: tts.ttsClient.listModels.bind(tts.ttsClient) },
  };
});

const { createApp } = await import('../../../src/index.js');
const modelConfig = await import('../../../src/config/modelConfig.js');
const {
  migrateFlatModelConfig,
  patchGlobalModelConfig,
  resetModelConfigForTesting,
  saveModelProfiles,
} = modelConfig;
const { MAX_TTS_TEXT_CHARS, ttsClient } = await import('../../../src/services/speech/ttsClient.js');
const LITE_MODEL = 'google/gemini-3.8-flash-lite-tts';
const FLASH_MODEL = 'google/gemini-3.8-flash-tts';

describe('POST /api/tts', () => {
  beforeEach(() => {
    resetModelConfigForTesting();
    generateSpeech.mockReset();
    generateSpeech.mockResolvedValue({
      audioBuffer: new Uint8Array([1, 2, 3, 4]).buffer,
      contentType: 'audio/mpeg',
      generationId: 'gen-123',
      model: FLASH_MODEL,
      voice: 'Eve',
    });
  });

  test('validates that text is present', async () => {
    const response = await request(createApp()).post('/api/tts').send({});

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      success: false,
      error: 'Il testo è obbligatorio e deve essere una stringa.',
    });
  });

  test('rejects overly long text payloads', async () => {
    const response = await request(createApp())
      .post('/api/tts')
      .send({ text: 'a'.repeat(MAX_TTS_TEXT_CHARS + 1) });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      success: false,
      error: `Testo troppo lungo. Massimo ${MAX_TTS_TEXT_CHARS} caratteri per richiesta.`,
    });
  });

  test('returns generated OpenRouter audio using the backend model and selected voice', async () => {
    patchGlobalModelConfig({
      ttsModel: 'server/tts-model',
      ttsVoice: 'Ara',
    });

    const response = await request(createApp())
      .post('/api/tts')
      .send({
        text: 'Ciao Nous',
        signal: expect.any(AbortSignal),
        model: 'client/ignored-tts-model',
        voice: 'Eve',
        speed: 1,
      });

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('audio/mpeg');
    expect(response.headers['cache-control']).toBe('public, max-age=3600');
    expect(response.headers['x-generation-id']).toBe('gen-123');
    expect(response.body).toBeInstanceOf(Buffer);
    expect(generateSpeech).toHaveBeenCalledWith({
      text: 'Ciao Nous',
      signal: expect.any(AbortSignal),
      model: 'server/tts-model',
      voice: 'Eve',
      speed: 1,
    });
  });

  test('returns a safe gateway error when OpenRouter TTS is unavailable', async () => {
    generateSpeech.mockRejectedValueOnce(new Error('TTS unavailable'));

    const response = await request(createApp()).post('/api/tts').send({ text: 'offline' });

    expect(response.status).toBe(502);
    expect(response.body).toEqual({
      success: false,
      error: 'Generazione vocale non riuscita.',
    });
  });

  test('advertises only the profile TTS model used by reader synthesis', async () => {
    const flat = patchGlobalModelConfig({ ttsModel: LITE_MODEL });
    const profiles = migrateFlatModelConfig({ ...flat, ttsModel: FLASH_MODEL });
    await saveModelProfiles(profiles, flat.updatedAt);
    const app = createApp();

    const catalog = await request(app).get('/api/tts/models');
    const speech = await request(app)
      .post('/api/tts')
      .send({ text: 'Ciao Nous', model: LITE_MODEL });

    expect(catalog.status).toBe(200);
    expect(catalog.body).toEqual({
      success: true,
      defaultModel: FLASH_MODEL,
      models: [expect.objectContaining({ id: FLASH_MODEL })],
    });
    expect(speech.status).toBe(200);
    expect(generateSpeech).toHaveBeenCalledWith(expect.objectContaining({ model: FLASH_MODEL }));
    expect((await ttsClient.listModels()).map(model => model.id)).toEqual([
      LITE_MODEL,
      FLASH_MODEL,
    ]);
  });

  test('returns a temporary error during a shared profile load and serves the model afterward', async () => {
    const loaded = Promise.withResolvers<Response>();
    const fetchConfig = vi.fn(() => loaded.promise);
    vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key');
    vi.stubGlobal('fetch', fetchConfig);
    const app = createApp();

    try {
      for (const attempt of [1, 2]) {
        const response = await request(app).get('/api/tts/models').timeout({ response: 1_000 });
        expect(response.status, `catalog request ${attempt}`).toBe(503);
      }
      expect(fetchConfig).toHaveBeenCalledOnce();

      loaded.resolve(Response.json([{ tts_model: FLASH_MODEL }]));
      await modelConfig.getResolvedGlobalModelConfig();
      const retry = await request(app).get('/api/tts/models');
      expect(retry.status).toBe(200);
      expect(retry.body.defaultModel).toBe(FLASH_MODEL);
      expect(fetchConfig).toHaveBeenCalledOnce();
    } finally {
      loaded.resolve(Response.json([]));
      await modelConfig.getResolvedGlobalModelConfig();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  test.each([
    'before',
    'during',
  ] as const)('abandons catalog work when the reader disconnects %s profile resolution', async timing => {
    const config = await modelConfig.getResolvedModelConfigForUser({});
    const entered = Promise.withResolvers<void>();
    const resolved = Promise.withResolvers<typeof config>();
    const closed = Promise.withResolvers<void>();
    const resolveProfile = vi
      .spyOn(modelConfig, 'getResolvedModelConfigForUser')
      .mockImplementation(() => {
        entered.resolve();
        return resolved.promise;
      });
    const listModels = vi.spyOn(ttsClient, 'listModels');
    const app = express();
    app.use(async (_req, res, next) => {
      res.once('close', () => closed.resolve());
      if (timing === 'before') {
        entered.resolve();
        await closed.promise;
      }
      next();
    });
    app.use(createApp());
    const server = createServer(app);
    const pending = request(server).get('/api/tts/models');

    try {
      pending.end(() => {});
      await entered.promise;
      pending.abort();
      await closed.promise;
      resolved.resolve(config);

      const retry = await request(server).get('/api/tts/models');
      expect(retry.status).toBe(200);
      expect(listModels).toHaveBeenCalledOnce();
      expect(resolveProfile).toHaveBeenCalledTimes(timing === 'before' ? 1 : 2);
    } finally {
      pending.abort();
      resolved.resolve(config);
      server.close();
      resolveProfile.mockRestore();
      listModels.mockRestore();
    }
  });

  test('prepares inline and display mathematics before standard reader synthesis', async () => {
    narration.mockImplementation(async ({ prompt }: { prompt: string }) => ({
      spokenMath: JSON.parse(prompt).formulas.map((formula: string) => ({
        formula,
        spoken: formula.includes('mathcal')
          ? 'pi di a'
          : formula.includes('sum')
            ? 'somma degli i'
            : 'effe da a in bi',
      })),
    }));
    const response = await request(createApp())
      .post('/api/tts')
      .send({
        text: String.raw`Consideriamo $\mathcal{P}(A)$ e $f: A\to B$.\n\n$$\sum_{i=1}^{n} i$$`.replaceAll(
          '\\n',
          '\n'
        ),
      });
    expect(response.status).toBe(200);
    expect(generateSpeech.mock.calls.at(-1)?.[0].text).toBe(
      'Consideriamo pi di a e effe da a in bi. somma degli i'
    );
  });
});
