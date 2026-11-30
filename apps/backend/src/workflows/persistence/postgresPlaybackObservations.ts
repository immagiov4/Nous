import type { Sql, TransactionSql } from 'postgres';
import { toWorkflowErrorDiagnostic } from '../diagnostics/workflowErrorDiagnostics.js';
import type { PlaybackAttemptObservation } from '../diagnostics/workflowSubstageDiagnostics.js';
import {
  LESSON_PLAYBACK_WORKFLOW_ID,
  type PlaybackDecisionObservation,
  type PlaybackObservationStore,
} from '../playback/lessonPlaybackObservationContract.js';
import { DEFAULT_WORKFLOW_LEASE_MS } from '../runtime/workflowStepAttempt.js';
import type { WorkflowStepClaim } from '../shared/types.js';
import { asPostgresJson } from './postgresWorkflowPersistence.js';

const PLAYBACK_OBSERVATION_BUDGET_MS = 250;

/** Observation contention must stay within the claim or admission transaction's budget. */
export async function withinPlaybackObservationBudget<T>(
  transaction: TransactionSql,
  timeout: 'lock_timeout' | 'statement_timeout',
  operation: (transaction: TransactionSql) => Promise<T>
): Promise<T> {
  const { result } = await transaction.savepoint(async sql => {
    const [previous] = await sql<{ timeout: string }[]>`
      select current_setting(${timeout}) as timeout
    `;
    await sql`select set_config(${timeout}, ${String(PLAYBACK_OBSERVATION_BUDGET_MS)}, true)`;
    const result = await operation(sql);
    await sql`select set_config(${timeout}, ${previous.timeout}, true)`;
    return { result };
  });
  return result;
}

export const insertPlaybackDecisionDuringAdmission = (
  transaction: TransactionSql,
  input: PlaybackDecisionObservation & { runId: string }
) =>
  withinPlaybackObservationBudget(transaction, 'statement_timeout', sql =>
    insertPlaybackDecision(sql, input)
  );

async function insertPlaybackDecision(
  transaction: TransactionSql,
  input: PlaybackDecisionObservation & { runId?: string }
) {
  const admissionElapsedMs =
    input.receivedAtMonotonicMs === undefined ? 0 : performance.now() - input.receivedAtMonotonicMs;
  await transaction`
    insert into public.lesson_playback_decisions (
      user_id, project_id, section_id, incarnation_id, lesson_key, block_id,
      run_id, session_id, epoch, block_index, lead_time_ms, horizon_seconds, concurrency,
      queue_wait_ms, received_at
    )
    select p.user_id, p.id, ${input.sectionId}, ${input.incarnationId},
      ${input.lessonKey}, ${input.blockId}, ${input.runId ?? null},
      ${input.sessionId}, ${input.epoch}, ${input.blockIndex},
      ${input.leadTimeMs}, ${input.horizonSeconds}, ${input.concurrency}, ${input.queueWaitMs},
      clock_timestamp() - (${admissionElapsedMs}::double precision * interval '1 millisecond')
    from public.projects p
    where p.user_id = ${input.userId} and p.id = ${input.projectId}
    on conflict do nothing
  `;
}

export function warnPlaybackDecisionError(error: unknown, runId?: string) {
  console.warn('[lesson-playback] Decision could not be stored.', {
    runId,
    diagnostic: toWorkflowErrorDiagnostic(error, { includeContent: false }),
  });
}

// Observation IDs are validated at ingestion. Keeping them as values avoids
// taking project and run row locks on behalf of a browser observation.
const writePlaybackObservation = async (
  sql: Sql,
  write: (transaction: TransactionSql) => Promise<void>
): Promise<void> => {
  await sql.begin(async transaction => {
    await transaction`select set_config('statement_timeout', ${String(DEFAULT_WORKFLOW_LEASE_MS)}, true)`;
    await write(transaction);
  });
};

export const createPostgresPlaybackObservations = (sql: Sql) => {
  const pending = new Set<Promise<void>>();
  const write = (operation: (transaction: TransactionSql) => Promise<void>) => {
    const result = writePlaybackObservation(sql, operation);
    pending.add(result);
    const forget = () => pending.delete(result);
    void result.then(forget, forget);
    return result;
  };
  return {
    async drain() {
      while (pending.size > 0) await Promise.allSettled(pending);
    },
    async recordAttempt(claim: WorkflowStepClaim, observation: PlaybackAttemptObservation) {
      await write(async transaction => {
        await transaction`
        update public.workflow_node_attempts
        set playback_observation = ${transaction.json(asPostgresJson(observation))}
        where run_id = ${claim.runId}
          and node_instance_id = ${claim.nodeInstanceId}
          and attempt_number = ${claim.attemptNumber}
          and fencing_token = ${claim.fencingToken}
          and playback_observation is null
      `;
      });
    },
    async recordDecision(input) {
      await write(transaction => insertPlaybackDecision(transaction, input));
    },
    async recordStall(input) {
      await write(async transaction => {
        await transaction`
      insert into public.lesson_playback_stalls (
        user_id, project_id, section_id, incarnation_id, lesson_key, block_id, session_id,
        epoch, block_index, boundary_at_ms, ready_ahead_seconds, blocked_run_id, client_stage
      )
      select p.user_id, p.id, ${input.sectionId}, ${input.incarnationId},
        ${input.lessonKey}, ${input.blockId}, ${input.sessionId}, ${input.epoch},
        ${input.blockIndex}, ${input.boundaryAtMs}, ${input.readyAheadSeconds},
        (
          select id from public.workflow_runs
          where id = ${input.blockedRunId ?? null}
            and user_id = ${input.userId} and project_id = ${input.projectId}
            and workflow_id = ${LESSON_PLAYBACK_WORKFLOW_ID}
            and input ->> 'sectionId' = ${input.sectionId}
            and input ->> 'incarnationId' = ${input.incarnationId}
            and input ->> 'lessonKey' = ${input.lessonKey}
            and input ->> 'blockId' = ${input.blockId}
        ),
        ${input.stage ?? null}
      from public.projects p
      where p.user_id = ${input.userId} and p.id = ${input.projectId}
      on conflict do nothing
      `;
      });
    },
  } satisfies PlaybackObservationStore & {
    drain(): Promise<void>;
    recordAttempt(claim: WorkflowStepClaim, observation: PlaybackAttemptObservation): Promise<void>;
  };
};
