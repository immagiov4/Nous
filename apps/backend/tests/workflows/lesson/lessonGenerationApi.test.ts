import request from 'supertest';
import { describe, expect, test, vi } from 'vitest';

import { createApp } from '../../../src/index.js';
import type { ProjectSnapshot } from '../../../src/projects/persistence/types.js';
import {
  createLessonGenerationApi,
  LessonGenerationTargetNotFoundError,
  unavailableLessonGenerationApi,
} from '../../../src/workflows/lesson/lessonGenerationApi.js';
import type { WorkflowRun } from '../../../src/workflows/shared/types.js';
import type { LessonVisualRetryStarter } from '../../../src/workflows/visuals/lessonVisualRetryStart.js';

const project: ProjectSnapshot = {
  createdAt: '2026-07-29T20:00:00.000Z',
  id: 'project-1',
  lastOpenedAt: '2026-07-29T20:00:00.000Z',
  learningPlan: {
    modules: [
      {
        children: [{ id: 'lesson-1', kind: 'lesson', title: 'Lezione' }],
        id: 'module-1',
        title: 'Modulo',
      },
    ],
  },
  updatedAt: '2026-07-29T20:00:00.000Z',
  version: '4.1',
};

const run = (overrides: Record<string, unknown> = {}) =>
  ({
    cancellationRequested: false,
    cleanupStatus: 'not-required',
    correlationId: '123e4567-e89b-12d3-a456-426614174000',
    createdAt: '2026-07-29T20:00:00.000Z',
    definitionHash: 'hash',
    definitionHashVersion: 1,
    id: 'run-1',
    input: {
      forceRegenerate: false,
      projectId: 'project-1',
      sectionId: 'lesson-1',
      userId: 'user-1',
    },
    requestKey: 'request-1',
    resolvedConfig: {},
    status: 'running',
    stepPolicies: {},
    stepPoliciesVersion: 1,
    updatedAt: '2026-07-29T20:00:00.000Z',
    userId: 'user-1',
    workflowId: 'lesson-generation',
    ...overrides,
  }) as never;

const state = (
  nodes: Array<Record<string, unknown>>,
  status = 'running',
  runOverrides: Record<string, unknown> = {}
) =>
  ({
    events: [],
    nodes: nodes.map((node, index) => ({
      attemptCount: 1,
      availableAt: '2026-07-29T20:00:00.000Z',
      createdAt: `2026-07-29T20:00:0${index}.000Z`,
      definitionId: 'prepare-lesson',
      instanceId: `root/${index}`,
      kind: 'step',
      maxAttempts: 3,
      status: 'completed',
      updatedAt: '2026-07-29T20:00:00.000Z',
      ...node,
    })),
    run: {
      cancellationRequested: false,
      cleanupStatus: 'not-required',
      createdAt: '2026-07-29T20:00:00.000Z',
      definitionHash: 'hash',
      definitionHashVersion: 1,
      id: 'run-1',
      requestKey: 'request-1',
      status,
      updatedAt: '2026-07-29T20:00:00.000Z',
      workflowId: 'lesson-generation',
      ...runOverrides,
    },
    waits: [],
  }) as never;

const revisionedProject = { snapshot: project, revision: 1, incarnationId: 'incarnation-1' };

const deferredReaderWarning = {
  code: 'lesson_visual_generation_incomplete',
  stage: 'visuals',
  sourceId: 'course-visual-bank',
  subjectId: 'pending-slot',
};

const savedReaderLesson = () => {
  const saved = structuredClone(project);
  const lesson = saved.learningPlan?.modules?.[0]?.children?.[0];
  if (!lesson) throw new Error('Expected the lesson fixture.');
  lesson.lastGenerationRunId = 'lesson-run';
  lesson.content = 'Reviewed lesson';
  return { saved, lesson };
};

const dependencies = (overrides: Record<string, unknown> = {}) => ({
  createSectionId: vi.fn(() => 'sublesson-1'),
  projectReader: { loadProjectWithRevision: vi.fn().mockResolvedValue(revisionedProject) },
  runReader: {
    getRun: vi.fn().mockResolvedValue(run()),
    getRunByRequestKey: vi.fn().mockResolvedValue(run()),
    getRunState: vi
      .fn()
      .mockResolvedValue(state([{ definitionId: 'draft-lesson', status: 'running' }])),
  },
  starter: {
    start: vi.fn().mockResolvedValue({ created: true, run: run({ status: 'queued' }) }),
  },
  ...overrides,
});

describe('lesson generation workflow API', () => {
  test('returns service unavailable when opening a lesson without the workflow runtime', async () => {
    const response = await request(
      createApp({ lessonGenerationApi: unavailableLessonGenerationApi })
    )
      .post('/api/lesson-workflows/lessons/open')
      .send({ projectId: project.id, sectionId: 'lesson-1' });
    expect(response.status).toBe(503);
  });

  test('starts the bank for a valid lesson without waiting for it', async () => {
    const startCourseVisualBank = vi.fn(() => new Promise<never>(() => {}));
    const api = createLessonGenerationApi({ ...dependencies(), startCourseVisualBank });
    expect(startCourseVisualBank).not.toHaveBeenCalled();
    await expect(
      api.start({
        forceRegenerate: false,
        projectId: project.id,
        requestKey: 'request-1',
        sectionId: 'lesson-1',
        userId: 'user-1',
      })
    ).resolves.toMatchObject({ created: true });
    expect(startCourseVisualBank).toHaveBeenCalledWith(revisionedProject, 'user-1', undefined);
  });

  test('reopening waits for the bank and lesson save, then resumes only the deferred reader slot', async () => {
    const { saved, lesson } = savedReaderLesson();
    const deps = dependencies();
    deps.projectReader.loadProjectWithRevision.mockResolvedValue({
      ...revisionedProject,
      snapshot: saved,
    });
    deps.runReader.getRun.mockResolvedValue(run({ id: 'lesson-run', status: 'running' }));
    deps.runReader.getRunByRequestKey.mockResolvedValue(null);
    const startCourseVisualBank = vi
      .fn()
      .mockResolvedValueOnce({ id: 'bank-run', status: 'running' })
      .mockResolvedValue({ id: 'bank-run', status: 'completed' });
    const startVisualRetry = vi.fn().mockResolvedValue({ created: true, run: run() });
    const api = createLessonGenerationApi({
      ...deps,
      startCourseVisualBank,
      visualRetryStarter: { start: startVisualRetry },
    });
    const target = { projectId: saved.id, sectionId: 'lesson-1', userId: 'user-1' };

    await expect(api.openLesson?.(target)).resolves.toEqual({ waitForRunId: 'bank-run' });
    await expect(api.openLesson?.(target)).resolves.toEqual({ waitForRunId: 'lesson-run' });
    expect(startVisualRetry).not.toHaveBeenCalled();

    deps.runReader.getRun.mockResolvedValue(run({ id: 'lesson-run', status: 'completed' }));
    lesson.generationWarnings = [
      { code: 'lesson_visual_generation_incomplete', stage: 'visuals', subjectId: 'manual-only' },
      deferredReaderWarning,
    ];
    await expect(api.openLesson?.(target)).resolves.toBeUndefined();
    expect(startVisualRetry).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ...target,
        slotId: 'pending-slot',
        requestKey: JSON.stringify([
          'course-visual-bank',
          'bank-run',
          'lesson-run',
          'lesson-1',
          'pending-slot',
        ]),
      })
    );
  });

  test('resumes a deferred slot saved while opening the lesson waits for the bank', async () => {
    const { saved, lesson } = savedReaderLesson();
    const deps = dependencies();
    deps.projectReader.loadProjectWithRevision.mockResolvedValue({
      ...revisionedProject,
      snapshot: structuredClone(saved),
    });
    deps.runReader.getRun.mockResolvedValue(run({ id: 'lesson-run', status: 'running' }));
    deps.runReader.getRunByRequestKey.mockResolvedValue(null);
    const startVisualRetry = vi.fn().mockResolvedValue({ created: true, run: run() });
    const api = createLessonGenerationApi({
      ...deps,
      async startCourseVisualBank() {
        lesson.generationWarnings = [deferredReaderWarning];
        deps.projectReader.loadProjectWithRevision.mockResolvedValue({
          ...revisionedProject,
          revision: 2,
          snapshot: saved,
        });
        deps.runReader.getRun.mockResolvedValue(run({ id: 'lesson-run', status: 'completed' }));
        return { id: 'bank-run', status: 'completed' };
      },
      visualRetryStarter: { start: startVisualRetry },
    });

    await expect(
      api.openLesson?.({ projectId: saved.id, sectionId: 'lesson-1', userId: 'user-1' })
    ).resolves.toBeUndefined();
    expect(startVisualRetry).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ slotId: 'pending-slot' })
    );
  });

  test('reopening after retryable failures advances the retry without duplicating active work', async () => {
    const { saved, lesson } = savedReaderLesson();
    lesson.generationWarnings = [deferredReaderWarning];
    const deps = dependencies();
    deps.projectReader.loadProjectWithRevision.mockResolvedValue({
      ...revisionedProject,
      snapshot: saved,
    });
    const retries = new Map<string, WorkflowRun>();
    deps.runReader.getRunByRequestKey.mockImplementation(async ({ requestKey, workflowId }) =>
      workflowId === 'retry-lesson-visual' ? (retries.get(requestKey) ?? null) : null
    );
    const startVisualRetry = vi.fn<LessonVisualRetryStarter['start']>(async ({ requestKey }) => {
      const existing = retries.get(requestKey);
      if (existing) return { created: false, run: existing };
      const queued = run({ id: `retry-${retries.size + 1}`, requestKey, status: 'queued' });
      retries.set(requestKey, queued);
      return { created: true, run: queued };
    });
    const api = createLessonGenerationApi({
      ...deps,
      startCourseVisualBank: async () => ({ id: 'bank-run', status: 'completed' }),
      visualRetryStarter: { start: startVisualRetry },
    });
    const target = { projectId: saved.id, sectionId: 'lesson-1', userId: 'user-1' };

    await api.openLesson?.(target);
    expect(retries.size).toBe(1);

    for (const [retryId, status, failure, expectedCount] of [
      ['retry-1', 'failed', { kind: 'operational' }, 2],
      ['retry-2', 'failed', { kind: 'corrective', feedback: 'Revise.' }, 3],
      ['retry-3', 'expired', undefined, 4],
      ['retry-4', 'failed', { kind: 'permanent' }, 4],
    ] as const) {
      const previous = [...retries.values()].find(retry => retry.id === retryId);
      if (!previous) throw new Error(`Expected ${retryId}.`);
      retries.set(
        previous.requestKey,
        run({
          ...previous,
          status,
          error: failure && { code: 'VISUAL_FAILURE', message: 'Visual failed.', ...failure },
        })
      );
      await Promise.all([api.openLesson?.(target), api.openLesson?.(target)]);
      await api.openLesson?.(target);
      expect(retries.size).toBe(expectedCount);
    }
  });

  test.each([
    'failed',
    'expired',
    'cancelled',
  ])('recovers planned slots when the text-first run is %s before attaching visuals', async status => {
    const { saved, lesson } = savedReaderLesson();
    const deps = dependencies();
    deps.projectReader.loadProjectWithRevision.mockResolvedValue({
      ...revisionedProject,
      snapshot: saved,
    });
    deps.runReader.getRun.mockResolvedValue(run({ id: 'lesson-run', status }));
    deps.runReader.getRunByRequestKey.mockResolvedValue(null);
    const start = vi.fn<LessonVisualRetryStarter['start']>().mockResolvedValue({
      created: true,
      run: run(),
    });
    const recoverInterruptedVisuals = vi.fn(async () => {
      lesson.generationWarnings = [deferredReaderWarning];
    });
    const recovery = { recoverInterruptedVisuals };
    const api = createLessonGenerationApi({
      ...deps,
      ...recovery,
      startCourseVisualBank: async () => ({ id: 'bank-run', status: 'completed' }),
      visualRetryStarter: { start },
    });

    await api.openLesson?.({ projectId: project.id, sectionId: 'lesson-1', userId: 'user-1' });

    expect(start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ slotId: 'pending-slot' })
    );
  });

  test.each([
    ['running', 'running'],
    ['failed', 'failed'],
    ['expired', 'failed'],
    ['cancelled', 'failed'],
  ] as const)('returns committed reviewed text when the optional renderer is %s', async (status, expectedStatus) => {
    const saved = structuredClone(project);
    const lesson = saved.learningPlan?.modules?.[0]?.children?.[0];
    if (!lesson) throw new Error('Expected the lesson fixture.');
    lesson.lastGenerationRunId = 'run-1';
    lesson.content = 'Reviewed lesson';
    lesson.contentBlocks = [{ type: 'markdown', markdown: lesson.content }];
    const deps = dependencies();
    const api = createLessonGenerationApi({
      ...deps,
      projectReader: {
        ...deps.projectReader,
        loadProjectWithRevision: vi.fn().mockResolvedValue({
          ...revisionedProject,
          snapshot: saved,
          revision: 5,
        }),
      },
    });
    deps.runReader.getRun.mockResolvedValue(run({ status }));
    deps.runReader.getRunState.mockResolvedValue(
      state(
        [
          { definitionId: 'persist-reviewed-lesson' },
          { definitionId: 'render-visuals', status: status === 'expired' ? 'cancelled' : status },
        ],
        status
      )
    );
    const load = () => api.get({ runId: 'run-1', userId: 'user-1' });
    await expect(load()).resolves.toMatchObject({
      status: expectedStatus,
      result: { content: lesson.content, projectRevision: 5 },
    });

    lesson.lastGenerationRunId = 'different-run';
    expect((await load())?.result).toBeUndefined();
  });

  test('loads a workflow by its original request key', async () => {
    const input = dependencies();
    const api = createLessonGenerationApi(input);

    const snapshot = await api.getByRequestKey({
      requestKey: 'request-1',
      userId: 'user-1',
    });

    expect(input.runReader.getRunByRequestKey).toHaveBeenCalledWith({
      requestKey: 'request-1',
      userId: 'user-1',
      workflowId: 'lesson-generation',
    });
    expect(snapshot).toMatchObject({ id: 'run-1', projectId: 'project-1' });
  });

  test('refetches a workflow that completes while its request key is being resolved', async () => {
    const result = {
      content: 'Lezione pronta',
      contentBlocks: [{ markdown: 'Lezione pronta', type: 'markdown' }],
      generatedVisuals: [],
      imageRefs: [],
      learningAids: [],
      projectId: 'project-1',
      quiz: [],
      sectionId: 'lesson-1',
      warnings: [],
    };
    const input = dependencies({
      runReader: {
        getRun: vi.fn().mockResolvedValue(run({ output: result, status: 'completed' })),
        getRunByRequestKey: vi.fn().mockResolvedValue(run()),
        getRunState: vi.fn().mockResolvedValue(state([], 'completed')),
      },
    });

    await expect(
      createLessonGenerationApi(input).getByRequestKey({
        requestKey: 'request-1',
        userId: 'user-1',
      })
    ).resolves.toMatchObject({ result, status: 'completed' });
    expect(input.runReader.getRun).toHaveBeenCalledWith({
      runId: 'run-1',
      userId: 'user-1',
    });
  });

  test('starts one validated lesson and forwards the authenticated provider selection', async () => {
    const input = dependencies();
    const api = createLessonGenerationApi(input);

    const result = await api.start({
      aiProvider: 'codex',
      aiProviderOverrides: { lesson: 'codex' },
      forceRegenerate: false,
      projectId: 'project-1',
      requestKey: 'request-1',
      sectionId: 'lesson-1',
      userId: 'user-1',
    });

    expect(input.starter.start).toHaveBeenCalledWith({
      aiProvider: 'codex',
      aiProviderOverrides: { lesson: 'codex' },
      forceRegenerate: false,
      kind: 'existing',
      projectId: 'project-1',
      requestKey: 'request-1',
      sectionId: 'lesson-1',
      userId: 'user-1',
    });
    expect(result).toMatchObject({
      busy: false,
      created: true,
      job: {
        correlationId: '123e4567-e89b-12d3-a456-426614174000',
        id: 'run-1',
        projectId: 'project-1',
        sectionId: 'lesson-1',
        status: 'queued',
      },
    });
  });

  test('reports a different active lesson as busy without starting duplicate work', async () => {
    const activeRun = run({
      input: {
        forceRegenerate: false,
        projectId: 'project-1',
        sectionId: 'lesson-2',
        userId: 'user-1',
      },
    });
    const input = dependencies({
      runReader: {
        getRun: vi.fn().mockResolvedValue(activeRun),
        getRunState: vi
          .fn()
          .mockResolvedValue(state([{ definitionId: 'draft-lesson', status: 'running' }])),
      },
      starter: {
        start: vi.fn().mockResolvedValue({
          created: false,
          run: activeRun,
        }),
      },
    });
    const api = createLessonGenerationApi(input);

    const result = await api.start({
      forceRegenerate: false,
      projectId: 'project-1',
      requestKey: 'request-2',
      sectionId: 'lesson-1',
      userId: 'user-1',
    });

    expect(result).toMatchObject({ busy: true, created: false, job: { sectionId: 'lesson-2' } });
  });

  test('allocates a server-owned sublesson id and validates its parent before scheduling', async () => {
    const input = dependencies();
    const api = createLessonGenerationApi(input);

    const result = await api.startSublesson({
      focus: {
        contextAfter: 'Dopo',
        contextBefore: 'Prima',
        instructions: 'Approfondisci',
        selectedText: 'assenza di orologio globale',
      },
      parentSectionId: 'lesson-1',
      projectId: 'project-1',
      requestKey: 'request-sublesson-1',
      userId: 'user-1',
    });

    expect(input.starter.start).toHaveBeenCalledWith({
      focus: {
        contextAfter: 'Dopo',
        contextBefore: 'Prima',
        instructions: 'Approfondisci',
        selectedText: 'assenza di orologio globale',
      },
      forceRegenerate: false,
      idempotencyInput: {
        focus: {
          contextAfter: 'Dopo',
          contextBefore: 'Prima',
          instructions: 'Approfondisci',
          selectedText: 'assenza di orologio globale',
        },
        kind: 'sublesson',
        parentSectionId: 'lesson-1',
        projectId: 'project-1',
        userId: 'user-1',
      },
      kind: 'sublesson',
      parentSectionId: 'lesson-1',
      projectId: 'project-1',
      requestKey: 'request-sublesson-1',
      sectionId: 'sublesson-1',
      userId: 'user-1',
    });
    expect(result).toMatchObject({
      busy: false,
      created: true,
      job: { stage: 'structure' },
    });

    input.projectReader.loadProjectWithRevision.mockResolvedValueOnce({
      ...revisionedProject,
      snapshot: { ...project, learningPlan: { modules: [] } },
    });
    await expect(
      api.startSublesson({
        focus: { instructions: '', selectedText: 'testo' },
        parentSectionId: 'missing',
        projectId: 'project-1',
        requestKey: 'request-sublesson-2',
        userId: 'user-1',
      })
    ).rejects.toBeInstanceOf(LessonGenerationTargetNotFoundError);
  });

  test('keeps sublesson request identity stable across fresh candidate section ids', async () => {
    const originalRun = run({
      input: {
        focus: { instructions: 'Approfondisci', selectedText: 'orologio globale' },
        forceRegenerate: false,
        kind: 'sublesson',
        parentSectionId: 'lesson-1',
        projectId: 'project-1',
        sectionId: 'sublesson-1',
        userId: 'user-1',
      },
      requestKey: 'request-sublesson-1',
      status: 'queued',
    });
    const input = dependencies({
      createSectionId: vi
        .fn()
        .mockReturnValueOnce('sublesson-1')
        .mockReturnValueOnce('sublesson-2'),
      runReader: {
        getRun: vi.fn().mockResolvedValue(originalRun),
        getRunState: vi
          .fn()
          .mockResolvedValue(state([{ definitionId: 'plan-sublesson', status: 'running' }])),
      },
      starter: {
        start: vi
          .fn()
          .mockResolvedValueOnce({ created: true, run: originalRun })
          .mockResolvedValueOnce({ created: false, run: originalRun }),
      },
    });
    const api = createLessonGenerationApi(input);
    const request = {
      focus: { instructions: 'Approfondisci', selectedText: 'orologio globale' },
      parentSectionId: 'lesson-1',
      projectId: 'project-1',
      requestKey: 'request-sublesson-1',
      userId: 'user-1',
    } as const;

    await api.startSublesson(request);
    const replay = await api.startSublesson(request);

    const [firstInput, replayInput] = vi
      .mocked(input.starter.start)
      .mock.calls.map(([startInput]) => startInput);
    expect(firstInput).toMatchObject({ sectionId: 'sublesson-1' });
    expect(replayInput).toMatchObject({ sectionId: 'sublesson-2' });
    expect(firstInput.idempotencyInput).toEqual({
      focus: { instructions: 'Approfondisci', selectedText: 'orologio globale' },
      kind: 'sublesson',
      parentSectionId: 'lesson-1',
      projectId: 'project-1',
      userId: 'user-1',
    });
    expect(replayInput.idempotencyInput).toEqual(firstInput.idempotencyInput);
    expect(replay).toMatchObject({
      busy: false,
      created: false,
      job: { id: 'run-1', sectionId: 'sublesson-1' },
    });
  });

  test('returns the authoritative progress of a deduplicated lesson run', async () => {
    const currentRun = run({ status: 'queued' });
    const input = dependencies({
      runReader: {
        getRun: vi.fn().mockResolvedValue(currentRun),
        getRunState: vi
          .fn()
          .mockResolvedValue(state([{ definitionId: 'draft-lesson', status: 'running' }])),
      },
      starter: {
        start: vi.fn().mockResolvedValue({ created: false, run: run({ status: 'queued' }) }),
      },
    });

    const result = await createLessonGenerationApi(input).start({
      forceRegenerate: false,
      projectId: 'project-1',
      requestKey: 'request-1',
      sectionId: 'lesson-1',
      userId: 'user-1',
    });

    expect(input.runReader.getRun).toHaveBeenCalledWith({ runId: 'run-1', userId: 'user-1' });
    expect(input.runReader.getRunState).toHaveBeenCalledWith({
      runId: 'run-1',
      userId: 'user-1',
    });
    expect(result).toMatchObject({
      busy: false,
      created: false,
      job: { stage: 'drafting', status: 'running' },
    });
  });

  test('maps durable nodes to the established structured progress stages', async () => {
    const stages = [
      [{ definitionId: 'plan-sublesson', status: 'running' }, 'structure'],
      [{ definitionId: 'finalize-sublesson', status: 'running' }, 'sources'],
      [{ definitionId: 'stage-document-sources', status: 'running' }, 'sources'],
      [{ definitionId: 'plan-lesson-research-sources', status: 'running' }, 'sources'],
      [{ definitionId: 'plan-lesson-research-sources', status: 'retrying' }, 'sources'],
      [{ definitionId: 'research-lesson', status: 'running' }, 'structure'],
      [{ definitionId: 'select-lesson-evidence', status: 'running' }, 'structure'],
      [{ definitionId: 'select-lesson-evidence', status: 'retrying' }, 'structure'],
      [{ definitionId: 'draft-lesson', status: 'running' }, 'drafting'],
      [{ definitionId: 'review-lesson', status: 'queued' }, 'quiz'],
      [{ definitionId: 'review-lesson', status: 'running' }, 'verification'],
    ] as const;

    for (const [node, expectedStage] of stages) {
      const input = dependencies({
        runReader: {
          getRun: vi.fn().mockResolvedValue(run()),
          getRunState: vi.fn().mockResolvedValue(state([node])),
        },
      });
      const snapshot = await createLessonGenerationApi(input).get({
        runId: 'run-1',
        userId: 'user-1',
      });
      expect(snapshot?.stage).toBe(expectedStage);
    }
  });

  test('shows the current retry stage instead of the furthest historical stage', async () => {
    const input = dependencies({
      runReader: {
        getRun: vi.fn().mockResolvedValue(run()),
        getRunState: vi.fn().mockResolvedValue(
          state([
            { definitionId: 'review-lesson', status: 'completed' },
            { definitionId: 'draft-lesson', status: 'running' },
          ])
        ),
      },
    });

    const snapshot = await createLessonGenerationApi(input).get({
      runId: 'run-1',
      userId: 'user-1',
    });

    expect(snapshot?.stage).toBe('drafting');
  });

  test.each([
    'retrying',
    'running',
  ] as const)('preserves authoritative timing and retry progress while the current attempt is %s', async nodeStatus => {
    const input = dependencies({
      runReader: {
        getRun: vi.fn().mockResolvedValue(run()),
        getRunState: vi.fn().mockResolvedValue(
          state(
            [
              {
                attemptCount: 2,
                definitionId: 'research-lesson',
                error: {
                  code: 'lesson_research_unavailable',
                  details: { privateTrace: 'do-not-expose' },
                  kind: 'operational',
                  message: 'Private provider failure',
                },
                status: nodeStatus,
                updatedAt: '2026-07-29T20:04:00.000Z',
              },
            ],
            'running',
            {
              createdAt: '2026-07-29T20:00:00.000Z',
              startedAt: '2026-07-29T20:01:00.000Z',
              updatedAt: '2026-07-29T20:04:00.000Z',
            }
          )
        ),
      },
    });

    const snapshot = await createLessonGenerationApi(input).get({
      runId: 'run-1',
      userId: 'user-1',
    });

    expect(snapshot).toMatchObject({
      attempt: 2,
      createdAt: '2026-07-29T20:00:00.000Z',
      failure: { code: 'lesson_research_unavailable', kind: 'operational' },
      retrying: true,
      stage: 'structure',
      startedAt: '2026-07-29T20:01:00.000Z',
      updatedAt: '2026-07-29T20:04:00.000Z',
    });
    expect(JSON.stringify(snapshot)).not.toContain('do-not-expose');
    expect(JSON.stringify(snapshot)).not.toContain('Private provider failure');
  });

  test('returns validated terminal output and exposes only its stable failure code', async () => {
    const result = {
      content: 'Lezione pronta',
      contentBlocks: [{ markdown: 'Lezione pronta', type: 'markdown' }],
      generatedVisuals: [],
      imageRefs: [],
      learningAids: [],
      projectId: 'project-1',
      quiz: [],
      sectionId: 'lesson-1',
      warnings: [],
    };
    const providerFailure = {
      code: 'lesson_provider_failed',
      details: { privateTrace: 'secret' },
      kind: 'operational',
      message: 'Private provider error',
    };
    const completedApi = createLessonGenerationApi(
      dependencies({
        runReader: {
          getRun: vi.fn().mockResolvedValue(run({ output: result, status: 'completed' })),
          getRunState: vi.fn().mockResolvedValue(state([], 'completed')),
        },
      })
    );
    const failedApi = createLessonGenerationApi(
      dependencies({
        runReader: {
          getRun: vi.fn().mockResolvedValue(
            run({
              error: providerFailure,
              status: 'failed',
            })
          ),
          getRunState: vi.fn().mockResolvedValue(state([], 'failed', { error: providerFailure })),
        },
      })
    );

    await expect(completedApi.get({ runId: 'run-1', userId: 'user-1' })).resolves.toMatchObject({
      result,
      status: 'completed',
    });
    const failed = await failedApi.get({ runId: 'run-1', userId: 'user-1' });
    expect(failed).toMatchObject({
      correlationId: '123e4567-e89b-12d3-a456-426614174000',
      errorCode: 'lesson_provider_failed',
      status: 'failed',
    });
    expect(JSON.stringify(failed)).not.toContain('privateTrace');
    expect(JSON.stringify(failed)).not.toContain('Private provider error');
  });

  test('fails before scheduling when the project or lesson target is missing', async () => {
    const input = dependencies({
      projectReader: { loadProjectWithRevision: vi.fn().mockResolvedValue(null) },
    });
    const api = createLessonGenerationApi(input);

    await expect(
      api.start({
        forceRegenerate: false,
        projectId: 'missing',
        requestKey: 'request-1',
        sectionId: 'lesson-1',
        userId: 'user-1',
      })
    ).rejects.toBeInstanceOf(LessonGenerationTargetNotFoundError);
    expect(input.starter.start).not.toHaveBeenCalled();
  });
});
