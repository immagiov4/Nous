import type { TransactionSql } from 'postgres';
import * as z from 'zod';
import {
  firstSanitizedZodIssue,
  formatValidationPath,
  type SanitizedZodIssue,
} from '../../utils/zodDiagnostics.js';
import { createModelCallObserver } from '../diagnostics/modelCallDiagnostics.js';
import {
  runWithWorkflowAttemptMetering,
  type WorkflowAiUsageRecord,
} from '../diagnostics/workflowAiMetering.js';
import { toWorkflowErrorDiagnostic } from '../diagnostics/workflowErrorDiagnostics.js';
import {
  WorkflowCancellationRequestedError,
  WorkflowLeaseLostError,
} from '../diagnostics/workflowErrors.js';
import {
  emitWorkflowHeartbeatFailure,
  type WorkflowLogger,
} from '../diagnostics/workflowObservability.js';
import {
  createWorkflowSubstageDiagnostics,
  type PlaybackAttemptObservation,
} from '../diagnostics/workflowSubstageDiagnostics.js';
import type { WorkflowCheckpointResult } from '../persistence/postgresWorkflowCheckpoint.js';
import type { RecordWorkflowProviderResultInput } from '../persistence/postgresWorkflowProviderEffectStore.js';
import type {
  WorkflowHeartbeatResult,
  WorkflowStepFailureResult,
} from '../persistence/postgresWorkflowStepStore.js';
import { snapshotImmutableJson } from '../shared/jsonSnapshot.js';
import type {
  ErasedRegisteredWorkflow,
  JsonValue,
  StepCommitContext,
  StepExecutionContext,
  StepFailure,
  WorkflowProviderEffectExecutor,
  WorkflowStepClaim,
} from '../shared/types.js';
import { toStepFailure } from './retryPolicy.js';
import { executeWorkflowCheckpointWithRetry } from './workflowCheckpointRetry.js';
import {
  type AbortableOperationResult,
  checkWorkflowHeartbeat,
  DEFAULT_WORKFLOW_HEARTBEAT_INTERVAL_MS,
  DEFAULT_WORKFLOW_LEASE_MS,
  raceOperationWithAbort,
  startWorkflowAttemptMonitor,
  type WorkflowAttemptInterruption,
  type WorkflowAttemptMonitor,
  type WorkflowHeartbeatFailure,
} from './workflowStepAttempt.js';
import {
  type ResolvedWorkflowStep,
  resolveWorkflowStepClaim,
  type WorkflowDefinitionResolver,
  type WorkflowStepResolution,
  workflowStepIdempotencyKey,
} from './workflowStepResolution.js';

export {
  DEFAULT_WORKFLOW_HEARTBEAT_INTERVAL_MS,
  DEFAULT_WORKFLOW_LEASE_MS,
} from './workflowStepAttempt.js';

export interface WorkflowStepRunnerStore {
  checkpointStep(input: {
    claim: WorkflowStepClaim;
    commit?: (transaction: TransactionSql) => Promise<void>;
    definition: ErasedRegisteredWorkflow;
    output: unknown;
    readPlaybackObservation?: () => PlaybackAttemptObservation | undefined;
  }): Promise<WorkflowCheckpointResult>;
  cancellation: {
    releaseClaim(claim: WorkflowStepClaim): Promise<void>;
  };
  recordAiUsage(usage: WorkflowAiUsageRecord): Promise<void>;
  playbackObservations?: {
    recordAttempt(claim: WorkflowStepClaim, observation: PlaybackAttemptObservation): Promise<void>;
  };
  providerEffects: {
    getResult(
      input: Omit<RecordWorkflowProviderResultInput, 'output'>
    ): Promise<JsonValue | undefined>;
    recordResult(input: RecordWorkflowProviderResultInput): Promise<JsonValue>;
  };
  steps: {
    heartbeat(input: {
      claim: WorkflowStepClaim;
      leaseMs: number;
    }): Promise<WorkflowHeartbeatResult>;
    recordDefinitionUnavailable(input: {
      claim: WorkflowStepClaim;
      failure: StepFailure;
    }): Promise<unknown>;
    recordFailure(input: {
      aiUsage?: readonly WorkflowAiUsageRecord[];
      claim: WorkflowStepClaim;
      definition: ErasedRegisteredWorkflow;
      failure: StepFailure;
    }): Promise<WorkflowStepFailureResult>;
  };
}

export interface WorkflowStepRunnerInput<Services> {
  claim: WorkflowStepClaim;
  heartbeatIntervalMs?: number;
  logger?: WorkflowLogger;
  leaseMs?: number;
  registry: WorkflowDefinitionResolver;
  services: Services;
  store: WorkflowStepRunnerStore;
}

export type WorkflowStepRunnerResult =
  | WorkflowCheckpointResult
  | WorkflowHeartbeatFailure
  | {
      failure: StepFailure;
      status: 'failure-recorded';
      transientEvents: readonly import('../persistence/materialization.js').MaterializedWorkflowEvent[];
    }
  | { status: 'cancelled' | 'lease-lost' };

const timeoutFailure = (cause: unknown): StepFailure => ({
  code: 'workflow_step_timeout',
  details: { diagnostic: toWorkflowErrorDiagnostic(cause) },
  kind: 'operational',
  message: 'The workflow step exceeded its execution timeout.',
});

const INVALID_OUTPUT_FEEDBACK = 'Return an output that matches the declared schema.';

const invalidOutputFailure = (output: InvalidStepOutput): StepFailure => ({
  code: 'workflow_step_output_invalid',
  ...(output.issue
    ? {
        details: {
          validationIssue: { code: output.issue.code, path: [...output.issue.path] },
        },
        feedback: `${INVALID_OUTPUT_FEEDBACK} Correct ${formatValidationPath(output.issue.path)} (${output.issue.code}).`,
      }
    : { feedback: INVALID_OUTPUT_FEEDBACK }),
  ...(output.reason === 'serialization' && { details: { reason: 'output_serialization_failed' } }),
  kind: 'corrective',
  message: 'The workflow step returned an invalid output.',
});

const checkpointFailure = (error: unknown): StepFailure => ({
  code: 'workflow_step_checkpoint_failed',
  details: { diagnostic: toWorkflowErrorDiagnostic(error) },
  kind: 'permanent',
  message: 'The workflow step output could not be committed.',
});

async function finishInterruptedClaim(
  store: WorkflowStepRunnerStore,
  claim: WorkflowStepClaim,
  interruption: Exclude<WorkflowAttemptInterruption, null>,
  logger?: WorkflowLogger
): Promise<WorkflowStepRunnerResult> {
  if (typeof interruption === 'object') {
    emitWorkflowHeartbeatFailure(claim, 'step', interruption.diagnostic, logger);
    return interruption;
  }
  if (interruption === 'lost') return { status: 'lease-lost' };
  try {
    await store.cancellation.releaseClaim(claim);
    return { status: 'cancelled' };
  } catch (error) {
    if (error instanceof WorkflowLeaseLostError) return { status: 'lease-lost' };
    throw error;
  }
}

const recordFailure = async (input: {
  aiUsage?: readonly WorkflowAiUsageRecord[];
  claim: WorkflowStepClaim;
  definition: ErasedRegisteredWorkflow;
  failure: StepFailure;
  store: WorkflowStepRunnerStore;
}): Promise<WorkflowStepRunnerResult> => {
  try {
    const result = await input.store.steps.recordFailure({
      ...(input.aiUsage?.length ? { aiUsage: input.aiUsage } : {}),
      claim: input.claim,
      definition: input.definition,
      failure: input.failure,
    });
    return {
      failure: input.failure,
      status: 'failure-recorded',
      transientEvents: result.status === 'failed' ? result.transientEvents : [],
    };
  } catch (error) {
    if (error instanceof WorkflowLeaseLostError) return { status: 'lease-lost' };
    if (error instanceof WorkflowCancellationRequestedError) {
      return finishInterruptedClaim(input.store, input.claim, 'cancelled');
    }
    throw error;
  }
};

const recordUnavailableDefinition = async (
  store: WorkflowStepRunnerStore,
  claim: WorkflowStepClaim,
  failure: StepFailure
): Promise<WorkflowStepRunnerResult> => {
  try {
    await store.steps.recordDefinitionUnavailable({ claim, failure });
    return { failure, status: 'failure-recorded', transientEvents: [] };
  } catch (error) {
    if (error instanceof WorkflowLeaseLostError) return { status: 'lease-lost' };
    if (error instanceof WorkflowCancellationRequestedError) {
      return finishInterruptedClaim(store, claim, 'cancelled');
    }
    throw error;
  }
};

const stopForInterruption = async (
  store: WorkflowStepRunnerStore,
  claim: WorkflowStepClaim,
  monitor: WorkflowAttemptMonitor,
  logger?: WorkflowLogger
): Promise<WorkflowStepRunnerResult | null> => {
  const interruption = await monitor.stop();
  return interruption ? finishInterruptedClaim(store, claim, interruption, logger) : null;
};

const recordResolutionFailure = (
  store: WorkflowStepRunnerStore,
  claim: WorkflowStepClaim,
  resolution: Extract<WorkflowStepResolution, { resolved: false }>
): Promise<WorkflowStepRunnerResult> =>
  resolution.registeredDefinition
    ? recordFailure({
        claim,
        definition: resolution.registeredDefinition,
        failure: resolution.failure,
        store,
      })
    : recordUnavailableDefinition(store, claim, resolution.failure);

interface WorkflowStepAttemptResult {
  diagnostics: ReturnType<typeof createWorkflowSubstageDiagnostics>;
  controller: AbortController;
  monitor: WorkflowAttemptMonitor;
  pendingAiUsage: WorkflowAiUsageRecord[];
  runResult: AbortableOperationResult<unknown>;
  timedOut: boolean;
}

type InvalidStepOutput =
  | { issue?: SanitizedZodIssue; reason: 'schema'; valid: false }
  | { issue?: never; reason: 'serialization'; valid: false };

type ParsedStepOutput = { output: JsonValue; valid: true } | InvalidStepOutput;

const parseStepOutput = (resolved: ResolvedWorkflowStep, value: unknown): ParsedStepOutput => {
  let parsed: unknown;
  try {
    parsed = resolved.step.outputSchema.parse(value);
  } catch (error) {
    return error instanceof z.ZodError
      ? { issue: firstSanitizedZodIssue(error), reason: 'schema', valid: false }
      : { reason: 'schema', valid: false };
  }
  try {
    return { output: snapshotImmutableJson(parsed) as JsonValue, valid: true };
  } catch {
    return { reason: 'serialization', valid: false };
  }
};

const persistProviderResult = async (input: {
  claim: WorkflowStepClaim;
  leaseMs: number;
  pendingAiUsage: WorkflowAiUsageRecord[];
  resolved: ResolvedWorkflowStep;
  store: WorkflowStepRunnerStore;
  value: unknown;
}): Promise<unknown> => {
  if (input.resolved.step.externalEffect !== 'provider') return input.value;
  const parsed = parseStepOutput(input.resolved, input.value);
  if (!parsed.valid) return input.value;
  const aiUsage = [...input.pendingAiUsage];
  const authoritative = await executeWorkflowCheckpointWithRetry(
    () =>
      input.store.providerEffects.recordResult({
        aiUsage,
        idempotencyKey: workflowStepIdempotencyKey(input.claim),
        nodeInstanceId: input.claim.nodeInstanceId,
        output: parsed.output,
        runId: input.claim.runId,
      }),
    AbortSignal.timeout(input.leaseMs)
  );
  input.pendingAiUsage.splice(0, aiUsage.length);
  return authoritative;
};

const readProviderResult = async (input: {
  claim: WorkflowStepClaim;
  idempotencyKey?: string;
  signal: AbortSignal;
  store: WorkflowStepRunnerStore;
}): Promise<JsonValue | undefined> => {
  return executeWorkflowCheckpointWithRetry(
    () =>
      input.store.providerEffects.getResult({
        idempotencyKey: input.idempotencyKey ?? workflowStepIdempotencyKey(input.claim),
        nodeInstanceId: input.claim.nodeInstanceId,
        runId: input.claim.runId,
      }),
    input.signal
  );
};

const createProviderEffectExecutor = (input: {
  diagnostics: ReturnType<typeof createWorkflowSubstageDiagnostics>;
  claim: WorkflowStepClaim;
  leaseMs: number;
  pendingAiUsage: WorkflowAiUsageRecord[];
  signal: AbortSignal;
  store: WorkflowStepRunnerStore;
}): WorkflowProviderEffectExecutor => ({
  async run({ key, operation, outputSchema }) {
    const idempotencyKey = `${workflowStepIdempotencyKey(input.claim)}:provider:${key}`;
    const persisted = await input.diagnostics.run('read-provider-effect', () =>
      readProviderResult({ ...input, idempotencyKey })
    );
    if (persisted !== undefined) return outputSchema.parse(persisted);
    const previousUsageIds = new Set(input.pendingAiUsage.map(usage => usage.id));
    const output = snapshotImmutableJson(outputSchema.parse(await operation())) as JsonValue;
    const aiUsage = input.pendingAiUsage.filter(usage => !previousUsageIds.has(usage.id));
    const authoritative = await input.diagnostics.run('persist-provider-effect', () =>
      executeWorkflowCheckpointWithRetry(
        () =>
          input.store.providerEffects.recordResult({
            aiUsage,
            idempotencyKey,
            nodeInstanceId: input.claim.nodeInstanceId,
            output,
            runId: input.claim.runId,
          }),
        AbortSignal.timeout(input.leaseMs)
      )
    );
    const persistedUsageIds = new Set(aiUsage.map(usage => usage.id));
    for (let index = input.pendingAiUsage.length - 1; index >= 0; index -= 1) {
      if (persistedUsageIds.has(input.pendingAiUsage[index].id))
        input.pendingAiUsage.splice(index, 1);
    }
    return outputSchema.parse(authoritative);
  },
});

const flushPendingAiUsage = async (input: {
  leaseMs: number;
  pendingAiUsage: WorkflowAiUsageRecord[];
  store: WorkflowStepRunnerStore;
}): Promise<void> => {
  let persistedUsageCount = 0;
  try {
    for (const usage of input.pendingAiUsage) {
      await executeWorkflowCheckpointWithRetry(
        () => input.store.recordAiUsage(usage),
        AbortSignal.timeout(input.leaseMs)
      );
      persistedUsageCount += 1;
    }
  } finally {
    input.pendingAiUsage.splice(0, persistedUsageCount);
  }
};

const executeStepCallback = async <Services>(input: {
  claim: WorkflowStepClaim;
  heartbeatIntervalMs: number;
  leaseMs: number;
  resolved: ResolvedWorkflowStep;
  services: Services;
  store: WorkflowStepRunnerStore;
}): Promise<WorkflowStepAttemptResult> => {
  const controller = new AbortController();
  const diagnostics = createWorkflowSubstageDiagnostics(controller.signal);
  const modelCalls = createModelCallObserver();
  const monitor = startWorkflowAttemptMonitor({
    controller,
    heartbeat: () => input.store.steps.heartbeat({ claim: input.claim, leaseMs: input.leaseMs }),
    heartbeatIntervalMs: input.heartbeatIntervalMs,
    interruptionError: interruption =>
      interruption === 'cancelled'
        ? new WorkflowCancellationRequestedError()
        : new WorkflowLeaseLostError(),
    leaseMs: input.leaseMs,
  });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort(
      Object.assign(new Error('Workflow step timed out.'), { modelCall: modelCalls.snapshot() })
    );
  }, input.claim.timeoutMs);
  const run = input.resolved.step.run as unknown as (
    context: StepExecutionContext<unknown, Record<string, unknown>, Services>
  ) => Promise<unknown>;
  const runObserved: typeof run = context => modelCalls.run(() => run(context));
  const pendingAiUsage: WorkflowAiUsageRecord[] = [];
  try {
    if (input.resolved.step.externalEffect === 'provider') {
      const persistedResult = await raceOperationWithAbort(
        () =>
          readProviderResult({
            claim: input.claim,
            signal: controller.signal,
            store: input.store,
          }),
        controller.signal
      );
      if (persistedResult.status !== 'succeeded' || persistedResult.value !== undefined) {
        return {
          controller,
          diagnostics,
          monitor,
          pendingAiUsage,
          runResult: persistedResult,
          timedOut,
        };
      }
    }
    const runResult = await raceOperationWithAbort(
      () =>
        runWithWorkflowAttemptMetering(
          {
            attemptNumber: input.claim.attemptNumber,
            nodeInstanceId: input.claim.nodeInstanceId,
            record: async usage => {
              if (!controller.signal.aborted) {
                pendingAiUsage.push(usage);
                return;
              }
              // The provider can report usage after the attempt has closed its buffer.
              const lateUsage = { ...usage, reportedAfterInterruption: true as const };
              await executeWorkflowCheckpointWithRetry(
                () => input.store.recordAiUsage(lateUsage),
                AbortSignal.timeout(input.leaseMs)
              );
            },
            runId: input.claim.runId,
          },
          async () => {
            const value = await runObserved({
              diagnostics,
              attemptNumber: input.claim.attemptNumber,
              config: input.resolved.config,
              execution: Object.freeze({
                nodeInstanceId: input.claim.nodeInstanceId,
                runId: input.claim.runId,
              }),
              idempotencyKey: workflowStepIdempotencyKey(input.claim),
              workflowId: input.claim.workflowId,
              input: input.resolved.input,
              ...(input.claim.previousAttemptFailure
                ? { previousAttemptFailure: input.claim.previousAttemptFailure }
                : {}),
              retryFeedback: input.claim.retryFeedback,
              ...(input.claim.retryFeedbackSourceAttemptNumber === undefined
                ? {}
                : {
                    retryFeedbackSourceAttemptNumber: input.claim.retryFeedbackSourceAttemptNumber,
                  }),
              ...(input.resolved.step.externalEffect === 'provider-with-postprocessing'
                ? {
                    providerEffect: createProviderEffectExecutor({
                      diagnostics,
                      claim: input.claim,
                      leaseMs: input.leaseMs,
                      pendingAiUsage,
                      signal: controller.signal,
                      store: input.store,
                    }),
                  }
                : {}),
              services: input.services,
              signal: controller.signal,
            });
            return persistProviderResult({
              claim: input.claim,
              leaseMs: input.leaseMs,
              pendingAiUsage,
              resolved: input.resolved,
              store: input.store,
              value,
            });
          }
        ).then(
          async value => {
            await flushPendingAiUsage({
              leaseMs: input.leaseMs,
              pendingAiUsage,
              store: input.store,
            });
            return value;
          },
          async error => {
            try {
              await flushPendingAiUsage({
                leaseMs: input.leaseMs,
                pendingAiUsage,
                store: input.store,
              });
            } catch (flushError) {
              console.error('[Workflow] AI usage flush failed after step failure.', {
                diagnostic: toWorkflowErrorDiagnostic(flushError),
                runId: input.claim.runId,
              });
            }
            throw error;
          }
        ),
      controller.signal
    );
    return { controller, diagnostics, monitor, pendingAiUsage, runResult, timedOut };
  } finally {
    clearTimeout(timeout);
  }
};

const finishFailedStepAttempt = async (input: {
  logger?: WorkflowLogger;
  attempt: WorkflowStepAttemptResult;
  claim: WorkflowStepClaim;
  definition: ErasedRegisteredWorkflow;
  store: WorkflowStepRunnerStore;
}): Promise<WorkflowStepRunnerResult> => {
  const interrupted = await stopForInterruption(
    input.store,
    input.claim,
    input.attempt.monitor,
    input.logger
  );
  if (interrupted) return interrupted;
  const failureCause =
    input.attempt.runResult.status === 'failed'
      ? input.attempt.runResult.error
      : input.attempt.controller.signal.reason;
  const failure = input.attempt.timedOut
    ? timeoutFailure(failureCause)
    : toStepFailure(failureCause);
  const substages = input.attempt.diagnostics.snapshot();
  return recordFailure({
    aiUsage: input.attempt.pendingAiUsage,
    claim: input.claim,
    definition: input.definition,
    failure: substages.length
      ? { ...failure, details: { ...failure.details, substages } }
      : failure,
    store: input.store,
  });
};

const checkpointStepOutput = async <Services>(input: {
  logger?: WorkflowLogger;
  attempt: WorkflowStepAttemptResult;
  claim: WorkflowStepClaim;
  output: unknown;
  resolved: ResolvedWorkflowStep;
  services: Services;
  store: WorkflowStepRunnerStore;
}): Promise<WorkflowStepRunnerResult> => {
  const commit = input.resolved.step.commit as
    | ((
        context: StepCommitContext<unknown, unknown, Record<string, unknown>, Services>
      ) => Promise<void>)
    | undefined;
  const checkpoint = () =>
    input.store.checkpointStep({
      claim: input.claim,
      ...(commit
        ? {
            commit: (transaction: TransactionSql) =>
              commit({
                config: input.resolved.config,
                diagnostics: input.attempt.diagnostics,
                execution: Object.freeze({
                  nodeInstanceId: input.claim.nodeInstanceId,
                  runId: input.claim.runId,
                }),
                input: input.resolved.input,
                output: input.output,
                services: input.services,
                transaction,
              }),
          }
        : {}),
      definition: input.resolved.definition,
      output: input.output,
      readPlaybackObservation: input.attempt.diagnostics.playbackSnapshot,
    });

  try {
    const result = await executeWorkflowCheckpointWithRetry(
      checkpoint,
      input.attempt.controller.signal
    );
    const interruption = await input.attempt.monitor.stop();
    if (interruption && typeof interruption === 'object') {
      emitWorkflowHeartbeatFailure(input.claim, 'step', interruption.diagnostic, input.logger);
    }
    return result;
  } catch (error) {
    const interrupted = await stopForInterruption(
      input.store,
      input.claim,
      input.attempt.monitor,
      input.logger
    );
    if (interrupted) return interrupted;
    if (error instanceof WorkflowCancellationRequestedError) {
      return finishInterruptedClaim(input.store, input.claim, 'cancelled');
    }
    if (error instanceof WorkflowLeaseLostError) return { status: 'lease-lost' };
    return recordFailure({
      claim: input.claim,
      definition: input.resolved.definition,
      failure: checkpointFailure(error),
      store: input.store,
    });
  }
};

export const runWorkflowStepClaim = async <Services>(
  input: WorkflowStepRunnerInput<Services>
): Promise<WorkflowStepRunnerResult> => {
  const resolution = resolveWorkflowStepClaim(input.registry, input.claim);
  if (!resolution.resolved) return recordResolutionFailure(input.store, input.claim, resolution);

  const leaseMs = input.leaseMs ?? DEFAULT_WORKFLOW_LEASE_MS;
  const heartbeatIntervalMs = input.heartbeatIntervalMs ?? DEFAULT_WORKFLOW_HEARTBEAT_INTERVAL_MS;
  const initialHeartbeat = await checkWorkflowHeartbeat(() =>
    input.store.steps.heartbeat({ claim: input.claim, leaseMs })
  );
  if (initialHeartbeat.status !== 'renewed') {
    return finishInterruptedClaim(
      input.store,
      input.claim,
      initialHeartbeat.status === 'heartbeat-failed' ? initialHeartbeat : initialHeartbeat.status,
      input.logger
    );
  }
  const attempt = await executeStepCallback({
    claim: input.claim,
    heartbeatIntervalMs,
    leaseMs,
    resolved: resolution.value,
    services: input.services,
    store: input.store,
  });
  let checkpointed = false;
  try {
    const result = await finishStepAttempt(input, resolution.value, attempt);
    checkpointed = result.status === 'checkpointed' || result.status === 'already-checkpointed';
    return result;
  } finally {
    if (!checkpointed) recordPlaybackAttempt(input, attempt);
  }
};

function recordPlaybackAttempt<Services>(
  input: WorkflowStepRunnerInput<Services>,
  attempt: WorkflowStepAttemptResult
) {
  const playbackObservation = attempt.diagnostics.playbackSnapshot();
  if (playbackObservation) {
    void input.store.playbackObservations
      ?.recordAttempt(input.claim, playbackObservation)
      .catch(error => {
        console.warn('[lesson-playback] Attempt observation could not be stored.', {
          runId: input.claim.runId,
          attemptNumber: input.claim.attemptNumber,
          diagnostic: toWorkflowErrorDiagnostic(error, { includeContent: false }),
        });
      });
  }
}

async function finishStepAttempt<Services>(
  input: WorkflowStepRunnerInput<Services>,
  resolved: ResolvedWorkflowStep,
  attempt: WorkflowStepAttemptResult
): Promise<WorkflowStepRunnerResult> {
  if (
    attempt.runResult.status !== 'succeeded' ||
    attempt.timedOut ||
    attempt.monitor.interruption()
  ) {
    return finishFailedStepAttempt({
      logger: input.logger,
      attempt,
      claim: input.claim,
      definition: resolved.definition,
      store: input.store,
    });
  }

  const parsedOutput = parseStepOutput(resolved, attempt.runResult.value);
  if (!parsedOutput.valid) {
    const interrupted = await stopForInterruption(
      input.store,
      input.claim,
      attempt.monitor,
      input.logger
    );
    if (interrupted) return interrupted;
    return recordFailure({
      claim: input.claim,
      definition: resolved.definition,
      failure: invalidOutputFailure(parsedOutput),
      store: input.store,
    });
  }

  return checkpointStepOutput({
    logger: input.logger,
    attempt,
    claim: input.claim,
    output: parsedOutput.output,
    resolved,
    services: input.services,
    store: input.store,
  });
}
