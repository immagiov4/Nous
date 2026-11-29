import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.hoisted(() => {
  for (const name of ['MODEL_PLAYBACK_PREPARATION', 'CODEX_MODEL_PLAYBACK_PREPARATION']) {
    vi.stubEnv(name, '');
  }
});
afterAll(() => vi.unstubAllEnvs());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

import {
  getGlobalModelConfig,
  getResolvedLessonSceneConfig,
  getResolvedModelConfigForProvider,
  getResolvedModelConfigForUser,
  isAiProvider,
  isTextModelSlot,
  loadModelProfiles,
  loadPersistedGlobalModelConfig,
  migrateFlatModelConfig,
  patchAndPersistGlobalModelConfig,
  patchGlobalModelConfig,
  readModelProviderOverrides,
  resetModelConfigForTesting,
  resolveAiProviderForSlot,
  resolveCodexServiceTierForSlot,
  resolveTextModelConfig,
  saveModelProfiles,
  withTextModelTarget,
} from '../../src/config/modelConfig.js';

test.each([
  { setting: undefined, legacy: undefined, expected: ['image-annotate', 'graph', 'diagram'] },
  { setting: '', legacy: 'true', expected: [] },
] as const)('resolves the enabled scene studios for $setting', async ({
  setting,
  legacy,
  expected,
}) => {
  vi.stubEnv('SUPABASE_URL', undefined);
  vi.stubEnv('LESSON_STUDIOS_ENABLED', setting);
  vi.stubEnv('LESSON_STUDIO_SELECTION_ENABLED', legacy);

  const { enabledStudios } = await getResolvedLessonSceneConfig('openrouter');

  expect(enabledStudios).toEqual(new Set(expected));
});

describe('global AI provider model mapping', () => {
  beforeEach(() => {
    resetModelConfigForTesting();
  });

  test('maps each provider to its own admin model while sharing workload reasoning', () => {
    const baseConfig = patchGlobalModelConfig({
      artifactReasoningEffort: 'low',
      artifactModel: 'openrouter-artifact',
      artifactInteractiveModel: 'openrouter-interactive',
      artifactInteractiveReasoningEffort: 'minimal',
      assessmentReasoningEffort: 'low',
      codexCourseModel: 'codex-course',
      codexArtifactModel: 'codex-artifact',
      codexArtifactInteractiveModel: 'codex-interactive',
      codexAssessmentModel: 'codex-assessment',
      assessmentModel: 'openrouter-assessment',
      courseModel: 'openrouter-course',
      courseReasoningEffort: 'high',
    });

    expect(resolveTextModelConfig({ ...baseConfig, aiProvider: 'openrouter' }, 'artifact')).toEqual(
      {
        model: 'openrouter-artifact',
        reasoningEffort: 'low',
      }
    );
    expect(resolveTextModelConfig({ ...baseConfig, aiProvider: 'codex' }, 'artifact')).toEqual({
      model: 'codex-artifact',
      reasoningEffort: 'low',
    });

    expect(
      resolveTextModelConfig({ ...baseConfig, aiProvider: 'openrouter' }, 'artifactInteractive')
    ).toEqual({ model: 'openrouter-interactive', reasoningEffort: 'minimal' });
    expect(
      resolveTextModelConfig({ ...baseConfig, aiProvider: 'codex' }, 'artifactInteractive')
    ).toEqual({ model: 'codex-interactive', reasoningEffort: 'minimal' });

    expect(
      resolveTextModelConfig({ ...baseConfig, aiProvider: 'openrouter' }, 'assessment')
    ).toEqual({ model: 'openrouter-assessment', reasoningEffort: 'low' });
    expect(resolveTextModelConfig({ ...baseConfig, aiProvider: 'codex' }, 'assessment')).toEqual({
      model: 'codex-assessment',
      reasoningEffort: 'low',
    });

    expect(resolveTextModelConfig({ ...baseConfig, aiProvider: 'openrouter' }, 'course')).toEqual({
      model: 'openrouter-course',
      reasoningEffort: 'high',
    });
    expect(resolveTextModelConfig({ ...baseConfig, aiProvider: 'codex' }, 'course')).toEqual({
      model: 'codex-course',
      reasoningEffort: 'high',
    });
  });

  test('applies a request provider without mutating the admin default', async () => {
    patchGlobalModelConfig({ aiProvider: 'openrouter' });

    const requestConfig = await getResolvedModelConfigForProvider('codex');

    expect(requestConfig.aiProvider).toBe('codex');
    expect(getGlobalModelConfig().aiProvider).toBe('openrouter');
  });

  test('migrates the old default and preserves an explicit lesson override', () => {
    const defaults = migrateFlatModelConfig(getGlobalModelConfig());
    expect(defaults.profiles[0]?.lesson).toEqual({
      draftLesson: {
        provider: 'openrouter',
        model: 'openai/gpt-6.1-terra',
        reasoningEffort: 'medium',
      },
      reviewLesson: {
        provider: 'openrouter',
        model: 'openai/gpt-5.6-luna',
        reasoningEffort: 'high',
      },
      learningAids: {
        provider: 'openrouter',
        model: 'openai/gpt-5.6-luna',
        reasoningEffort: 'high',
      },
    });
    const migrated = migrateFlatModelConfig(
      patchGlobalModelConfig({ lessonModel: 'example/lesson', lessonReasoningEffort: 'low' })
    );
    expect(migrated.profiles[0]?.lesson.draftLesson).toEqual({
      provider: 'openrouter',
      model: 'example/lesson',
      reasoningEffort: 'low',
    });
    expect(migrated.profiles[0]?.lesson.reviewLesson).toEqual(
      migrated.profiles[0]?.lesson.draftLesson
    );
  });

  test('preserves Codex legacy routes when a named OpenRouter profile becomes the default', async () => {
    vi.stubEnv('SUPABASE_URL', undefined);
    const { updatedAt, ...settings } = await loadModelProfiles();
    const legacy = await getResolvedModelConfigForUser({ aiProvider: 'codex' });
    await saveModelProfiles(settings, updatedAt);
    const defaultUser = await getResolvedModelConfigForUser({});
    const codexUser = await getResolvedModelConfigForUser({ aiProvider: 'codex' });
    const overrideUser = await getResolvedModelConfigForUser({
      aiProviderOverrides: { lesson: 'codex' },
    });
    expect(resolveAiProviderForSlot(defaultUser, 'lesson')).toBe('openrouter');
    expect(resolveAiProviderForSlot(codexUser, 'lesson')).toBe('codex');
    expect(resolveAiProviderForSlot(overrideUser, 'lesson')).toBe('codex');
    expect(resolveTextModelConfig(codexUser, 'lesson')).toEqual(
      resolveTextModelConfig(legacy, 'lesson')
    );
    expect(defaultUser.modelProfile?.lesson.draftLesson.model).toBe('openai/gpt-6.1-terra');
  });

  test('rejects the removed provider and keeps the current provider on invalid requests', async () => {
    patchGlobalModelConfig({ aiProvider: 'codex' });
    expect(isAiProvider('codex')).toBe(true);
    expect(isAiProvider('openrouter')).toBe(true);
    expect(isAiProvider('openai')).toBe(false);
    expect((await getResolvedModelConfigForProvider('openai')).aiProvider).toBe('codex');
    expect(readModelProviderOverrides({ lesson: 'openai', course: 'openrouter' })).toEqual({
      course: 'openrouter',
    });
  });

  test('keeps the active provider when a persisted row selects the removed provider', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key');
    patchGlobalModelConfig({ aiProvider: 'codex' });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify([
            {
              ai_provider: 'openai',
              ai_provider_overrides: { lesson: 'openai', course: 'openrouter' },
            },
          ]),
          { status: 200 }
        )
      )
    );
    const config = await loadPersistedGlobalModelConfig();
    expect(config.aiProvider).toBe('codex');
    expect(config.aiProviderOverrides).toEqual({ course: 'openrouter' });
  });

  test('uses the existing environment default for the removed provider', async () => {
    vi.stubEnv('AI_PROVIDER', 'openai');
    vi.resetModules();
    const freshConfig = await import('../../src/config/modelConfig.js');
    expect(freshConfig.getGlobalModelConfig().aiProvider).toBe('openrouter');
    vi.resetModules();
  });

  test('uses the configured research reasoning effort', () => {
    const config = patchGlobalModelConfig({ researchReasoningEffort: 'high' });

    expect(resolveTextModelConfig(config, 'research').reasoningEffort).toBe('high');
  });

  test('keeps resumable workflows without a research effort compatible', () => {
    const { researchReasoningEffort: _researchReasoningEffort, ...previousConfig } =
      getGlobalModelConfig();

    expect(
      resolveTextModelConfig(previousConfig as ReturnType<typeof getGlobalModelConfig>, 'research')
    ).toMatchObject({ reasoningEffort: 'none' });
  });

  test('resolves the Codex service tier from the configured model slots', () => {
    const config = patchGlobalModelConfig({ codexFastModelSlots: ['course', 'lesson'] });

    expect(resolveCodexServiceTierForSlot(config, 'lesson')).toBe('fast');
    expect(resolveCodexServiceTierForSlot(config, 'course')).toBe('fast');
    expect(resolveCodexServiceTierForSlot(config, 'research')).toBeUndefined();
  });

  test.each([
    'openrouter',
    'codex',
  ] as const)('defaults playback preparation independently of lessons for %s', aiProvider => {
    const config = patchGlobalModelConfig({ aiProvider, lessonModel: 'custom-lesson' });

    expect(isTextModelSlot('playbackPreparation')).toBe(true);
    expect(resolveTextModelConfig(config, 'playbackPreparation')).toEqual({
      model: aiProvider === 'openrouter' ? 'anthropic/claude-haiku-5.5' : 'gpt-6-luna',
      reasoningEffort: 'low',
    });
  });

  test.each([
    'openrouter',
    'codex',
  ] as const)('resolves the configured playback preparation model for %s', aiProvider => {
    const config = patchGlobalModelConfig({
      aiProvider,
      playbackPreparationModel: 'openrouter-playback',
      codexPlaybackPreparationModel: 'codex-playback',
      playbackPreparationReasoningEffort: 'medium',
    });

    expect(resolveTextModelConfig(config, 'playbackPreparation')).toEqual({
      model: `${aiProvider}-playback`,
      reasoningEffort: 'medium',
    });
  });

  test('keeps playback preparation fast and outside durable slot settings', async () => {
    const config = patchGlobalModelConfig({
      aiProvider: 'codex',
      aiProviderOverrides: { playbackPreparation: 'openrouter', lesson: 'openrouter' },
      codexFastModelSlots: ['playbackPreparation', 'lesson'],
    });

    expect(config.aiProviderOverrides).toEqual({ lesson: 'openrouter' });
    expect(config.codexFastModelSlots).toEqual(['lesson']);
    expect(resolveAiProviderForSlot(config, 'playbackPreparation')).toBe('codex');
    expect(resolveCodexServiceTierForSlot(config, 'playbackPreparation')).toBe('fast');
    expect(
      resolveCodexServiceTierForSlot({ ...config, codexFastModelSlots: [] }, 'playbackPreparation')
    ).toBe('fast');
    const userConfig = await getResolvedModelConfigForProvider('openrouter', {
      playbackPreparation: 'openrouter',
    });
    expect(resolveAiProviderForSlot(userConfig, 'playbackPreparation')).toBe('openrouter');
  });

  test('resolves global and user provider overrides by model slot', async () => {
    patchGlobalModelConfig({
      aiProvider: 'openrouter',
      aiProviderOverrides: { course: 'openrouter', lesson: 'codex', research: 'openrouter' },
    });

    const globalConfig = await getResolvedModelConfigForProvider(undefined);
    expect(resolveAiProviderForSlot(globalConfig, 'lesson')).toBe('codex');
    expect(resolveAiProviderForSlot(globalConfig, 'course')).toBe('openrouter');
    expect(resolveAiProviderForSlot(globalConfig, 'assessment')).toBe('openrouter');

    const userConfig = await getResolvedModelConfigForProvider('codex', {
      context: 'openrouter',
    });
    expect(resolveAiProviderForSlot(userConfig, 'lesson')).toBe('codex');
    expect(resolveAiProviderForSlot(userConfig, 'context')).toBe('openrouter');
    expect(resolveAiProviderForSlot(userConfig, 'research')).toBe('codex');
  });

  test('withTextModelTarget overrides profiled lesson targets instead of keeping modelProfile.text.lesson', () => {
    const base = getGlobalModelConfig();
    const migrated = migrateFlatModelConfig(base);
    const profile = migrated.profiles[0];
    expect(profile).toBeDefined();
    if (!profile) return;
    const profiledConfig = { ...base, modelProfile: profile };

    const draftConfig = withTextModelTarget(profiledConfig, 'lesson', {
      provider: 'openrouter',
      model: 'openai/gpt-6.1-terra',
      reasoningEffort: 'medium',
    });
    expect(resolveAiProviderForSlot(draftConfig, 'lesson')).toBe('openrouter');
    expect(resolveTextModelConfig(draftConfig, 'lesson')).toEqual({
      model: 'openai/gpt-6.1-terra',
      reasoningEffort: 'medium',
    });
    expect(resolveCodexServiceTierForSlot(draftConfig, 'lesson')).toBeUndefined();

    const reviewConfig = withTextModelTarget(profiledConfig, 'lesson', {
      provider: 'codex',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      serviceTier: 'fast',
    });
    expect(resolveAiProviderForSlot(reviewConfig, 'lesson')).toBe('codex');
    expect(resolveTextModelConfig(reviewConfig, 'lesson')).toEqual({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
    });
    expect(resolveCodexServiceTierForSlot(reviewConfig, 'lesson')).toBe('fast');
  });

  test('sanitizes bare legacy flat models, falls back on deleted profiles, preserves legacy artifact scene routing, and syncs flat patches', async () => {
    const bare = patchGlobalModelConfig({ lessonModel: 'custom-lesson' });
    const migrated = migrateFlatModelConfig(bare);
    expect(migrated.profiles[0]?.text.lesson.model).toBe('openai/gpt-5.6-luna');

    const fallback = await getResolvedModelConfigForUser({
      modelProfileId: '11111111-1111-4111-8111-111111111111',
    });
    expect(fallback.modelProfile?.id).toBe('default');

    const legacyArtifact = await getResolvedModelConfigForUser({
      aiProvider: 'openrouter',
      aiProviderOverrides: { artifact: 'codex' },
    });
    expect(resolveAiProviderForSlot(legacyArtifact, 'scene')).toBe('codex');
    expect(resolveAiProviderForSlot(legacyArtifact, 'sceneIcon')).toBe('codex');
    expect(legacyArtifact.aiProviderOverrides).not.toHaveProperty('scene');
    expect(legacyArtifact.aiProviderOverrides).not.toHaveProperty('sceneIcon');

    const legacyCodexOpenRouterArtifact = await getResolvedModelConfigForUser({
      aiProvider: 'codex',
      aiProviderOverrides: { artifact: 'openrouter' },
    });
    expect(resolveAiProviderForSlot(legacyCodexOpenRouterArtifact, 'scene')).toBe('codex');
    expect(resolveAiProviderForSlot(legacyCodexOpenRouterArtifact, 'sceneIcon')).toBe('codex');

    const customized = structuredClone(migrated);
    if (customized.profiles[0]) {
      customized.profiles[0].lesson.draftLesson = {
        provider: 'openrouter',
        model: 'openai/gpt-6.1-terra',
        reasoningEffort: 'low',
      };
    }
    await saveModelProfiles(customized, bare.updatedAt);
    await patchAndPersistGlobalModelConfig({ contextModel: 'openai/gpt-6.1-terra' });
    const afterFlatPatch = await getResolvedModelConfigForUser({});
    expect(resolveTextModelConfig(afterFlatPatch, 'context').model).toBe('openai/gpt-6.1-terra');
    expect(afterFlatPatch.modelProfile?.lesson.draftLesson).toEqual({
      provider: 'openrouter',
      model: 'openai/gpt-6.1-terra',
      reasoningEffort: 'low',
    });
  });

  test.each([
    {
      flatProvider: 'openrouter',
      profileProvider: 'codex',
      inactivePatch: {
        codexArtifactModel: 'gpt-inactive',
        codexContextModel: 'gpt-inactive',
        codexLessonModel: 'gpt-inactive',
      },
    },
    {
      flatProvider: 'codex',
      profileProvider: 'openrouter',
      inactivePatch: {
        artifactModel: 'example/inactive',
        contextModel: 'example/inactive',
        imageModel: 'example/inactive',
        lessonModel: 'example/inactive',
      },
    },
  ] as const)('retains named targets when patching inactive model fields on flat $flatProvider slots', async ({
    flatProvider,
    profileProvider,
    inactivePatch,
  }) => {
    const flat = patchGlobalModelConfig({ aiProvider: flatProvider });
    const customized = migrateFlatModelConfig({ ...flat, aiProvider: profileProvider });
    await saveModelProfiles(customized, flat.updatedAt);

    const updated = await patchAndPersistGlobalModelConfig(inactivePatch);
    expect(updated).toMatchObject(inactivePatch);
    expect((await loadModelProfiles()).profiles).toEqual(customized.profiles);
  });

  test('uses the newly active provider when a patch switches providers and changes models', async () => {
    const flat = patchGlobalModelConfig({ aiProvider: 'openrouter' });
    await saveModelProfiles(migrateFlatModelConfig(flat), flat.updatedAt);

    await patchAndPersistGlobalModelConfig({
      aiProvider: 'codex',
      codexContextModel: 'gpt-new-context',
      codexArtifactModel: 'gpt-new-image',
      contextModel: 'example/inactive-context',
      imageModel: 'example/inactive-image',
    });

    const resolved = await getResolvedModelConfigForUser({});
    expect(resolved.modelProfile?.text.context).toMatchObject({
      provider: 'codex',
      model: 'gpt-new-context',
    });
    expect(resolved.modelProfile?.image).toEqual({ provider: 'codex', model: 'gpt-new-image' });
  });
});
