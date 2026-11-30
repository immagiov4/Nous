import { describe, expect, test, vi } from 'vitest';

import { getGlobalModelConfig } from '../../../../src/config/modelConfig.js';
import { createCourseInterviewStarter } from '../../../../src/workflows/course/interview/courseInterviewStart.js';
import { createCourseInterviewWorkflow } from '../../../../src/workflows/course/interview/courseInterviewWorkflow.js';
import { createWorkflowRegistry } from '../../../../src/workflows/shared/definition.js';
import { GlobalModelConfigSchema } from '../../../../src/workflows/shared/modelConfigSchema.js';

describe('course interview start', () => {
  test.each([
    undefined,
    'it',
    'en',
  ] as const)('resolves a missing legacy locale or the explicit locale: %s', async interfaceLocale => {
    const models = getGlobalModelConfig();
    const registry = createWorkflowRegistry();
    registry.register({
      current: createCourseInterviewWorkflow({ maxAttempts: 3, models, timeoutMs: 60000 }, 8),
    });
    const createRun = vi
      .fn()
      .mockResolvedValue({ created: true, run: { id: 'run', status: 'queued' } });
    const starter = createCourseInterviewStarter({
      registry,
      readPreferences: vi.fn().mockResolvedValue({
        interfaceLocale: null,
        contentLanguage: null,
        teachingPreferences: '',
      }),
      resolveModels: vi.fn().mockResolvedValue(models),
      store: { createRun },
    });
    await starter.start({
      hasReliableSourceContext: false,
      mode: 'learn',
      projectId: 'project',
      requestKey: 'request',
      userId: 'user',
      ...(interfaceLocale ? { interfaceLocale } : {}),
    });
    expect(createRun.mock.calls[0][0].input.preferenceDefaults).toEqual({
      language: interfaceLocale === 'en' ? 'English' : 'Italiano',
      teachingPreferences: '',
    });
  });
  test('captures account defaults once in the new run without modifying the account', async () => {
    const models = getGlobalModelConfig();
    const registry = createWorkflowRegistry();
    registry.register({
      current: createCourseInterviewWorkflow({ maxAttempts: 3, models, timeoutMs: 60_000 }, 8),
    });
    const savedPreferences = {
      interfaceLocale: 'it' as const,
      contentLanguage: '日本語',
      teachingPreferences: 'One step at a time.',
    };
    const readPreferences = vi.fn().mockResolvedValue(savedPreferences);
    const createRun = vi
      .fn()
      .mockResolvedValue({ created: true, run: { id: 'run-1', status: 'queued' } });
    const starter = createCourseInterviewStarter({
      registry,
      readPreferences,
      resolveModels: vi.fn().mockResolvedValue(models),
      store: { createRun },
    });
    await starter.start({
      hasReliableSourceContext: false,
      initialMessage: 'Learn trees.',
      interfaceLocale: 'en',
      mode: 'learn',
      projectId: 'project-1',
      requestKey: 'request-1',
      userId: 'user-1',
    });
    expect(readPreferences).toHaveBeenCalledExactlyOnceWith('user-1');
    const defaults = createRun.mock.calls[0]?.[0].input.preferenceDefaults;
    expect(defaults).toEqual({ language: '日本語', teachingPreferences: 'One step at a time.' });
    savedPreferences.contentLanguage = 'English';
    savedPreferences.teachingPreferences = '';
    expect(defaults).toEqual({ language: '日本語', teachingPreferences: 'One step at a time.' });
    await starter.start({
      hasReliableSourceContext: false,
      initialMessage: 'Learn trees.',
      interfaceLocale: 'en',
      mode: 'learn',
      projectId: 'project-1',
      requestKey: 'request-1',
      userId: 'user-1',
    });
    expect(createRun.mock.calls[1][0].idempotencyInput).toEqual(
      createRun.mock.calls[0][0].idempotencyInput
    );
    expect(createRun.mock.calls[1][0].input.preferenceDefaults).not.toEqual(defaults);
  });
  test('persists resolved models and deterministic source context', async () => {
    const models = getGlobalModelConfig();
    const registry = createWorkflowRegistry();
    registry.register({
      current: createCourseInterviewWorkflow({ maxAttempts: 3, models, timeoutMs: 60_000 }, 8),
    });
    const createRun = vi.fn().mockResolvedValue({
      created: true,
      run: { id: 'run-1', status: 'queued' },
    });
    const starter = createCourseInterviewStarter({
      registry,
      resolveModels: vi.fn().mockResolvedValue(models),
      store: { createRun },
    });

    await starter.start({
      hasReliableSourceContext: true,
      initialMessage: 'Voglio un corso pratico.',
      mode: 'learn',
      projectId: 'project-1',
      requestKey: 'request-1',
      sourceContext: 'Contesto della fonte.',
      userId: 'user-1',
    });

    expect(createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ models: GlobalModelConfigSchema.parse(models) }),
        input: {
          hasReliableSourceContext: true,
          initialMessage: 'Voglio un corso pratico.',
          mode: 'learn',
          projectId: 'project-1',
          sourceContext: 'Contesto della fonte.',
          userId: 'user-1',
        },
        projectId: 'project-1',
        requestKey: 'request-1',
        userId: 'user-1',
        workflowId: 'course-interview',
      })
    );
  });
});
