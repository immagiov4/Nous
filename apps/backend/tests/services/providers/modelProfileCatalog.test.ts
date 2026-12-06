import {
  ModelProfilesSchema,
  ModelProviderSchema,
  TextModelTargetSchema,
} from '@shared/account/modelProfiles';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getManagedCodexAccountClient: vi.fn(),
  isCodexAppServerEnabled: vi.fn(),
  listCodexModels: vi.fn(),
  imageListModels: vi.fn(),
  ttsListModels: vi.fn(),
  ttsGetVoiceProfiles: vi.fn(),
}));

vi.mock('../../../src/services/providers/codexAppServer.js', () => ({
  CODEX_IMAGE_TURN_SETTINGS: { reasoningEffort: 'low', serviceTier: 'fast' },
  getManagedCodexAccountClient: mocks.getManagedCodexAccountClient,
  isCodexAppServerEnabled: mocks.isCodexAppServerEnabled,
  listCodexModels: mocks.listCodexModels,
}));

vi.mock('../../../src/services/visuals/imageClient.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../src/services/visuals/imageClient.js')>()),
  imageClient: { listModels: mocks.imageListModels },
}));

vi.mock('../../../src/services/speech/ttsClient.js', () => ({
  ttsClient: {
    listModels: mocks.ttsListModels,
    getVoiceProfiles: mocks.ttsGetVoiceProfiles,
  },
}));

import {
  getGlobalModelConfig,
  migrateFlatModelConfig,
  resetModelConfigForTesting,
} from '../../../src/config/modelConfig.js';
import {
  loadModelProfileCatalog,
  validateNewModelTargets,
} from '../../../src/services/providers/modelProfileCatalog.js';

describe('modelProfileCatalog', () => {
  beforeEach(() => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
    vi.stubEnv('OPENAI_IMAGE_ENABLED', 'true');
    vi.stubEnv('OPENAI_API_KEY', 'test-image-key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    resetModelConfigForTesting();
  });

  test('loads available catalogs and falls back cleanly when a provider catalog fails', async () => {
    mocks.isCodexAppServerEnabled.mockReturnValue(true);
    mocks.getManagedCodexAccountClient.mockResolvedValue({ id: 'client' });
    mocks.listCodexModels.mockResolvedValue([
      {
        model: 'gpt-6.1-terra',
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: ['low', 'medium', 'high'],
        supportsFast: true,
      },
    ]);
    mocks.imageListModels.mockRejectedValue(new Error('image unavailable'));
    mocks.ttsListModels.mockResolvedValue([{ id: 'google/gemini-3.8-flash-lite-tts' }]);
    mocks.ttsGetVoiceProfiles.mockReturnValue([{ id: 'Zephyr' }, { id: 'Kore' }]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        const href = String(url);
        if (href.includes('embeddings')) {
          return new Response(JSON.stringify({ data: [{ id: 'google/gemini-embedding-2' }] }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            data: [
              { id: 'openai/gpt-6.1-terra', supported_parameters: ['reasoning'] },
              { id: 'perplexity/sonar-pro-search', supported_parameters: [] },
            ],
          }),
          { status: 200 }
        );
      })
    );

    const catalog = await loadModelProfileCatalog();

    expect(catalog.openrouter).toEqual([
      { id: 'openai/gpt-6.1-terra', supportsReasoning: true },
      { id: 'perplexity/sonar-pro-search', supportsReasoning: false },
    ]);
    expect(catalog.codex).toHaveLength(1);
    expect(catalog.image).toEqual([]);
    expect(catalog.openaiImage).toEqual([
      { id: 'gpt-image-2.6-sunburst' },
      { id: 'gpt-image-2.6-flare' },
    ]);
    expect(catalog.embedding).toEqual([
      { id: 'google/gemini-embedding-2', supportsReasoning: false },
    ]);
    expect(catalog.tts).toEqual([{ id: 'google/gemini-3.8-flash-lite-tts' }]);
    expect(catalog.voices).toEqual(['Zephyr', 'Kore']);
  });

  test('accepts OpenAI image targets while rejecting direct OpenAI text targets', async () => {
    const current = migrateFlatModelConfig(getGlobalModelConfig());
    const next = structuredClone(current);
    next.profiles[0].image = { provider: 'openai', model: 'gpt-image-2.6-flare' };
    const parsed = ModelProfilesSchema.parse(next);
    await expect(validateNewModelTargets(current, parsed)).resolves.toBeUndefined();
    expect(ModelProviderSchema.safeParse('openai').success).toBe(false);
    expect(
      TextModelTargetSchema.safeParse({
        provider: 'openai',
        model: 'gpt-6',
        reasoningEffort: 'high',
      }).success
    ).toBe(false);
    next.profiles[0].image.model = 'gpt-6';
    await expect(validateNewModelTargets(current, next)).rejects.toThrow();
  });

  test.each([
    ['false', 'test-image-key'],
    ['true', '   '],
  ])('hides unavailable OpenAI models and rejects a new target (enabled=%s)', async (enabled, key) => {
    vi.stubEnv('OPENAI_IMAGE_ENABLED', enabled);
    vi.stubEnv('OPENAI_API_KEY', key);
    mocks.isCodexAppServerEnabled.mockReturnValue(false);
    mocks.imageListModels.mockResolvedValue([]);
    mocks.ttsListModels.mockResolvedValue([]);
    mocks.ttsGetVoiceProfiles.mockReturnValue([]);
    const fetchCatalog = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ data: [] }));

    expect((await loadModelProfileCatalog()).openaiImage).toEqual([]);
    const current = migrateFlatModelConfig(getGlobalModelConfig());
    const next = structuredClone(current);
    next.profiles[0].image = { provider: 'openai', model: 'gpt-image-2.6-flare' };
    fetchCatalog.mockClear();
    await expect(validateNewModelTargets(current, next)).rejects.toThrow(/non è disponibile/);
    await expect(validateNewModelTargets(next, next)).resolves.toBeUndefined();
    const duplicated = {
      ...next,
      profiles: [...next.profiles, { ...next.profiles[0], id: 'new-profile', name: 'New profile' }],
    };
    await expect(validateNewModelTargets(next, duplicated)).resolves.toBeUndefined();
    const reassigned = structuredClone(duplicated);
    const otherProfile = { ...current.profiles[0], id: 'another-profile', name: 'Another profile' };
    const currentWithOther = { ...next, profiles: [...next.profiles, otherProfile] };
    reassigned.profiles[1] = { ...otherProfile, image: next.profiles[0].image };
    await expect(validateNewModelTargets(currentWithOther, reassigned)).rejects.toThrow(
      /non è disponibile/
    );
    expect(fetchCatalog).not.toHaveBeenCalled();
  });

  test('validates changed text, codex fast, and media targets while skipping unchanged profiles', async () => {
    const current = migrateFlatModelConfig(getGlobalModelConfig());
    const fetchSpy = vi.fn(async (url: string | URL) => {
      const href = String(url);
      return new Response(
        JSON.stringify({
          data: href.includes('embeddings')
            ? [{ id: 'google/gemini-embedding-2' }, { id: 'openai/text-embedding-3-large' }]
            : [
                { id: 'openai/gpt-6.1-terra', supported_parameters: ['reasoning'] },
                { id: 'perplexity/sonar-pro-search', supported_parameters: [] },
              ],
        }),
        { status: 200 }
      );
    });
    vi.stubGlobal('fetch', fetchSpy);
    mocks.isCodexAppServerEnabled.mockReturnValue(true);
    mocks.getManagedCodexAccountClient.mockResolvedValue({ id: 'client' });
    mocks.listCodexModels.mockResolvedValue([
      {
        model: 'gpt-6.1-terra',
        supportedReasoningEfforts: ['low', 'medium', 'high'],
        supportsFast: true,
      },
      {
        model: 'gpt-slow',
        supportedReasoningEfforts: ['medium'],
        supportsFast: false,
      },
    ]);
    mocks.imageListModels.mockResolvedValue([{ id: 'google/gemini-3.1-flash-lite-image' }]);
    mocks.ttsListModels.mockResolvedValue([{ id: 'google/gemini-3.8-flash-lite-tts' }]);
    mocks.ttsGetVoiceProfiles.mockReturnValue([{ id: 'Zephyr' }, { id: 'Kore' }]);

    await validateNewModelTargets(current, structuredClone(current));
    expect(fetchSpy).not.toHaveBeenCalled();

    const validNext = structuredClone(current);
    validNext.profiles[0].lesson.draftLesson = {
      provider: 'codex',
      model: 'gpt-6.1-terra',
      reasoningEffort: 'high',
      serviceTier: 'fast',
    };
    validNext.profiles[0].image = { provider: 'codex', model: 'gpt-6.1-terra' };
    validNext.profiles[0].embedding = {
      provider: 'openrouter',
      model: 'openai/text-embedding-3-large',
    };
    validNext.profiles[0].voice = 'Kore';
    await expect(validateNewModelTargets(current, validNext)).resolves.toBeUndefined();

    const invalidFast = structuredClone(current);
    invalidFast.profiles[0].lesson.draftLesson = {
      provider: 'codex',
      model: 'gpt-slow',
      reasoningEffort: 'medium',
      serviceTier: 'fast',
    };
    await expect(validateNewModelTargets(current, invalidFast)).rejects.toThrow(
      /non è disponibile/
    );

    const invalidReasoning = structuredClone(current);
    invalidReasoning.profiles[0].text.research = {
      provider: 'openrouter',
      model: 'perplexity/sonar-pro-search',
      reasoningEffort: 'high',
    };
    await expect(validateNewModelTargets(current, invalidReasoning)).rejects.toThrow(
      /non è disponibile/
    );

    const incompatibleCodexImage = structuredClone(current);
    incompatibleCodexImage.profiles[0].image = { provider: 'codex', model: 'gpt-slow' };
    await expect(validateNewModelTargets(current, incompatibleCodexImage)).rejects.toThrow(
      /non è disponibile/
    );

    fetchSpy.mockClear();
    mocks.listCodexModels.mockClear();
    const voiceOnly = structuredClone(current);
    voiceOnly.profiles[0].voice = 'Kore';
    await expect(validateNewModelTargets(current, voiceOnly)).resolves.toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.listCodexModels).not.toHaveBeenCalled();
  });
});
