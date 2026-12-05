import request from 'supertest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createSupabaseTestToken } from '../../helpers/auth.js';

const imageClientMocks = vi.hoisted(() => ({
  generateImage: vi.fn(),
  listModels: vi.fn(),
}));
const ORIGINAL_ENV = { ...process.env };

vi.mock('../../../src/services/visuals/imageClient.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../src/services/visuals/imageClient.js')>()),
  imageClient: {
    generateImage: imageClientMocks.generateImage,
    listModels: imageClientMocks.listModels,
  },
  DEFAULT_IMAGE_MODEL: 'google/gemini-3.1-flash-lite-image',
  toGeneratedImageDataUrl: (image: { bytes: Uint8Array; mediaType: string }) =>
    `data:${image.mediaType};base64,${Buffer.from(image.bytes).toString('base64')}`,
}));

const { createApp } = await import('../../../src/index.js');
const modelConfig = await import('../../../src/config/modelConfig.js');
const { patchGlobalModelConfig, resetModelConfigForTesting } = modelConfig;

describe('POST /api/images/generate', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    resetModelConfigForTesting();
    patchGlobalModelConfig({ aiProvider: 'openrouter' });
    imageClientMocks.generateImage.mockReset();
    imageClientMocks.listModels.mockReset();
    imageClientMocks.listModels.mockResolvedValue([
      { id: 'google/gemini-3.1-flash-lite-image', name: 'Nano Banana 2 Lite' },
    ]);
    imageClientMocks.generateImage.mockResolvedValue({
      bytes: new TextEncoder().encode('fake-image'),
      generationId: 'image-gen-123',
      mediaType: 'image/png',
      usage: { cost: 0.02 },
    });
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test('lists image-capable models together with the effective backend selection', async () => {
    const response = await request(createApp()).get('/api/images/models');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      success: true,
      available: true,
      defaultModel: 'google/gemini-3.1-flash-lite-image',
      selectedModel: expect.any(String),
      models: [{ id: 'google/gemini-3.1-flash-lite-image', name: 'Nano Banana 2 Lite' }],
    });
  });

  test('keeps direct OpenAI off the standalone route even with an enabled server key', async () => {
    vi.stubEnv('OPENAI_IMAGE_ENABLED', 'true');
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    const resolved = await modelConfig.getResolvedModelConfigForUser({});
    const [profile] = modelConfig.migrateFlatModelConfig(resolved).profiles;
    const image = { provider: 'openai' as const, model: 'gpt-image-2' };
    vi.spyOn(modelConfig, 'getResolvedModelConfigForUser').mockResolvedValue({
      ...resolved,
      modelProfile: { ...profile, image },
    });

    const app = createApp();
    const models = await request(app).get('/api/images/models');
    const generation = await request(app).post('/api/images/generate').send({ prompt: 'Leaf' });

    expect(generation.status).toBe(422);
    expect(generation.body).toMatchObject({
      success: false,
      code: 'OPENAI_IMAGE_REQUIRES_WORKFLOW',
    });
    expect(models.status).toBe(200);
    expect(models.body).toMatchObject({ available: false, selectedModel: image.model });
    expect(imageClientMocks.generateImage).not.toHaveBeenCalled();
    expect(imageClientMocks.listModels).not.toHaveBeenCalled();
  });

  test('reports the resolved OpenRouter image target when the flat field differs', async () => {
    const flat = patchGlobalModelConfig({ imageModel: 'example/flat-image' });
    const profiles = modelConfig.migrateFlatModelConfig(flat);
    const [profile] = profiles.profiles;
    const image = { provider: 'openrouter', model: 'example/profile-image' } as const;
    await modelConfig.saveModelProfiles(
      { ...profiles, profiles: [{ ...profile, image }] },
      flat.updatedAt
    );
    const resolved = await modelConfig.getResolvedModelConfigForUser({});
    // Exercise the route boundary with a retained legacy value alongside the profile.
    vi.spyOn(modelConfig, 'getResolvedModelConfigForUser').mockResolvedValue({
      ...resolved,
      imageModel: flat.imageModel,
    });
    const app = createApp();

    const models = await request(app).get('/api/images/models');
    const generation = await request(app).post('/api/images/generate').send({ prompt: 'Leaf' });

    expect(models.status).toBe(200);
    expect(models.body.selectedModel).toBe(image.model);
    expect(generation.status).toBe(200);
    expect(imageClientMocks.generateImage).toHaveBeenCalledWith({ ...image, prompt: 'Leaf' });
  });

  test('routes Codex image generation through the authenticated app-server capability', async () => {
    process.env.AUTH_MODE = 'supabase';
    process.env.SUPABASE_JWT_SECRET = 'test-secret';
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    patchGlobalModelConfig({ codexArtifactModel: 'gpt-codex-artifact' });
    const token = createSupabaseTestToken({ aiProvider: 'codex' });
    const modelsResponse = await request(createApp())
      .get('/api/images/models')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Nous-AI-Provider', 'openrouter');
    const generationResponse = await request(createApp())
      .post('/api/images/generate')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Nous-AI-Provider', 'openrouter')
      .send({ prompt: 'Schema didattico della fotosintesi' });

    expect(modelsResponse.status).toBe(200);
    expect(modelsResponse.body).toMatchObject({
      success: true,
      available: true,
      defaultModel: 'gpt-codex-artifact',
      selectedModel: 'gpt-codex-artifact',
      models: [{ id: 'gpt-codex-artifact', name: 'gpt-codex-artifact' }],
    });
    expect(generationResponse.status).toBe(200);
    expect(imageClientMocks.generateImage).toHaveBeenCalledWith({
      model: expect.stringMatching(/^gpt-/),
      prompt: 'Schema didattico della fotosintesi',
      provider: 'codex',
    });
    expect(imageClientMocks.listModels).not.toHaveBeenCalled();
  });

  test('requires a non-empty prompt', async () => {
    const missingPrompt = await request(createApp()).post('/api/images/generate').send({});
    const blankPrompt = await request(createApp())
      .post('/api/images/generate')
      .send({ prompt: '   ' });

    expect(missingPrompt.status).toBe(400);
    expect(missingPrompt.body).toEqual({
      success: false,
      error: 'Descrizione immagine non valida.',
    });
    expect(blankPrompt.status).toBe(400);
    expect(imageClientMocks.generateImage).not.toHaveBeenCalled();
  });

  test('generates one server-configured image and ignores client model overrides', async () => {
    const response = await request(createApp()).post('/api/images/generate').send({
      prompt: '  Sezione di una foglia al microscopio  ',
      model: 'client/model-must-be-ignored',
    });

    expect(response.status).toBe(200);
    expect(response.headers['x-generation-id']).toBe('image-gen-123');
    expect(response.body).toEqual({
      success: true,
      dataUrl: 'data:image/png;base64,ZmFrZS1pbWFnZQ==',
      mediaType: 'image/png',
      usage: { cost: 0.02 },
    });
    expect(imageClientMocks.generateImage).toHaveBeenCalledWith({
      model: expect.any(String),
      prompt: 'Sezione di una foglia al microscopio',
      provider: 'openrouter',
    });
  });

  test('returns a safe gateway error when generation fails', async () => {
    imageClientMocks.generateImage.mockRejectedValueOnce(new Error('provider secret detail'));

    const response = await request(createApp()).post('/api/images/generate').send({
      prompt: 'Una ricostruzione storica',
    });

    expect(response.status).toBe(502);
    expect(response.body).toEqual({
      success: false,
      error: 'Generazione immagine non riuscita.',
    });
  });
});
