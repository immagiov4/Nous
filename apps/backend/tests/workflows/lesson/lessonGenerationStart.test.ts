import { describe, expect, test, vi } from 'vitest';

import { getGlobalModelConfig, migrateFlatModelConfig } from '../../../src/config/modelConfig.js';
import { resolveLessonVisualModelConfig } from '../../../src/services/visuals/lessonVisualModelConfig.js';
import {
  createLessonGenerationStarter,
  lessonGenerationDedupeKey,
  mapPreviousSublessonIdempotencyInput,
} from '../../../src/workflows/lesson/lessonGenerationStart.js';
import {
  createLessonGenerationWorkflow,
  ProfiledLessonGenerationWorkflowConfigSchema,
} from '../../../src/workflows/lesson/lessonGenerationWorkflow.js';
import { createProductionRegistry } from '../../../src/workflows/runtime/workflowRuntimeComposition.js';
import { createWorkflowRegistry } from '../../../src/workflows/shared/definition.js';
import { GlobalModelConfigSchema } from '../../../src/workflows/shared/modelConfigSchema.js';

const models = getGlobalModelConfig();
const productionRegistry = createProductionRegistry();
const config = {
  maxAttempts: 3,
  models,
  timeoutMs: 600_000,
  visual: resolveLessonVisualModelConfig(models),
};

describe('lesson generation workflow start', () => {
  test('stores the selected OpenAI image target with the new lesson run', async () => {
    const [profile] = migrateFlatModelConfig(models).profiles;
    const image = { provider: 'openai', model: 'gpt-image-2.6-flare' } as const;
    const createRun = vi.fn().mockResolvedValue({ created: true, run: { id: 'image-run' } });
    const starter = createLessonGenerationStarter({
      registry: productionRegistry,
      resolveModels: async () => ({ ...models, modelProfile: { ...profile, image } }),
      store: { createRun },
    });
    await starter.start({
      kind: 'existing',
      projectId: 'project-1',
      sectionId: 'lesson-1',
      userId: 'user-1',
      requestKey: 'request-1',
      forceRegenerate: false,
    });
    expect(createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ visual: expect.objectContaining({ image }) }),
      })
    );
  });
  test('freezes resolved models and shares one active-work identity per project', async () => {
    const registry = createWorkflowRegistry();
    registry.register({ current: createLessonGenerationWorkflow(config) });
    const createRun = vi.fn().mockResolvedValue({
      created: true,
      run: { id: 'run-1', status: 'queued' },
    });
    const accountModels = {
      ...models,
      aiProvider: 'openrouter' as const,
      lessonModel: 'account-lesson-model',
    };
    const resolveModels = vi.fn(
      async (_provider?: unknown, _overrides?: unknown, userId?: string) =>
        userId === 'user-1' ? accountModels : models
    );
    const starter = createLessonGenerationStarter({
      registry,
      resolveModels,
      store: { createRun },
    });
    const idempotencyInput = {
      focus: { instructions: 'Approfondisci', selectedText: 'orologio globale' },
      kind: 'sublesson',
      parentSectionId: 'lesson-1',
      projectId: 'project-1',
      userId: 'user-1',
    };

    await starter.start({
      aiProvider: 'codex',
      focus: { instructions: 'Approfondisci', selectedText: 'orologio globale' },
      forceRegenerate: false,
      idempotencyInput,
      kind: 'sublesson',
      parentSectionId: 'lesson-1',
      projectId: 'project-1',
      requestKey: 'request-1',
      sectionId: 'sublesson-1',
      userId: 'user-1',
    });

    expect(resolveModels).toHaveBeenCalledWith('codex', undefined, 'user-1');
    expect(createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          models: GlobalModelConfigSchema.parse(accountModels),
          visual: resolveLessonVisualModelConfig(accountModels),
        }),
        dedupeKey: lessonGenerationDedupeKey('project-1'),
        idempotencyInput,
        input: {
          focus: { instructions: 'Approfondisci', selectedText: 'orologio globale' },
          forceRegenerate: false,
          kind: 'sublesson',
          parentSectionId: 'lesson-1',
          projectId: 'project-1',
          sectionId: 'sublesson-1',
          userId: 'user-1',
        },
        mapPreviousIdempotencyInput: mapPreviousSublessonIdempotencyInput,
        projectId: 'project-1',
        requestKey: 'request-1',
        userId: 'user-1',
        workflowId: 'lesson-generation',
      })
    );
  });

  test('maps only the previous persisted sublesson shape to stable request semantics', () => {
    expect(
      mapPreviousSublessonIdempotencyInput({
        focus: { instructions: 'Approfondisci', selectedText: 'orologio globale' },
        forceRegenerate: false,
        kind: 'sublesson',
        parentSectionId: 'lesson-1',
        projectId: 'project-1',
        sectionId: 'old-server-id',
        userId: 'user-1',
      })
    ).toEqual({
      focus: { instructions: 'Approfondisci', selectedText: 'orologio globale' },
      kind: 'sublesson',
      parentSectionId: 'lesson-1',
      projectId: 'project-1',
      userId: 'user-1',
    });
    expect(
      mapPreviousSublessonIdempotencyInput({
        forceRegenerate: false,
        kind: 'existing',
        projectId: 'project-1',
        sectionId: 'lesson-1',
        userId: 'user-1',
      })
    ).toBeUndefined();
    expect(mapPreviousSublessonIdempotencyInput({ kind: 'sublesson' })).toBeUndefined();
    expect(
      mapPreviousSublessonIdempotencyInput({
        extra: 'unexpected',
        focus: { instructions: 'Approfondisci', selectedText: 'orologio globale' },
        forceRegenerate: false,
        kind: 'sublesson',
        parentSectionId: 'lesson-1',
        projectId: 'project-1',
        sectionId: 'old-server-id',
        userId: 'user-1',
      })
    ).toBeUndefined();
    expect(
      mapPreviousSublessonIdempotencyInput({
        focus: {
          extra: 'unexpected',
          instructions: 'Approfondisci',
          selectedText: 'orologio globale',
        },
        forceRegenerate: false,
        kind: 'sublesson',
        parentSectionId: 'lesson-1',
        projectId: 'project-1',
        sectionId: 'old-server-id',
        userId: 'user-1',
      })
    ).toBeUndefined();
  });

  test('stores each lesson target in the run and its retry policy', async () => {
    const registry = createWorkflowRegistry();
    registry.register({
      current: createLessonGenerationWorkflow(config, ProfiledLessonGenerationWorkflowConfigSchema),
    });
    const createRun = vi
      .fn()
      .mockResolvedValue({ created: true, run: { id: 'profiled-run', status: 'queued' } });
    const [modelProfile] = migrateFlatModelConfig(models).profiles;
    if (!modelProfile) throw new Error('The profile fixture is required.');
    const resolveModels = vi.fn(async () => ({ ...models, modelProfile }));
    const starter = createLessonGenerationStarter({
      registry,
      resolveModels,
      store: { createRun },
    });
    await starter.start({
      kind: 'existing',
      projectId: 'project-1',
      sectionId: 'lesson-1',
      userId: 'user-1',
      requestKey: 'request-1',
      forceRegenerate: false,
      modelProfileId: modelProfile.id,
    });
    expect(resolveModels).toHaveBeenCalledWith(undefined, undefined, 'user-1', modelProfile.id);
    const saved = createRun.mock.calls[0][0];
    const reloaded = JSON.parse(JSON.stringify(saved));
    expect(reloaded.config.lessonModels).toEqual(modelProfile.lesson);
    expect(reloaded.materialization.stepPolicies['draft-lesson'].config.lessonModels).toEqual(
      modelProfile.lesson
    );
    expect(reloaded.materialization.stepPolicies['review-lesson'].config.lessonModels).toEqual(
      modelProfile.lesson
    );
  });
});
