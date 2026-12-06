import { describe, expect, test, vi } from 'vitest';

import type { ProjectAssetReader } from '../../../src/projects/assets/projectAssetReader.js';
import { PostgresProjectSourceDeletionQueue } from '../../../src/projects/sources/projectSourceDeletionQueue.js';
import { ARTIFACT_DRAFT_WORKFLOW_ID } from '../../../src/workflows/artifacts/artifactDraftWorkflow.js';
import type { CourseGenerationApi } from '../../../src/workflows/course/generation/courseGenerationApi.js';
import { COURSE_GENERATION_WORKFLOW_ID } from '../../../src/workflows/course/generation/courseGenerationWorkflow.js';
import type { CourseInterviewApi } from '../../../src/workflows/course/interview/courseInterviewApi.js';
import { COURSE_INTERVIEW_WORKFLOW_ID } from '../../../src/workflows/course/interview/courseInterviewWorkflow.js';
import { WorkflowSignalError } from '../../../src/workflows/diagnostics/workflowErrors.js';
import { subscribeToWorkflowTransientEvents } from '../../../src/workflows/diagnostics/workflowObservability.js';
import { LESSON_GENERATION_WORKFLOW_ID } from '../../../src/workflows/lesson/lessonGenerationStart.js';
import type { WorkflowOutboxClaim } from '../../../src/workflows/persistence/postgresWorkflowOutboxStore.js';
import { PostgresWorkflowStore } from '../../../src/workflows/persistence/postgresWorkflowStore.js';
import type { WorkflowRunState } from '../../../src/workflows/persistence/workflowReadModel.js';
import { COURSE_PROJECT_REVISION_EVENT } from '../../../src/workflows/runtime/projectRevisionNotifications.js';
import {
  createProductionRegistry,
  createRuntimeProjectRevisionNotificationDelivery,
  createWorkflowRuntimeComposition,
  WORKFLOW_SET_VERSION,
  type WorkflowRuntimeCompositionStore,
} from '../../../src/workflows/runtime/workflowRuntimeComposition.js';
import * as workflowRuntimeWorker from '../../../src/workflows/runtime/workflowRuntimeWorker.js';
import { createWorkflowRegistry } from '../../../src/workflows/shared/definition.js';
import { hashPreProviderPostprocessingWorkflowManifest } from '../../../src/workflows/shared/validation.js';
import { PostgresWorkflowDefinitionReconciliationStore } from '../../../src/workflows/shared/workflowDefinitionReconciler.js';
import type { LessonVisualRetryStarter } from '../../../src/workflows/visuals/lessonVisualRetryStart.js';

import frozenContracts from '../fixtures/productionWorkflowContracts.json';
import phaseContracts from '../fixtures/productionWorkflowPhaseContracts.json';

const RUN_ID = '9de19290-0dab-470d-a554-9a214073283e';
const PRE_PDF_SOURCE_HASH_LESSON_DEFINITION =
  'ec69547055bd7c687c7d6cec929bb6e6395ed5ec5957674a7c52dcd1a718c378';
const PRE_WHITESPACE_RESEARCH_LESSON_DEFINITION =
  'c9d21983b2c81796f5b235129cc854faab285ce6b1e076320875d116b91a1954';
const PRE_QUIZ_EXPLANATION_LESSON_DEFINITION =
  '6292d426839791f56c4850799d265ad727aaf374c3989f84269ed2e53ef539dc';
const productionRegistry = createProductionRegistry();

const createStore = (): WorkflowRuntimeCompositionStore => ({
  cancellation: {
    request: vi.fn().mockResolvedValue({ runStatus: 'running', status: 'requested' }),
  },
  close: vi.fn().mockResolvedValue(undefined),
  getRunState: vi.fn().mockResolvedValue(null),
  outbox: {
    listDeadLetters: vi.fn().mockResolvedValue([]),
    retryDeadLetter: vi.fn().mockResolvedValue('retried'),
  },
  signals: {
    receive: vi.fn().mockImplementation(input => {
      const definition = input.resolveDefinition({
        definitionHash: 'removed-hash',
        definitionHashVersion: 1,
        workflowId: 'not-yet-registered',
      });
      if (!definition) {
        return Promise.reject(
          new WorkflowSignalError(
            'workflow_wait_obsolete',
            'The workflow definition is unavailable.'
          )
        );
      }
      return Promise.resolve({ runId: RUN_ID, status: 'replayed' as const });
    }),
  },
});

describe('workflow runtime production composition', () => {
  test('wires persisted deadlines and source cleanup to the production worker and reports retry age', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://unused@127.0.0.1:1/nous-test');
    const buildWorker = vi.spyOn(workflowRuntimeWorker, 'createWorkflowRuntimeWorker');
    const cleanup = vi
      .spyOn(PostgresProjectSourceDeletionQueue.prototype, 'cleanupNext')
      .mockResolvedValue(true);
    const deadline = vi
      .spyOn(PostgresWorkflowStore.prototype, 'readNextWake')
      .mockResolvedValue(135);
    const retryReadFailure = new Error('retry age unavailable');
    const retryAge = vi
      .spyOn(PostgresWorkflowStore.prototype, 'readOldestSourceDeletionRetryAge')
      .mockResolvedValueOnce(1342)
      .mockRejectedValueOnce(retryReadFailure);
    const takeCount = vi
      .spyOn(PostgresWorkflowStore.prototype, 'takeWorkerQueryCount')
      .mockReturnValue(3);
    const countDrain = vi.spyOn(PostgresWorkflowStore.prototype, 'runWithWorkerQueryCount');
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let runtime: ReturnType<typeof createWorkflowRuntimeComposition> | undefined;
    try {
      runtime = createWorkflowRuntimeComposition({
        registry: productionRegistry,
        projectAssetStorage: { delete: vi.fn(), download: vi.fn(), upload: vi.fn() },
      });
      const callbacks = buildWorker.mock.calls[0]?.[0];
      if (!callbacks) throw new Error('The production runtime did not create its worker.');
      const claim = { leaseMs: 60_000, workerId: 'worker-1' };
      await expect(callbacks.cleanupSource?.(claim)).resolves.toBe(true);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(claim);

      const since = new Date('2026-07-29T10:00:00.000Z');
      await expect(callbacks.readNextWake?.('asset-cleanup', since)).resolves.toBe(135);
      expect(deadline).toHaveBeenCalledExactlyOnceWith('asset-cleanup', since);
      const drain = vi.fn(async () => undefined);
      await callbacks.runWithWorkerQueryCount?.(drain);
      expect(countDrain).toHaveBeenCalledExactlyOnceWith(drain);
      expect(drain).toHaveBeenCalledOnce();

      const counts = { deadlineReads: 1, emptyChecks: 2, wakes: 1 };
      callbacks.onReconciliation?.(counts);
      await vi.waitFor(() =>
        expect(info).toHaveBeenCalledWith('[Workflow] Worker activity per minute.', {
          ...counts,
          queries: 3,
          oldestEligibleSourceRetryAgeMs: 1342,
        })
      );
      callbacks.onReconciliation?.(counts);
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith('[Workflow] Could not read source deletion retry age.', {
          error: retryReadFailure,
        })
      );
      expect(retryAge).toHaveBeenCalledTimes(2);
      expect(takeCount).toHaveBeenCalledTimes(2);
    } finally {
      await runtime?.close();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  test('a production release check verifies the complete registry without activating it', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://unused@127.0.0.1:1/nous-test');
    const activate = vi
      .spyOn(PostgresWorkflowDefinitionReconciliationStore.prototype, 'activateDeployments')
      .mockResolvedValue([]);
    const listBoundaries = vi
      .spyOn(PostgresWorkflowDefinitionReconciliationStore.prototype, 'listActiveBoundaries')
      .mockResolvedValue([]);
    try {
      const runtime = createWorkflowRuntimeComposition({
        registry: productionRegistry,
        projectAssetStorage: {
          delete: vi.fn(),
          download: vi.fn(),
          upload: vi.fn(),
        },
      });
      try {
        await runtime.checkRelease();
        expect(activate).toHaveBeenCalledExactlyOnceWith(
          productionRegistry.listDefinitionDeployments(),
          'check'
        );
        expect(listBoundaries).toHaveBeenCalledOnce();
      } finally {
        await runtime.close();
      }
    } finally {
      activate.mockRestore();
      listBoundaries.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  test('registers expanded studio plans alongside the deployed studio contracts', () => {
    expect(WORKFLOW_SET_VERSION).toBe(39);
    expect(frozenContracts.filter(set => set.version > 17).map(set => set.version)).toEqual([
      18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39,
    ]);
    // The original v18 draft stripped operation and cue occurrence at the checkpoint.
    expect(
      productionRegistry.resolve(
        'lesson-generation',
        '2f39545de75efa0ab1408376629fbebcb391d4ff4fce48a71d43db158c638844'
      )
    ).toBeNull();
    // The intermediate algorithms-only candidate is not a second deployed workflow set.
    expect(
      productionRegistry.resolve(
        'lesson-generation',
        '071cc2f15024b9f6e3a809258f1ad4f485deb3092dc8f489984dce5cb2ae950f'
      )
    ).toBeNull();
  });

  test('registered contracts are immutable within each workflow-set version', () => {
    const frozen = frozenContracts.find(entry => entry.version === WORKFLOW_SET_VERSION);
    expect(frozen, 'Freeze the manifest when adding a workflow-set version').toBeDefined();
    expect(productionRegistry.listDefinitionDeployments().map(entry => entry.current)).toEqual(
      frozen?.current
    );
  });

  test('in-flight runs retain every frozen workflow-set contract', () => {
    const boundaries = [
      ...frozenContracts.flatMap(set => [...set.current, ...(set.previous ?? [])]),
      ...phaseContracts.current,
    ];
    for (const boundary of boundaries) {
      expect(
        productionRegistry.resolve(boundary.workflowId, boundary.definitionHash)?.definitionHash
      ).toBe(boundary.definitionHash);
    }
  });

  // Captured on claude/247-playback-prep before registering playback persistence.
  test.each([
    ['course-generation', '7e93aedf22f6046159dc3e2aa8de7576d38eb55cfdf8464adcaf8b290eee54f6'],
    ['course-interview', '10cc000b3f5d619e56bc530a0bafe5f41c2c5524f56c1822c7ba757dfded4332'],
    ['lesson-artifact-draft', 'c0218f152cf826053268c1d12b613c0cbd250034f27448a63129aa1422f116af'],
    ['lesson-generation', '3f0002141d9bc3a673f2d592a15608bdd64866c40f7a83e3ad5208a4c08b238a'],
    ['pdf-mapping-repair', '38ffd41d6e06e951d8831074be32dc1c188437242c796286ff5c58af3694e795'],
    ['retry-lesson-visual', 'e427c58809d1a2b3118ace1ec31591ac6ef36912b8814f7ff8c0e2121f780661'],
  ])('keeps resolving the existing %s definition hash', (workflowId, hash) => {
    expect(productionRegistry.resolve(workflowId, hash)?.definitionHash).toBe(hash);
  });

  // Captured independently from f1ffb44 before diagnostic collection was added.
  test.each([
    [
      COURSE_INTERVIEW_WORKFLOW_ID,
      'df0b0f6b20709b5f10b93d28d127666ec0abfb993dd549ca998e190353d94972',
    ],
    [
      COURSE_GENERATION_WORKFLOW_ID,
      '37883365b25549a7075b27b63cfdae9ab4b697d62f3e79d01f86507f7774fc47',
    ],
  ])('resolves the pre-diagnostic %s definition', (workflowId, hash) => {
    expect(productionRegistry.resolve(workflowId, hash)).not.toBeNull();
  });
  // Independently captured from c7c324d before course controls extended persisted profiles.
  test.each([
    '452251ed24ff921c1ae469d29dde230330da3fc6925602d7fd518d956b956933',
    'f7057b758c7cb42f8fc5781c3fdd54b108146ee04d50dee9e6445e81c348cc41',
    'c7d422c826d84c2ae08ae729a797d0b7f251707a40e8bc7e7c1f3a93e129c797',
  ])('resolves course generation before course controls: %s', definitionHash => {
    expect(
      productionRegistry.resolve(COURSE_GENERATION_WORKFLOW_ID, definitionHash)
    ).not.toBeNull();
  });

  test('resumes visual workflows created before provider post-processing was isolated', () => {
    // Those runs predate lesson scenes, so they derive from the pre-scene definition.
    const preScene = productionRegistry.resolve(
      ARTIFACT_DRAFT_WORKFLOW_ID,
      '392a9122392b550f78f3068082398ae39b6816ad9916fc07dd0c37e3f61d423c'
    );
    expect(preScene).not.toBeNull();
    if (!preScene) throw new Error('The pre-scene artifact draft workflow is not registered.');

    const precedingHash = hashPreProviderPostprocessingWorkflowManifest(preScene.manifest);

    expect(productionRegistry.resolve(ARTIFACT_DRAFT_WORKFLOW_ID, precedingHash)).not.toBeNull();
  });

  // Captured from the production definitions at e042482, before account preferences.
  test.each([
    [
      COURSE_INTERVIEW_WORKFLOW_ID,
      'abc1626918c37e99e8ebd758e281c383d979e3d6260dd8d1548318032d5901c5',
    ],
    [
      COURSE_INTERVIEW_WORKFLOW_ID,
      '4ca2ad714ae549d1613b787479ef4bf50b721c7485736b4ed00740b8c39a70ea',
    ],
    [
      COURSE_INTERVIEW_WORKFLOW_ID,
      '2f78e9bf0078470e20578da62ba586a11a7b580c0ef00af0450d00540992086a',
    ],
    [
      COURSE_GENERATION_WORKFLOW_ID,
      '7a7eae555d7000a34417e56eb408bd46ffa59df9ffc90ac54c9031447ec02202',
    ],
    [
      COURSE_GENERATION_WORKFLOW_ID,
      '71ff9be9f1879c72a4a195d1a7f46c192158ad139b6f01c20edf8fbc60de448f',
    ],
    [
      COURSE_GENERATION_WORKFLOW_ID,
      '8a3cd86a51b085ac89331435cebe6b1f00007213aab0e5bb681f3d0258a0e4d4',
    ],
  ])('resolves the saved %s definition %s', (workflowId, definitionHash) => {
    expect(productionRegistry.resolve(workflowId, definitionHash)).not.toBeNull();
  });

  test('resumes lesson workflows created before PDF image source hashes became durable', () => {
    expect(
      productionRegistry.resolve(
        LESSON_GENERATION_WORKFLOW_ID,
        PRE_PDF_SOURCE_HASH_LESSON_DEFINITION
      )
    ).not.toBeNull();
  });

  test('resumes lesson workflows created before research identifiers rejected whitespace', () => {
    expect(
      productionRegistry.resolve(
        LESSON_GENERATION_WORKFLOW_ID,
        PRE_WHITESPACE_RESEARCH_LESSON_DEFINITION
      )
    ).not.toBeNull();
  });

  test('resumes lesson workflows created before quiz explanations were introduced', () => {
    expect(
      productionRegistry.resolve(
        LESSON_GENERATION_WORKFLOW_ID,
        PRE_QUIZ_EXPLANATION_LESSON_DEFINITION
      )
    ).not.toBeNull();
  });

  test('accepts supported revision events through the durable recipient boundary', async () => {
    const receiveNotification = vi.fn(async () => undefined);
    const deliver = createRuntimeProjectRevisionNotificationDelivery(receiveNotification);
    const baseClaim: WorkflowOutboxClaim = {
      attemptNumber: 1,
      correlationId: '123e4567-e89b-42d3-a456-426614174000',
      eventType: COURSE_PROJECT_REVISION_EVENT,
      fencingToken: '1',
      id: 'notification-1',
      leaseExpiresAt: '2026-07-30T12:00:00.000Z',
      payload: { projectId: 'project-1', revision: 7 },
      runId: RUN_ID,
      schemaVersion: 1,
      sequence: '1',
      userId: 'user-1',
      workerId: 'worker-1',
    };

    const controller = new AbortController();
    await deliver(baseClaim, controller.signal);
    await deliver({ ...baseClaim, eventType: 'lesson.project-revision', id: 'notification-2' });

    expect(receiveNotification).toHaveBeenNthCalledWith(1, baseClaim, controller.signal);
    expect(receiveNotification).toHaveBeenNthCalledWith(
      2,
      { ...baseClaim, eventType: 'lesson.project-revision', id: 'notification-2' },
      undefined
    );
  });

  test.each([
    ['unsupported event', { eventType: 'unknown' }, 'notification_unsupported'],
    ['unsupported version', { schemaVersion: 2 }, 'notification_unsupported'],
    [
      'unsupported interview version',
      {
        eventType: 'course-interview-message',
        schemaVersion: 2,
        payload: { message: { role: 'model', text: 'Question?' } },
      },
      'notification_unsupported',
    ],
    [
      'invalid interview payload',
      { eventType: 'course-interview-message', payload: { message: { role: 'model', text: '' } } },
      'notification_payload_invalid',
    ],
    [
      'invalid payload',
      { payload: { projectId: 'project-1', revision: -1 } },
      'notification_payload_invalid',
    ],
  ])('rejects %s permanently', async (_case, override, code) => {
    const receiveNotification = vi.fn(async () => undefined);
    const deliver = createRuntimeProjectRevisionNotificationDelivery(receiveNotification);
    const claim: WorkflowOutboxClaim = {
      attemptNumber: 1,
      correlationId: '123e4567-e89b-42d3-a456-426614174000',
      eventType: COURSE_PROJECT_REVISION_EVENT,
      fencingToken: '1',
      id: 'notification-invalid',
      leaseExpiresAt: '2026-07-30T12:00:00.000Z',
      payload: { projectId: 'project-1', revision: 7 },
      runId: RUN_ID,
      schemaVersion: 1,
      sequence: '1',
      userId: 'user-1',
      workerId: 'worker-1',
      ...override,
    };

    await expect(deliver(claim)).rejects.toThrowError(
      expect.objectContaining({ failure: expect.objectContaining({ code, kind: 'permanent' }) })
    );
    expect(receiveNotification).not.toHaveBeenCalled();
  });

  test('composes public boundaries and owns worker then store shutdown', async () => {
    const store = createStore();
    const projectAssetReader: ProjectAssetReader = {
      readActive: vi.fn().mockResolvedValue(null),
    };
    const courseGenerationApi: CourseGenerationApi = {
      retry: vi.fn(),
      get: vi.fn(),
      getActive: vi.fn(),
      start: vi.fn(),
    };
    const courseInterviewApi: CourseInterviewApi = {
      getActive: vi.fn(),
      start: vi.fn(),
    };
    const lessonVisualRetryStarter: LessonVisualRetryStarter = {
      start: vi.fn(),
    };
    const worker = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const runtime = createWorkflowRuntimeComposition({
      courseGenerationApi,
      courseInterviewApi,
      lessonVisualRetryStarter,
      projectAssetReader,
      registry: createWorkflowRegistry(),
      store,
      worker,
    });

    expect(runtime.projectAssetReader).toBe(projectAssetReader);
    expect(runtime.courseGenerationApi).toBe(courseGenerationApi);
    expect(runtime.courseInterviewApi).toBe(courseInterviewApi);
    expect(runtime.lessonVisualRetryStarter).toBe(lessonVisualRetryStarter);
    expect(runtime.workflowOutboxAdmin).toBe(store.outbox);

    await runtime.start();
    expect(worker.start).toHaveBeenCalledOnce();

    await expect(
      runtime.api.receiveSignal({
        payload: null,
        requestKey: 'approval-1',
        runId: RUN_ID,
        signalType: 'approve',
        userId: 'user-1',
        waitId: 'f58eeb9b-7abd-4d0f-a589-e54192284062',
      })
    ).rejects.toMatchObject({ code: 'workflow_wait_obsolete' });
    expect(store.signals.receive).toHaveBeenCalledOnce();

    await runtime.close();
    expect(worker.stop).toHaveBeenCalledOnce();
    expect(store.close).toHaveBeenCalledOnce();
    expect(worker.stop.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(store.close).mock.invocationCallOrder[0] as number
    );
  });

  test('installs an ordered in-process sink for transient events by default', async () => {
    const store = createStore();
    vi.mocked(store.signals.receive).mockResolvedValue({
      runId: RUN_ID,
      status: 'consumed',
      transientEvents: [
        { eventType: 'progress', payload: { order: 1 }, schemaVersion: 1 },
        { eventType: 'progress', payload: { order: 2 }, schemaVersion: 1 },
      ],
      workflowId: 'course-generation',
    });
    const received: number[] = [];
    const unsubscribeBroken = subscribeToWorkflowTransientEvents(() => {
      throw new Error('observer failure');
    });
    const unsubscribe = subscribeToWorkflowTransientEvents(event => {
      received.push((event.payload as { order: number }).order);
      return undefined;
    });
    const runtime = createWorkflowRuntimeComposition({ registry: createWorkflowRegistry(), store });

    try {
      await runtime.api.receiveSignal({
        payload: null,
        requestKey: 'approval-1',
        runId: RUN_ID,
        signalType: 'approve',
        userId: 'user-1',
        waitId: 'f58eeb9b-7abd-4d0f-a589-e54192284062',
      });
    } finally {
      unsubscribe();
      unsubscribeBroken();
      await runtime.close();
    }

    expect(received).toEqual([1, 2]);
  });

  test('closes the store even when worker shutdown fails', async () => {
    const store = createStore();
    const workerFailure = new Error('worker unsubscribe failed');
    const worker = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockRejectedValue(workerFailure),
    };
    const runtime = createWorkflowRuntimeComposition({
      registry: createWorkflowRegistry(),
      store,
      worker,
    });

    await expect(runtime.close()).rejects.toBe(workerFailure);
    expect(worker.stop).toHaveBeenCalledOnce();
    expect(store.close).toHaveBeenCalledOnce();
    expect(worker.stop.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(store.close).mock.invocationCallOrder[0] as number
    );
  });

  test('publishes only the committed project revision for visual retry clients', async () => {
    const state: WorkflowRunState = {
      events: [
        {
          createdAt: '2026-07-29T10:00:00.000Z',
          eventType: 'provider.request.completed',
          payload: { privateTrace: 'hidden' },
          schemaVersion: 1,
          sequence: '1',
        },
        {
          createdAt: '2026-07-29T10:00:01.000Z',
          eventType: 'lesson.project-revision',
          payload: { projectId: 'project-1', revision: 12 },
          schemaVersion: 1,
          sequence: '2',
        },
      ],
      nodes: [],
      run: {
        cancellationRequested: false,
        cleanupStatus: 'not-required',
        completedAt: '2026-07-29T10:00:01.000Z',
        createdAt: '2026-07-29T10:00:00.000Z',
        definitionHash: 'definition-hash',
        definitionHashVersion: 1,
        id: RUN_ID,
        projectId: 'project-1',
        requestKey: 'request-1',
        status: 'completed',
        updatedAt: '2026-07-29T10:00:01.000Z',
        workflowId: 'retry-lesson-visual',
      },
      waits: [],
    };
    const store = createStore();
    vi.mocked(store.getRunState).mockResolvedValue(state);
    const runtime = createWorkflowRuntimeComposition({ registry: createWorkflowRegistry(), store });

    const publicState = await runtime.api.getRunState({ runId: RUN_ID, userId: 'user-1' });

    expect(publicState?.publishedEvents).toEqual([
      expect.objectContaining({
        eventType: 'lesson.project-revision',
        payload: { projectId: 'project-1', revision: 12 },
      }),
    ]);
    expect(JSON.stringify(publicState)).not.toContain('hidden');
  });

  test('projects the committed revision from course workflow state', async () => {
    const store = createStore();
    vi.mocked(store.getRunState).mockResolvedValue({
      events: [
        {
          createdAt: '2026-07-30T12:00:01.000Z',
          eventType: COURSE_PROJECT_REVISION_EVENT,
          payload: { projectId: 'project-1', revision: 8 },
          schemaVersion: 1,
          sequence: '1',
        },
      ],
      nodes: [],
      run: {
        cancellationRequested: false,
        cleanupStatus: 'not-required',
        completedAt: '2026-07-30T12:00:01.000Z',
        createdAt: '2026-07-30T12:00:00.000Z',
        definitionHash: 'definition-hash',
        definitionHashVersion: 1,
        id: RUN_ID,
        projectId: 'project-1',
        requestKey: 'request-1',
        status: 'completed',
        updatedAt: '2026-07-30T12:00:01.000Z',
        workflowId: 'course-generation',
      },
      waits: [],
    });
    const runtime = createWorkflowRuntimeComposition({ registry: createWorkflowRegistry(), store });

    const publicState = await runtime.api.getRunState({ runId: RUN_ID, userId: 'user-1' });

    expect(publicState?.publishedEvents).toEqual([
      expect.objectContaining({
        eventType: COURSE_PROJECT_REVISION_EVENT,
        payload: { projectId: 'project-1', revision: 8 },
      }),
    ]);
  });

  test('projects only durable public events from a course interview', async () => {
    const store = createStore();
    vi.mocked(store.getRunState).mockResolvedValue({
      events: [
        {
          createdAt: '2026-08-08T12:00:00.000Z',
          eventType: 'course-interview-message',
          payload: { message: { role: 'model', text: 'Qual è il tuo obiettivo?' } },
          schemaVersion: 1,
          sequence: '1',
        },
        {
          createdAt: '2026-08-08T12:00:01.000Z',
          eventType: 'provider.request.completed',
          payload: { privateTrace: 'hidden' },
          schemaVersion: 1,
          sequence: '2',
        },
        {
          createdAt: '2026-08-08T12:00:02.000Z',
          eventType: 'course-interview-ended',
          payload: { kind: 'cancelled', projectId: 'project-1' },
          schemaVersion: 1,
          sequence: '3',
        },
      ],
      nodes: [],
      run: {
        cancellationRequested: false,
        cleanupStatus: 'completed',
        completedAt: '2026-08-08T12:00:02.000Z',
        createdAt: '2026-08-08T12:00:00.000Z',
        definitionHash: 'definition-hash',
        definitionHashVersion: 1,
        id: RUN_ID,
        projectId: 'project-1',
        requestKey: 'request-1',
        status: 'completed',
        updatedAt: '2026-08-08T12:00:02.000Z',
        workflowId: 'course-interview',
      },
      waits: [],
    });
    const runtime = createWorkflowRuntimeComposition({ registry: createWorkflowRegistry(), store });

    const publicState = await runtime.api.getRunState({ runId: RUN_ID, userId: 'user-1' });

    expect(publicState?.publishedEvents.map(event => event.eventType)).toEqual([
      'course-interview-message',
      'course-interview-ended',
    ]);
    expect(JSON.stringify(publicState)).not.toContain('hidden');
  });
});
