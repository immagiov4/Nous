import { MockLanguageModelV3 } from 'ai/test';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as z from 'zod';
import { meterWorkflowLanguageModel } from '../../../src/workflows/diagnostics/workflowAiMetering.js';
import type { WorkflowLogEvent } from '../../../src/workflows/diagnostics/workflowObservability.js';
import type { WorkflowOutboxClaim } from '../../../src/workflows/persistence/postgresWorkflowOutboxStore.js';
import { failPermanently } from '../../../src/workflows/runtime/retryPolicy.js';
import { createRuntimeProjectRevisionNotificationDelivery } from '../../../src/workflows/runtime/workflowRuntimeComposition.js';
import {
  createWorkflowRuntimeWorker as createRuntimeWorker,
  type WorkflowRuntimeAssetCleanup,
  type WorkflowRuntimeLoopError,
  type WorkflowRuntimeStore,
  type WorkflowRuntimeWake,
  type WorkflowRuntimeWakeSource,
  type WorkflowRuntimeWakeSubscription,
  type WorkflowRuntimeWorkerInput,
} from '../../../src/workflows/runtime/workflowRuntimeWorker.js';
import {
  DEFAULT_WORKFLOW_HEARTBEAT_INTERVAL_MS,
  DEFAULT_WORKFLOW_LEASE_MS,
} from '../../../src/workflows/runtime/workflowStepRunner.js';
import { WorkflowExecutionDefaultsSchema } from '../../../src/workflows/shared/config.js';
import {
  createWorkflowRegistry,
  step,
  workflow,
} from '../../../src/workflows/shared/definition.js';
import {
  type ModelExchange,
  withModelExchanges,
} from '../../../src/workflows/shared/modelExchanges.js';
import type { RegisteredWorkflow, WorkflowStepClaim } from '../../../src/workflows/shared/types.js';

const POLL_INTERVAL_MS = 100;
const Text = z.object({ text: z.string() });
const reconcileAvailableDefinitions = async (): Promise<void> => undefined;

const makeAssetCleanup = (): WorkflowRuntimeAssetCleanup => ({
  claimNextCleanup: vi.fn(async () => null),
  claimNextQueuedObject: vi.fn(async () => null),
  cleanup: vi.fn(async () => ({ status: 'deleted' as const })),
  cleanupQueuedObject: vi.fn(async () => 'deleted' as const),
  queueNextTerminalRunAssets: vi.fn(async () => 0),
});

const createWorkflowRuntimeWorker = <Services>(
  input: Omit<
    WorkflowRuntimeWorkerInput<Services>,
    'assetCleanup' | 'deliverNotification' | 'stepConcurrency'
  > & {
    assetCleanup?: WorkflowRuntimeAssetCleanup;
    deliverNotification?: WorkflowRuntimeWorkerInput<Services>['deliverNotification'];
    stepConcurrency?: number;
  }
) =>
  createRuntimeWorker({
    assetCleanup: input.assetCleanup ?? makeAssetCleanup(),
    deliverNotification: input.deliverNotification ?? vi.fn(async () => undefined),
    stepConcurrency: input.stepConcurrency ?? 1,
    ...input,
  });

class FakeWakeSource implements WorkflowRuntimeWakeSource {
  private listener: ((wake: WorkflowRuntimeWake) => void) | null = null;
  readonly subscribe = vi.fn(
    async (
      listener: (wake: WorkflowRuntimeWake) => void
    ): Promise<WorkflowRuntimeWakeSubscription> => {
      this.listener = listener;
      return {
        unsubscribe: vi.fn(async () => {
          this.listener = null;
        }),
      };
    }
  );

  emit(wake: WorkflowRuntimeWake): void {
    this.listener?.(wake);
  }
}

const registerStepWorkflow = (run: (text: string) => Promise<string>) => {
  const registry = createWorkflowRegistry();
  const definition = registry.register({
    current: workflow({
      compatibilityId: 'test-v1',
      configSchema: WorkflowExecutionDefaultsSchema,
      executionDefaults: { maxAttempts: 3, timeoutMs: 60_000 },
      id: 'runtime-worker',
      inputSchema: Text,
      outputSchema: Text,
      root: step({
        id: 'work',
        inputSchema: Text,
        outputSchema: Text,
        run: async context => ({ text: await run(context.input.text) }),
      }),
    }),
  }).current;
  return { definition, registry };
};

const makeClaim = (
  definition: RegisteredWorkflow,
  workerId: string,
  overrides: Partial<WorkflowStepClaim> = {}
): WorkflowStepClaim => ({
  attemptNumber: 1,
  definitionHash: definition.definitionHash,
  definitionHashVersion: definition.definitionHashVersion,
  fencingToken: '1',
  input: { text: 'input' },
  kind: 'step',
  leaseExpiresAt: '2026-07-29T12:00:00.000Z',
  maxAttempts: 3,
  nodeDefinitionId: 'work',
  nodeInstanceId: 'work',
  retryFeedback: '',
  runId: '11111111-1111-4111-8111-111111111111',
  stepPolicies: {
    work: {
      config: { maxAttempts: 3, timeoutMs: 60_000 },
      maxAttempts: 3,
      timeoutMs: 60_000,
    },
  },
  stepPoliciesVersion: 1,
  timeoutMs: 60_000,
  userId: '22222222-2222-4222-8222-222222222222',
  workerId,
  workflowId: definition.id,
  ...overrides,
});

const makeStore = (): WorkflowRuntimeStore => ({
  cancellation: {
    reconcileNext: vi.fn(async () => null),
    releaseClaim: vi.fn(async () => undefined),
  },
  checkpointStep: vi.fn(async () => ({ status: 'checkpointed', transientEvents: [] })),
  recordAiUsage: vi.fn(async () => undefined),
  outbox: {
    claimNext: vi.fn(async () => null),
    heartbeat: vi.fn(async () => ({
      leaseExpiresAt: '2026-07-29T12:01:00.000Z',
      status: 'renewed' as const,
    })),
    markDelivered: vi.fn(async () => undefined),
    recordFailure: vi.fn(async () => undefined),
  },
  steps: {
    claimNext: vi.fn(async () => null),
    heartbeat: vi.fn(async () => ({
      leaseExpiresAt: '2026-07-29T12:01:00.000Z',
      status: 'renewed',
    })),
    recordDefinitionUnavailable: vi.fn(async () => undefined),
    recordFailure: vi.fn(async () => ({ status: 'failed', transientEvents: [] })),
    recoverNextExpired: vi.fn(async () => null),
  },
  undo: {
    claimNext: vi.fn(async () => null),
    complete: vi.fn(async () => ({ cleanupStatus: 'completed' })),
    heartbeat: vi.fn(async () => ({
      leaseExpiresAt: '2026-07-29T12:01:00.000Z',
      status: 'renewed',
    })),
    recordFailure: vi.fn(async () => ({ status: 'failed' })),
    recoverNextExpired: vi.fn(async () => null),
    requeueFailed: vi.fn(async () => 0),
  },
  waits: {
    expireNext: vi.fn(async () => null),
  },
});

const outboxClaim: WorkflowOutboxClaim = {
  attemptNumber: 1,
  correlationId: '123e4567-e89b-42d3-a456-426614174000',
  eventType: 'lesson.project-revision',
  fencingToken: '1',
  id: 'notification-1',
  leaseExpiresAt: '2026-07-29T12:01:00.000Z',
  payload: { projectId: 'project-1', revision: 4 },
  runId: '11111111-1111-4111-8111-111111111111',
  schemaVersion: 1,
  sequence: '1',
  userId: '22222222-2222-4222-8222-222222222222',
  workerId: 'worker-1',
};

const settleDrains = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

afterEach(() => {
  vi.useRealTimers();
});

describe('workflow runtime worker', () => {
  test.each([
    ['course-interview-message', { message: { role: 'model', text: 'Question?' } }],
    [
      'course-diagnostic-stage',
      {
        collectionId: 'diagnostic-1',
        stage: { kind: 'complete', id: 'stage-1', title: 'Complete', feedback: 'Ready' },
      },
    ],
    [
      'course-proposal-ready',
      {
        proposal: {
          context: 'Study',
          experienceLevel: 'Beginner',
          goals: 'Learn',
          language: 'en',
          learningStyle: 'Examples',
          topic: 'Physics',
        },
      },
    ],
    ['course-generation-started', { generationRunId: 'generation-1', projectId: 'project-1' }],
    ['course-interview-ended', { kind: 'cancelled', projectId: 'project-1' }],
  ])('settles %s for API polling without a revision notification or dead letter', async (eventType, payload) => {
    vi.useFakeTimers();
    const { registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    const claim = { ...outboxClaim, eventType, payload };
    vi.mocked(store.outbox.claimNext).mockResolvedValueOnce(claim);
    const receiveNotification = vi.fn(async () => undefined);
    const worker = createWorkflowRuntimeWorker({
      deliverNotification: createRuntimeProjectRevisionNotificationDelivery(receiveNotification),
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });
    try {
      await worker.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.outbox.recordFailure).not.toHaveBeenCalled();
      expect(store.outbox.markDelivered).toHaveBeenCalledExactlyOnceWith(claim);
      expect(receiveNotification).not.toHaveBeenCalled();
    } finally {
      await worker.stop();
    }
  });

  test('captures a model call from an external wake with the durable attempt identity', async () => {
    vi.useFakeTimers();
    const exchanges: ModelExchange[] = [];
    const model = new MockLanguageModelV3({
      doGenerate: {
        content: [{ type: 'text', text: 'worker answer' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        warnings: [],
      },
    });
    const { definition, registry } = registerStepWorkflow(async text => {
      await meterWorkflowLanguageModel(model, {
        model: 'fixture',
        provider: 'openrouter',
      }).doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text }] }] });
      return text;
    });
    const store = makeStore();
    const wakeSource = new FakeWakeSource();
    const worker = createWorkflowRuntimeWorker({
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource,
      workerId: 'worker-1',
    });
    let wakeOutside!: () => void;
    // This resource predates the capture scope, as a SQL connection can.
    const externalWake = new Promise<void>(resolve => {
      wakeOutside = resolve;
    }).then(() => wakeSource.emit('step'));
    await withModelExchanges(exchanges, async () => {
      await worker.start();
      await vi.advanceTimersByTimeAsync(0);
      vi.mocked(store.steps.claimNext).mockResolvedValueOnce(
        makeClaim(definition, 'worker-1', { attemptNumber: 2 })
      );
      wakeOutside();
      await externalWake;
      await vi.advanceTimersByTimeAsync(0);
      await worker.stop();
    });
    expect(exchanges).toMatchObject([
      {
        workflow: {
          runId: '11111111-1111-4111-8111-111111111111',
          nodeInstanceId: 'work',
          attemptNumber: 2,
        },
        request: { messages: [{ role: 'user', content: [{ type: 'text', text: 'input' }] }] },
        response: 'worker answer',
        status: 'stop',
      },
    ]);
  });
  test('scans every independent work class at startup', async () => {
    const { definition, registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    const reconcileUnavailableDefinitions = vi.fn(reconcileAvailableDefinitions);
    const wakeSource = new FakeWakeSource();
    const assetCleanup = makeAssetCleanup();
    const supportedDefinitions = [
      {
        definitionHash: definition.definitionHash,
        definitionHashVersion: definition.definitionHashVersion,
        workflowId: definition.id,
      },
    ];
    const worker = createWorkflowRuntimeWorker({
      assetCleanup,
      deliverNotification: vi.fn(async () => undefined),
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource,
      workerId: 'worker-1',
    });

    await worker.start();
    await settleDrains();

    expect(store.steps.claimNext).toHaveBeenCalledOnce();
    expect(store.steps.claimNext).toHaveBeenCalledWith({
      leaseMs: DEFAULT_WORKFLOW_LEASE_MS,
      playbackPreparation: 'narration-first',
      supportedDefinitions,
      workerId: 'worker-1',
    });
    expect(store.outbox.claimNext).toHaveBeenCalledOnce();
    expect(store.undo.claimNext).toHaveBeenCalledOnce();
    expect(store.undo.claimNext).toHaveBeenCalledWith({
      leaseMs: DEFAULT_WORKFLOW_LEASE_MS,
      supportedDefinitions,
      workerId: 'worker-1',
    });
    expect(store.steps.recoverNextExpired).toHaveBeenCalledOnce();
    expect(store.steps.recoverNextExpired).toHaveBeenCalledWith({
      resolveDefinition: expect.any(Function),
      supportedDefinitions,
    });
    expect(store.undo.recoverNextExpired).toHaveBeenCalledOnce();
    expect(store.undo.recoverNextExpired).toHaveBeenCalledWith({ supportedDefinitions });
    expect(store.undo.requeueFailed).toHaveBeenCalledOnce();
    expect(store.undo.requeueFailed).toHaveBeenCalledWith({ supportedDefinitions });
    expect(store.waits.expireNext).toHaveBeenCalledOnce();
    expect(store.cancellation.reconcileNext).toHaveBeenCalledOnce();
    expect(assetCleanup.queueNextTerminalRunAssets).toHaveBeenCalledOnce();
    expect(reconcileUnavailableDefinitions).toHaveBeenCalledOnce();
    expect(reconcileUnavailableDefinitions.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(store.undo.requeueFailed).mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
    expect(vi.mocked(store.undo.requeueFailed).mock.invocationCallOrder[0]).toBeLessThan(
      wakeSource.subscribe.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
    await worker.stop();
  });

  test('delivers a durable notification and acknowledges it only afterwards', async () => {
    const { registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    vi.mocked(store.outbox.claimNext).mockResolvedValueOnce(outboxClaim).mockResolvedValue(null);
    const deliverNotification = vi.fn(async () => undefined);
    const worker = createWorkflowRuntimeWorker({
      deliverNotification,
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });

    await worker.start();
    await vi.waitFor(() => expect(store.outbox.markDelivered).toHaveBeenCalledWith(outboxClaim));

    expect(deliverNotification).toHaveBeenCalledWith(outboxClaim, expect.any(AbortSignal));
    expect(deliverNotification.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(store.outbox.markDelivered).mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
    await worker.stop();
  });

  test('renews a durable notification lease while delivery is still running', async () => {
    vi.useFakeTimers();
    const { registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    vi.mocked(store.outbox.claimNext).mockResolvedValueOnce(outboxClaim).mockResolvedValue(null);
    let finishDelivery = (): void => undefined;
    const delivery = new Promise<void>(resolve => {
      finishDelivery = resolve;
    });
    const worker = createWorkflowRuntimeWorker({
      deliverNotification: vi.fn(() => delivery),
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });

    await worker.start();
    await settleDrains();
    await vi.advanceTimersByTimeAsync(DEFAULT_WORKFLOW_HEARTBEAT_INTERVAL_MS);

    expect(store.outbox.heartbeat).toHaveBeenCalledWith({
      claim: outboxClaim,
      leaseMs: DEFAULT_WORKFLOW_LEASE_MS,
    });
    expect(store.outbox.markDelivered).not.toHaveBeenCalled();

    finishDelivery();
    await vi.waitFor(() => expect(store.outbox.markDelivered).toHaveBeenCalledWith(outboxClaim));
    await worker.stop();
  });

  test('retries notification work after lease loss even when the old delivery never settles', async () => {
    vi.useFakeTimers();
    const { registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    const retryClaim = { ...outboxClaim, attemptNumber: 2, fencingToken: '2' };
    vi.mocked(store.outbox.claimNext)
      .mockResolvedValueOnce(outboxClaim)
      .mockResolvedValueOnce(retryClaim)
      .mockResolvedValue(null);
    vi.mocked(store.outbox.heartbeat).mockResolvedValueOnce({ status: 'lost' });
    const deliverNotification = vi
      .fn<WorkflowRuntimeWorkerInput<object>['deliverNotification']>(async () => undefined)
      .mockImplementationOnce(() => new Promise<void>(() => undefined));
    let retryDeadlineRead = false;
    const onLoopError = vi.fn();
    const worker = createWorkflowRuntimeWorker({
      deliverNotification,
      onLoopError,
      pollIntervalMs: POLL_INTERVAL_MS,
      readNextWake: vi.fn(async loop => {
        if (loop !== 'notification' || retryDeadlineRead) return null;
        retryDeadlineRead = true;
        return POLL_INTERVAL_MS;
      }),
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });

    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(deliverNotification).toHaveBeenCalledOnce();
    expect(store.outbox.markDelivered).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(DEFAULT_WORKFLOW_HEARTBEAT_INTERVAL_MS);

    expect(deliverNotification).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(deliverNotification).toHaveBeenCalledTimes(2);
    expect(deliverNotification).toHaveBeenLastCalledWith(retryClaim, expect.any(AbortSignal));
    expect(deliverNotification.mock.calls[0]?.[1]?.aborted).toBe(true);
    expect(store.outbox.markDelivered).toHaveBeenCalledExactlyOnceWith(retryClaim);
    expect(store.outbox.recordFailure).not.toHaveBeenCalled();
    expect(onLoopError).not.toHaveBeenCalled();
    await worker.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each([
    'resolve',
    'reject',
  ] as const)('ignores late notification delivery settlement after lease loss (%s)', async settlement => {
    vi.useFakeTimers();
    const { registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    vi.mocked(store.outbox.claimNext).mockResolvedValueOnce(outboxClaim).mockResolvedValue(null);
    vi.mocked(store.outbox.heartbeat).mockResolvedValueOnce({ status: 'lost' });
    let finishDelivery = (): void => undefined;
    const delivery = new Promise<void>((resolve, reject) => {
      finishDelivery =
        settlement === 'resolve'
          ? resolve
          : () => reject(new Error('delivery token=private-token'));
    });
    const logEvents: WorkflowLogEvent[] = [];
    const worker = createWorkflowRuntimeWorker({
      deliverNotification: vi.fn(() => delivery),
      logger: { log: event => logEvents.push(event) },
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });

    await worker.start();
    await settleDrains();
    await vi.advanceTimersByTimeAsync(DEFAULT_WORKFLOW_HEARTBEAT_INTERVAL_MS);
    await worker.stop();
    expect(vi.getTimerCount()).toBe(0);
    finishDelivery();
    await vi.advanceTimersByTimeAsync(0);

    expect(store.outbox.markDelivered).not.toHaveBeenCalled();
    expect(store.outbox.recordFailure).not.toHaveBeenCalled();
    expect(logEvents).toEqual([
      expect.objectContaining({
        action: settlement === 'resolve' ? 'late-delivery-succeeded' : 'late-delivery-failed',
        event: 'workflow.notification',
        notificationId: outboxClaim.id,
        runId: outboxClaim.runId,
        fencingToken: outboxClaim.fencingToken,
        ...(settlement === 'reject'
          ? { failureDiagnostic: { originalMessage: 'delivery token=[REDACTED]', type: 'Error' } }
          : {}),
      }),
    ]);
    expect(JSON.stringify(logEvents)).not.toContain('private-token');
  });

  describe.each([
    'lost',
    'error',
    'renewed',
  ] as const)('delivery settles before an in-flight heartbeat reports %s', heartbeatOutcome => {
    test.each([
      { settlement: 'resolve', flush: true },
      { settlement: 'reject', flush: true },
      { settlement: 'resolve', flush: false },
      { settlement: 'reject', flush: false },
    ])('accounts once for $settlement (flush settlement: $flush)', async ({
      settlement,
      flush,
    }) => {
      vi.useFakeTimers();
      const { registry } = registerStepWorkflow(async text => text);
      const store = makeStore();
      vi.mocked(store.outbox.claimNext).mockResolvedValueOnce(outboxClaim).mockResolvedValue(null);
      const heartbeat = Promise.withResolvers<Awaited<ReturnType<typeof store.outbox.heartbeat>>>();
      vi.mocked(store.outbox.heartbeat).mockReturnValueOnce(heartbeat.promise);
      const delivery = Promise.withResolvers<void>();
      const logEvents: WorkflowLogEvent[] = [];
      const worker = createWorkflowRuntimeWorker({
        deliverNotification: vi.fn(() => delivery.promise),
        logger: { log: event => logEvents.push(event) },
        onLoopError: vi.fn(),
        pollIntervalMs: POLL_INTERVAL_MS,
        reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
        registry,
        services: {},
        store,
        wakeSource: new FakeWakeSource(),
        workerId: 'worker-1',
      });

      await worker.start();
      await vi.advanceTimersByTimeAsync(DEFAULT_WORKFLOW_HEARTBEAT_INTERVAL_MS);
      expect(store.outbox.heartbeat).toHaveBeenCalledOnce();
      if (settlement === 'resolve') delivery.resolve();
      else delivery.reject(new Error('delivery token=private-token'));
      if (flush) await vi.advanceTimersByTimeAsync(0);
      expect(store.outbox.markDelivered).not.toHaveBeenCalled();
      expect(store.outbox.recordFailure).not.toHaveBeenCalled();
      if (heartbeatOutcome === 'error') heartbeat.reject(new Error('heartbeat failed'));
      else if (heartbeatOutcome === 'lost') heartbeat.resolve({ status: 'lost' });
      else heartbeat.resolve({ status: 'renewed', leaseExpiresAt: outboxClaim.leaseExpiresAt });
      await vi.advanceTimersByTimeAsync(0);
      await worker.stop();

      if (heartbeatOutcome === 'renewed') {
        expect(logEvents).toEqual([]);
        if (settlement === 'resolve') {
          expect(store.outbox.markDelivered).toHaveBeenCalledExactlyOnceWith(outboxClaim);
          expect(store.outbox.recordFailure).not.toHaveBeenCalled();
        } else {
          expect(store.outbox.recordFailure).toHaveBeenCalledOnce();
          expect(store.outbox.markDelivered).not.toHaveBeenCalled();
        }
      } else {
        expect(store.outbox.markDelivered).not.toHaveBeenCalled();
        expect(store.outbox.recordFailure).not.toHaveBeenCalled();
        expect(logEvents).toEqual([
          ...(heartbeatOutcome === 'error'
            ? [
                expect.objectContaining({
                  action: 'heartbeat-failed',
                  event: 'workflow.notification',
                  failureDiagnostic: { type: 'Error' },
                  notificationId: outboxClaim.id,
                  runId: outboxClaim.runId,
                  fencingToken: outboxClaim.fencingToken,
                }),
              ]
            : []),
          expect.objectContaining({
            action: settlement === 'resolve' ? 'late-delivery-succeeded' : 'late-delivery-failed',
            correlationId: outboxClaim.correlationId,
            event: 'workflow.notification',
            notificationId: outboxClaim.id,
            runId: outboxClaim.runId,
            fencingToken: outboxClaim.fencingToken,
            ...(settlement === 'reject'
              ? {
                  failureDiagnostic: {
                    originalMessage: 'delivery token=[REDACTED]',
                    type: 'Error',
                  },
                }
              : {}),
          }),
        ]);
      }
      expect(JSON.stringify(logEvents)).not.toContain('private-token');
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  test.each([
    false,
    true,
  ])('reports outbox heartbeat exceptions (configured logger: %s)', async configured => {
    vi.useFakeTimers();
    const output = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const events: WorkflowLogEvent[] = [];
    const { registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    vi.mocked(store.outbox.claimNext).mockResolvedValueOnce(outboxClaim).mockResolvedValue(null);
    vi.mocked(store.outbox.heartbeat).mockRejectedValueOnce(
      Object.assign(new Error('private notification heartbeat token=secret'), {
        code: 'ECONNRESET',
      })
    );
    const delivery = Promise.withResolvers<void>();
    const worker = createWorkflowRuntimeWorker({
      deliverNotification: vi.fn(() => delivery.promise),
      logger: configured ? { log: event => events.push(event) } : undefined,
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });
    await worker.start();
    await settleDrains();
    await vi.advanceTimersByTimeAsync(DEFAULT_WORKFLOW_HEARTBEAT_INTERVAL_MS);
    delivery.resolve();
    await settleDrains();
    await worker.stop();
    const reported = configured ? events : output.mock.calls.map(([event]) => JSON.parse(event));
    expect(reported).toEqual([
      expect.objectContaining({
        action: 'heartbeat-failed',
        correlationId: outboxClaim.correlationId,
        event: 'workflow.notification',
        failureDiagnostic: { code: 'ECONNRESET', type: 'Error' },
        fencingToken: outboxClaim.fencingToken,
        notificationId: outboxClaim.id,
        runId: outboxClaim.runId,
      }),
      ...(configured
        ? [
            expect.objectContaining({
              action: 'late-delivery-succeeded',
              event: 'workflow.notification',
              notificationId: outboxClaim.id,
              runId: outboxClaim.runId,
            }),
          ]
        : []),
    ]);
    if (configured) expect(output).not.toHaveBeenCalled();
    expect(JSON.stringify(reported)).not.toContain('secret');
    expect(JSON.stringify(reported)).not.toContain('private notification');
    expect(store.outbox.markDelivered).not.toHaveBeenCalled();
    expect(store.outbox.recordFailure).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test('reschedules a failed durable notification without persisting private error text', async () => {
    const { registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    vi.mocked(store.outbox.claimNext).mockResolvedValueOnce(outboxClaim).mockResolvedValue(null);
    const worker = createWorkflowRuntimeWorker({
      deliverNotification: vi.fn(async () => {
        throw new Error('delivery refused token=private-listener-detail');
      }),
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });

    await worker.start();
    await vi.waitFor(() => expect(store.outbox.recordFailure).toHaveBeenCalledOnce());

    expect(store.outbox.markDelivered).not.toHaveBeenCalled();
    expect(store.outbox.recordFailure).toHaveBeenCalledWith({
      claim: outboxClaim,
      failure: {
        code: 'notification_delivery_failed',
        details: {
          diagnostic: { originalMessage: 'delivery refused token=[REDACTED]', type: 'Error' },
        },
        kind: 'operational',
        message: 'The durable notification could not be delivered.',
      },
      retryDelayMs: POLL_INTERVAL_MS,
    });
    expect(JSON.stringify(vi.mocked(store.outbox.recordFailure).mock.calls)).not.toContain(
      'private-listener-detail'
    );
    await worker.stop();
  });

  test('retries a permanently invalid notification without acknowledging delivery', async () => {
    const { registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    vi.mocked(store.outbox.claimNext).mockResolvedValueOnce(outboxClaim).mockResolvedValue(null);
    const failure = failPermanently({
      code: 'notification_unsupported',
      message: 'The durable workflow notification is not supported.',
    });
    const worker = createWorkflowRuntimeWorker({
      deliverNotification: vi.fn(async () => {
        throw failure;
      }),
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });

    await worker.start();
    await vi.waitFor(() => expect(store.outbox.recordFailure).toHaveBeenCalledOnce());

    expect(store.outbox.recordFailure).toHaveBeenCalledWith({
      claim: outboxClaim,
      failure: failure.failure,
      retryDelayMs: POLL_INTERVAL_MS,
    });
    expect(store.outbox.markDelivered).not.toHaveBeenCalled();
    await worker.stop();
  });

  test('drains one work class until PostgreSQL reports no more eligible rows', async () => {
    const { registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    vi.mocked(store.waits.expireNext)
      .mockResolvedValueOnce({ nodeInstanceId: 'first', runId: 'run', waitId: 'wait-1' })
      .mockResolvedValueOnce({ nodeInstanceId: 'second', runId: 'run', waitId: 'wait-2' })
      .mockResolvedValue(null);
    const wakeSource = new FakeWakeSource();
    const worker = createWorkflowRuntimeWorker({
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource,
      workerId: 'worker-1',
    });

    await worker.start();
    await settleDrains();

    expect(store.waits.expireNext).toHaveBeenCalledTimes(3);
    await worker.stop();
  });

  test('runs claimed steps concurrently up to the configured technical capacity', async () => {
    let releaseSteps!: () => void;
    const released = new Promise<void>(resolve => {
      releaseSteps = resolve;
    });
    const startedInputs: string[] = [];
    const { definition, registry } = registerStepWorkflow(async text => {
      startedInputs.push(text);
      await released;
      return text;
    });
    const store = makeStore();
    vi.mocked(store.steps.claimNext)
      .mockResolvedValueOnce(
        makeClaim(definition, 'worker-1', {
          input: { text: 'first' },
          runId: '11111111-1111-4111-8111-111111111111',
        })
      )
      .mockResolvedValueOnce(
        makeClaim(definition, 'worker-1', {
          input: { text: 'second' },
          runId: '33333333-3333-4333-8333-333333333333',
        })
      )
      .mockResolvedValue(null);
    const worker = createWorkflowRuntimeWorker({
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      stepConcurrency: 2,
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });

    await worker.start();
    try {
      await vi.waitFor(() => expect(startedInputs).toEqual(['first', 'second']), { timeout: 200 });
    } finally {
      releaseSteps();
      await worker.stop();
    }

    expect(store.checkpointStep).toHaveBeenCalledTimes(2);
  });

  test('can start narration while optional visuals occupy the other worker slots', async () => {
    let finishVisual = () => {};
    const drawn = new Promise<void>(resolve => {
      finishVisual = resolve;
    });
    const started: string[] = [];
    const { definition, registry } = registerStepWorkflow(async text => {
      started.push(text);
      if (text.startsWith('visual')) await drawn;
      return text;
    });
    const store = makeStore();
    const wakeSource = new FakeWakeSource();
    const queued = ['visual 1', 'visual 2'];
    vi.mocked(store.steps.claimNext).mockImplementation(async options => {
      const skipVisual = options.playbackPreparation === 'skip-visuals';
      const index = queued.findIndex(text => !skipVisual || !text.startsWith('visual'));
      if (index < 0) return null;
      const [text] = queued.splice(index, 1);
      return makeClaim(definition, 'worker-1', { input: { text }, runId: crypto.randomUUID() });
    });
    const worker = createWorkflowRuntimeWorker({
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      stepConcurrency: 2,
      store,
      wakeSource,
      workerId: 'worker-1',
    });
    await worker.start();
    try {
      await vi.waitFor(() => expect(started).toContain('visual 1'));
      queued.push('narration');
      wakeSource.emit('step');
      await vi.waitFor(() => expect(started).toContain('narration'));
      expect(started).toEqual(['visual 1', 'narration']);
    } finally {
      finishVisual();
      await worker.stop();
    }
  });

  test('a single worker slot takes queued narration first, then resumes eligibility order', async () => {
    const started: string[] = [];
    const { definition, registry } = registerStepWorkflow(async text => {
      started.push(text);
      return text;
    });
    const store = makeStore();
    const queued = ['visual', 'unrelated', 'narration'];
    vi.mocked(store.steps.claimNext).mockImplementation(async options => {
      if (!queued.length) return null;
      const narration = queued.indexOf('narration');
      const index =
        options.playbackPreparation === 'narration-first' && narration >= 0 ? narration : 0;
      const [text] = queued.splice(index, 1);
      return makeClaim(definition, 'worker-1', { input: { text }, runId: crypto.randomUUID() });
    });
    const worker = createWorkflowRuntimeWorker({
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      stepConcurrency: 1,
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });
    await worker.start();
    try {
      await vi.waitFor(() => expect(started).toHaveLength(3));
      expect(started).toEqual(['narration', 'visual', 'unrelated']);
    } finally {
      await worker.stop();
    }
  });

  test('claims new work as soon as one concurrency slot becomes free', async () => {
    let releaseSlowStep!: () => void;
    const slowStep = new Promise<void>(resolve => {
      releaseSlowStep = resolve;
    });
    const startedInputs: string[] = [];
    let runningCount = 0;
    let maximumRunningCount = 0;
    const { definition, registry } = registerStepWorkflow(async text => {
      startedInputs.push(text);
      runningCount += 1;
      maximumRunningCount = Math.max(maximumRunningCount, runningCount);
      if (text === 'slow') await slowStep;
      runningCount -= 1;
      return text;
    });
    const store = makeStore();
    const inputs = ['slow', 'short-1', 'short-2', 'short-3', 'next'];
    for (const [index, text] of inputs.entries()) {
      vi.mocked(store.steps.claimNext).mockResolvedValueOnce(
        makeClaim(definition, 'worker-1', {
          input: { text },
          runId: `${String(index + 1).padStart(8, '0')}-1111-4111-8111-111111111111`,
        })
      );
    }
    vi.mocked(store.steps.claimNext).mockResolvedValue(null);
    const worker = createWorkflowRuntimeWorker({
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      stepConcurrency: 4,
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });

    await worker.start();
    try {
      await vi.waitFor(() => expect(startedInputs).toContain('next'), { timeout: 200 });
      expect(startedInputs[0]).toBe('slow');
      expect(maximumRunningCount).toBeLessThanOrEqual(4);
    } finally {
      releaseSlowStep();
      await worker.stop();
    }
  });

  test('claims a newly queued step when a wake arrives and capacity is free', async () => {
    vi.useFakeTimers();
    let releaseSlowStep!: () => void;
    const slowStep = new Promise<void>(resolve => {
      releaseSlowStep = resolve;
    });
    const started: string[] = [];
    const { definition, registry } = registerStepWorkflow(async text => {
      started.push(text);
      if (text === 'slow') await slowStep;
      return text;
    });
    const store = makeStore();
    const claimNext = vi.mocked(store.steps.claimNext);
    claimNext
      .mockResolvedValueOnce(makeClaim(definition, 'worker-1', { input: { text: 'slow' } }))
      .mockResolvedValue(null);
    const wakeSource = new FakeWakeSource();
    const worker = createWorkflowRuntimeWorker({
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      stepConcurrency: 2,
      store,
      wakeSource,
      workerId: 'worker-1',
    });

    await worker.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(started).toEqual(['slow']);
      claimNext.mockResolvedValueOnce(
        makeClaim(definition, 'worker-1', {
          input: { text: 'new' },
          runId: '00000002-1111-4111-8111-111111111111',
        })
      );
      wakeSource.emit('step');
      await vi.advanceTimersByTimeAsync(0);
      expect(started).toEqual(['slow', 'new']);
    } finally {
      releaseSlowStep();
      await worker.stop();
    }
  });

  test('does not refill capacity after stop while a claim is in flight', async () => {
    let resolveClaim!: (claim: WorkflowStepClaim) => void;
    const pendingClaim = new Promise<WorkflowStepClaim>(resolve => {
      resolveClaim = resolve;
    });
    const { definition, registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    vi.mocked(store.steps.claimNext)
      .mockImplementationOnce(() => pendingClaim)
      .mockResolvedValue(null);
    const worker = createWorkflowRuntimeWorker({
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      stepConcurrency: 4,
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });

    await worker.start();
    await vi.waitFor(() => expect(store.steps.claimNext).toHaveBeenCalledOnce());
    const stopped = worker.stop();
    resolveClaim(makeClaim(definition, 'worker-1'));
    await stopped;

    expect(store.steps.claimNext).toHaveBeenCalledOnce();
    expect(store.checkpointStep).toHaveBeenCalledOnce();
  });

  test('drains terminal staged assets, object cleanup, and project-deletion tombstones', async () => {
    const { registry } = registerStepWorkflow(async text => text);
    const assetCleanup = makeAssetCleanup();
    vi.mocked(assetCleanup.queueNextTerminalRunAssets)
      .mockResolvedValueOnce(2)
      .mockResolvedValue(0);
    vi.mocked(assetCleanup.claimNextCleanup)
      .mockResolvedValueOnce({
        byteSize: 12,
        fencingToken: 1,
        hash: 'a'.repeat(64),
        id: 'b'.repeat(64),
        mediaType: 'image/png',
        objectPath: 'asset/object',
        workerId: 'worker-1',
      })
      .mockResolvedValue(null);
    vi.mocked(assetCleanup.claimNextQueuedObject)
      .mockResolvedValueOnce({
        fencingToken: 2,
        objectPath: 'deleted-project/object',
        workerId: 'worker-1',
      })
      .mockResolvedValue(null);
    const worker = createWorkflowRuntimeWorker({
      assetCleanup,
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store: makeStore(),
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });

    await worker.start();
    await settleDrains();

    await vi.waitFor(() =>
      expect(assetCleanup.queueNextTerminalRunAssets).toHaveBeenCalledTimes(4)
    );
    expect(assetCleanup.cleanup).toHaveBeenCalledOnce();
    expect(assetCleanup.cleanupQueuedObject).toHaveBeenCalledWith({
      fencingToken: 2,
      objectPath: 'deleted-project/object',
      workerId: 'worker-1',
    });
    await worker.stop();
  });

  test('stops the asset drain after a retryable Storage failure', async () => {
    const { registry } = registerStepWorkflow(async text => text);
    const assetCleanup = makeAssetCleanup();
    vi.mocked(assetCleanup.claimNextCleanup).mockResolvedValue({
      byteSize: 12,
      fencingToken: 1,
      hash: 'a'.repeat(64),
      id: 'b'.repeat(64),
      mediaType: 'image/png',
      objectPath: 'asset/object',
      workerId: 'worker-1',
    });
    vi.mocked(assetCleanup.cleanup).mockResolvedValue({ status: 'retrying' });
    const worker = createWorkflowRuntimeWorker({
      assetCleanup,
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store: makeStore(),
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });

    await worker.start();
    await settleDrains();

    expect(assetCleanup.claimNextCleanup).toHaveBeenCalledOnce();
    expect(assetCleanup.claimNextQueuedObject).not.toHaveBeenCalled();
    await worker.stop();
  });

  test('stays idle until the safety reconciliation when a notification is lost', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async (text: string) => text.toUpperCase());
    const { definition, registry } = registerStepWorkflow(run);
    const store = makeStore();
    let eligible = false;
    vi.mocked(store.steps.claimNext).mockImplementation(async ({ workerId }) => {
      if (!eligible) return null;
      eligible = false;
      return makeClaim(definition, workerId);
    });
    const worker = createWorkflowRuntimeWorker({
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });

    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).not.toHaveBeenCalled();
    vi.mocked(store.steps.claimNext).mockClear();

    eligible = true;
    await vi.advanceTimersByTimeAsync(DEFAULT_WORKFLOW_LEASE_MS - 1);
    expect(store.steps.claimNext).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(run).toHaveBeenCalledOnce();
    expect(store.checkpointStep).toHaveBeenCalledOnce();
    await worker.stop();
  });

  test('publishes transient events only after their authoritative step checkpoint', async () => {
    const { definition, registry } = registerStepWorkflow(async text => text.toUpperCase());
    const store = makeStore();
    const claim = makeClaim(definition, 'worker-1');
    vi.mocked(store.steps.claimNext).mockResolvedValueOnce(claim).mockResolvedValue(null);
    vi.mocked(store.checkpointStep).mockResolvedValue({
      status: 'checkpointed',
      transientEvents: [
        { eventType: 'lesson.progress', payload: { stage: 'ready' }, schemaVersion: 1 },
      ],
    });
    const publishTransientEvent = vi.fn();
    const worker = createWorkflowRuntimeWorker({
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      publishTransientEvent,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });

    await worker.start();
    await vi.waitFor(() => expect(publishTransientEvent).toHaveBeenCalledOnce());

    expect(store.checkpointStep.mock.invocationCallOrder[0]).toBeLessThan(
      publishTransientEvent.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
    expect(publishTransientEvent).toHaveBeenCalledWith({
      eventType: 'lesson.progress',
      payload: { stage: 'ready' },
      runId: claim.runId,
      schemaVersion: 1,
      workflowId: definition.id,
    });
    await worker.stop();
  });

  test('publishes transient events produced by a terminal step failure', async () => {
    const { definition, registry } = registerStepWorkflow(async () => {
      throw failPermanently({ code: 'rejected', message: 'Rejected.' });
    });
    const store = makeStore();
    const claim = makeClaim(definition, 'worker-1');
    vi.mocked(store.steps.claimNext).mockResolvedValueOnce(claim).mockResolvedValue(null);
    vi.mocked(store.steps.recordFailure).mockResolvedValue({
      status: 'failed',
      transientEvents: [
        { eventType: 'lesson.failed', payload: { code: 'rejected' }, schemaVersion: 1 },
      ],
    });
    const publishTransientEvent = vi.fn();
    const worker = createWorkflowRuntimeWorker({
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      publishTransientEvent,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });

    await worker.start();
    await vi.waitFor(() => expect(publishTransientEvent).toHaveBeenCalledOnce());

    expect(publishTransientEvent).toHaveBeenCalledWith({
      eventType: 'lesson.failed',
      payload: { code: 'rejected' },
      runId: claim.runId,
      schemaVersion: 1,
      workflowId: definition.id,
    });
    await worker.stop();
  });

  test('publishes transient events produced while recovering an expired step', async () => {
    const { registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    vi.mocked(store.steps.recoverNextExpired)
      .mockResolvedValueOnce({
        nodeInstanceId: 'work',
        outcome: 'completed',
        runId: 'run-1',
        transientEvents: [
          { eventType: 'lesson.recovered', payload: { recovered: true }, schemaVersion: 1 },
        ],
        workflowId: 'runtime-worker',
      })
      .mockResolvedValue(null);
    const publishTransientEvent = vi.fn();
    const worker = createWorkflowRuntimeWorker({
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      publishTransientEvent,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource: new FakeWakeSource(),
      workerId: 'worker-1',
    });

    await worker.start();
    await vi.waitFor(() => expect(publishTransientEvent).toHaveBeenCalledOnce());

    expect(publishTransientEvent).toHaveBeenCalledWith({
      eventType: 'lesson.recovered',
      payload: { recovered: true },
      runId: 'run-1',
      schemaVersion: 1,
      workflowId: 'runtime-worker',
    });
    await worker.stop();
  });

  test('isolates loop errors, sanitizes the callback and waits for a future wake before retrying', async () => {
    const { registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    vi.mocked(store.steps.claimNext).mockRejectedValue(
      new Error('database refused token=private-database-detail')
    );
    vi.mocked(store.waits.expireNext)
      .mockResolvedValueOnce({ nodeInstanceId: 'work', runId: 'run', waitId: 'wait' })
      .mockResolvedValue(null);
    const errors: WorkflowRuntimeLoopError[] = [];
    const logEvents: WorkflowLogEvent[] = [];
    const wakeSource = new FakeWakeSource();
    const worker = createWorkflowRuntimeWorker({
      logger: { log: event => logEvents.push(event) },
      onLoopError: error => errors.push(error),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource,
      workerId: 'worker-1',
    });

    await worker.start();
    await settleDrains();

    expect(store.steps.claimNext).toHaveBeenCalledOnce();
    expect(store.waits.expireNext).toHaveBeenCalledTimes(2);
    expect(errors).toEqual([
      {
        code: 'workflow_runtime_loop_failed',
        loop: 'step',
        message: 'A workflow runtime loop failed.',
      },
    ]);
    expect(JSON.stringify(errors)).not.toContain('private-database-detail');
    expect(logEvents).toEqual([
      {
        action: 'loop-failed',
        event: 'workflow.runtime',
        failureCode: 'workflow_runtime_loop_failed',
        failureDiagnostic: { originalMessage: 'database refused token=[REDACTED]', type: 'Error' },
        level: 'error',
        loop: 'step',
      },
    ]);
    expect(JSON.stringify(logEvents)).not.toContain('private-database-detail');

    wakeSource.emit('step');
    await settleDrains();
    expect(store.steps.claimNext).toHaveBeenCalledTimes(2);
    await worker.stop();
  });

  test('starts and stops idempotently and ignores wakes after stop', async () => {
    const { registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    const wakeSource = new FakeWakeSource();
    const worker = createWorkflowRuntimeWorker({
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource,
      workerId: 'worker-1',
    });

    await Promise.all([worker.start(), worker.start()]);
    await settleDrains();
    await Promise.all([worker.stop(), worker.stop()]);
    const claimsAfterStop = vi.mocked(store.steps.claimNext).mock.calls.length;
    wakeSource.emit('all');
    await settleDrains();

    expect(wakeSource.subscribe).toHaveBeenCalledOnce();
    expect(store.steps.claimNext).toHaveBeenCalledTimes(claimsAfterStop);
  });

  test('does not subscribe or claim work when definition reconciliation fails at startup', async () => {
    const { registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    const wakeSource = new FakeWakeSource();
    const worker = createWorkflowRuntimeWorker({
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: async () => {
        throw new Error('reconciliation failed');
      },
      registry,
      services: {},
      store,
      wakeSource,
      workerId: 'worker-1',
    });

    await expect(worker.start()).rejects.toThrow('reconciliation failed');

    expect(wakeSource.subscribe).not.toHaveBeenCalled();
    expect(store.steps.claimNext).not.toHaveBeenCalled();
  });

  test('retains a failed wake subscription teardown so stop can retry it', async () => {
    const { registry } = registerStepWorkflow(async text => text);
    const store = makeStore();
    const unsubscribe = vi
      .fn()
      .mockRejectedValueOnce(new Error('unsubscribe failed'))
      .mockResolvedValueOnce(undefined);
    const wakeSource: WorkflowRuntimeWakeSource = {
      subscribe: vi.fn(async () => ({ unsubscribe })),
    };
    const worker = createWorkflowRuntimeWorker({
      onLoopError: vi.fn(),
      pollIntervalMs: POLL_INTERVAL_MS,
      reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
      registry,
      services: {},
      store,
      wakeSource,
      workerId: 'worker-1',
    });

    await worker.start();
    await settleDrains();
    await expect(worker.stop()).rejects.toThrow('unsubscribe failed');
    await expect(worker.stop()).resolves.toBeUndefined();

    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });
});

test.each([
  ['step', 'scheduled', 'console'],
  ['undo', 'scheduled', 'console'],
  ['step', 'initial', 'console'],
  ['undo', 'initial', 'console'],
  ['step', 'scheduled', 'configured'],
  ['undo', 'scheduled', 'configured'],
  ['step', 'initial', 'configured'],
  ['undo', 'initial', 'configured'],
] as const)('exposes a %s %s heartbeat exception through the %s logger', async (operation, timing, collector) => {
  vi.useFakeTimers();
  const output = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const collected: WorkflowLogEvent[] = [];
  const logger =
    collector === 'configured'
      ? {
          log: (event: WorkflowLogEvent) => {
            collected.push(event);
          },
        }
      : undefined;
  const execute = vi.fn(async () => new Promise<never>(() => {}));
  const registry = createWorkflowRegistry();
  const definition = registry.register({
    current: workflow({
      compatibilityId: 'test-v1',
      configSchema: WorkflowExecutionDefaultsSchema,
      executionDefaults: { maxAttempts: 3, timeoutMs: DEFAULT_WORKFLOW_LEASE_MS },
      id: 'heartbeat-diagnostics',
      inputSchema: Text,
      outputSchema: Text,
      root: step({
        id: 'work',
        inputSchema: Text,
        outputSchema: Text,
        run: execute,
        undo: execute,
      }),
    }),
  }).current;
  const claim = makeClaim(definition, 'worker-1');
  const store = makeStore();
  const heartbeat = operation === 'step' ? store.steps.heartbeat : store.undo.heartbeat;
  if (timing === 'scheduled') {
    vi.mocked(heartbeat).mockResolvedValueOnce({
      status: 'renewed',
      leaseExpiresAt: claim.leaseExpiresAt,
    });
  }
  vi.mocked(heartbeat).mockRejectedValue(
    Object.assign(new Error('private prompt password=hidden'), { code: 'ECONNRESET' })
  );
  if (operation === 'step') vi.mocked(store.steps.claimNext).mockResolvedValueOnce(claim);
  else
    vi.mocked(store.undo.claimNext).mockResolvedValueOnce({
      ...claim,
      output: { text: 'private output' },
    });
  const onLoopError = vi.fn();
  const worker = createWorkflowRuntimeWorker({
    onLoopError,
    pollIntervalMs: DEFAULT_WORKFLOW_LEASE_MS,
    reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
    registry,
    services: {},
    store,
    wakeSource: new FakeWakeSource(),
    workerId: claim.workerId,
    logger,
  });
  try {
    await worker.start();
    await vi.advanceTimersByTimeAsync(DEFAULT_WORKFLOW_HEARTBEAT_INTERVAL_MS);
    await worker.stop();
    expect(output).toHaveBeenCalledTimes(logger ? 0 : 1);
    const events = logger
      ? collected
      : output.mock.calls.map(([message]) => JSON.parse(message as string));
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event).toMatchObject({
      action: 'heartbeat-failed',
      event: 'workflow.attempt',
      level: 'error',
      failureCode: 'workflow_heartbeat_failed',
      failureKind: 'operational',
      failureDiagnostic: { type: 'Error', code: 'ECONNRESET' },
      operation,
      runId: claim.runId,
      workflowId: definition.id,
      attemptNumber: claim.attemptNumber,
      fencingToken: claim.fencingToken,
      nodeInstanceIdDigest: expect.stringMatching(/^sha256:/u),
      workerIdDigest: expect.stringMatching(/^sha256:/u),
    });
    expect(JSON.stringify(event)).not.toContain('private');
    expect(JSON.stringify(event)).not.toContain('hidden');
    expect(store.checkpointStep).not.toHaveBeenCalled();
    expect(store.steps.recordFailure).not.toHaveBeenCalled();
    expect(store.cancellation.releaseClaim).not.toHaveBeenCalled();
    expect(store.undo.complete).not.toHaveBeenCalled();
    expect(store.undo.recordFailure).not.toHaveBeenCalled();
    expect(onLoopError).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(timing === 'initial' ? 0 : 1);
  } finally {
    await worker.stop();
    output.mockRestore();
  }
});

test.each([
  ['step', 'console'],
  ['undo', 'console'],
  ['step', 'configured'],
  ['undo', 'configured'],
] as const)('logs a late %s heartbeat exception through the %s logger', async (operation, collector) => {
  vi.useFakeTimers();
  const output = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const collected: WorkflowLogEvent[] = [];
  const logger =
    collector === 'configured'
      ? {
          log: (event: WorkflowLogEvent) => {
            collected.push(event);
          },
        }
      : undefined;
  let complete!: () => void;
  const completion = new Promise<void>(resolve => {
    complete = resolve;
  });
  let rejectHeartbeat!: (error: Error) => void;
  const heartbeat = new Promise<never>((_resolve, reject) => {
    rejectHeartbeat = reject;
  });
  const registry = createWorkflowRegistry();
  const definition = registry.register({
    current: workflow({
      compatibilityId: 'test-v1',
      configSchema: WorkflowExecutionDefaultsSchema,
      executionDefaults: { maxAttempts: 3, timeoutMs: DEFAULT_WORKFLOW_LEASE_MS },
      id: 'heartbeat-completion',
      inputSchema: Text,
      outputSchema: Text,
      root: step({
        id: 'work',
        inputSchema: Text,
        outputSchema: Text,
        run: async ({ input }) => input,
        undo: async () => undefined,
      }),
    }),
  }).current;
  const claim = makeClaim(definition, 'worker-1');
  const store = makeStore();
  const check = operation === 'step' ? store.steps.heartbeat : store.undo.heartbeat;
  vi.mocked(check)
    .mockResolvedValueOnce({ status: 'renewed', leaseExpiresAt: claim.leaseExpiresAt })
    .mockImplementationOnce(() => heartbeat);
  vi.mocked(store.checkpointStep).mockImplementation(async () => {
    await completion;
    return { status: 'checkpointed', transientEvents: [] };
  });
  vi.mocked(store.undo.complete).mockImplementation(async () => {
    await completion;
    return { cleanupStatus: 'completed' };
  });
  if (operation === 'step') vi.mocked(store.steps.claimNext).mockResolvedValueOnce(claim);
  else vi.mocked(store.undo.claimNext).mockResolvedValueOnce({ ...claim, output: claim.input });
  const onLoopError = vi.fn();
  const worker = createWorkflowRuntimeWorker({
    onLoopError,
    pollIntervalMs: DEFAULT_WORKFLOW_LEASE_MS,
    reconcileUnavailableDefinitions: reconcileAvailableDefinitions,
    registry,
    services: {},
    store,
    wakeSource: new FakeWakeSource(),
    workerId: claim.workerId,
    logger,
  });
  try {
    await worker.start();
    await vi.advanceTimersByTimeAsync(DEFAULT_WORKFLOW_HEARTBEAT_INTERVAL_MS);
    complete();
    await vi.advanceTimersByTimeAsync(0);
    rejectHeartbeat(
      Object.assign(new Error('private prompt password=hidden'), { code: 'ECONNRESET' })
    );
    await vi.advanceTimersByTimeAsync(0);
    await worker.stop();
    expect(output).toHaveBeenCalledTimes(logger ? 0 : 1);
    const events = logger
      ? collected
      : output.mock.calls.map(([message]) => JSON.parse(message as string));
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event).toMatchObject({
      action: 'heartbeat-failed',
      event: 'workflow.attempt',
      operation,
      failureDiagnostic: { type: 'Error', code: 'ECONNRESET' },
      runId: claim.runId,
    });
    expect(JSON.stringify(event)).not.toContain('private');
    expect(JSON.stringify(event)).not.toContain('hidden');
    expect(
      operation === 'step' ? store.checkpointStep : store.undo.complete
    ).toHaveBeenCalledOnce();
    expect(store.steps.recordFailure).not.toHaveBeenCalled();
    expect(store.undo.recordFailure).not.toHaveBeenCalled();
    expect(store.cancellation.releaseClaim).not.toHaveBeenCalled();
    expect(onLoopError).not.toHaveBeenCalled();
  } finally {
    await worker.stop();
    output.mockRestore();
  }
});
