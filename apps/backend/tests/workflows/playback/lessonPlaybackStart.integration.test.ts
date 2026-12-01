import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { createLessonPlaybackApi } from '../../../src/workflows/playback/lessonPlaybackApi.js';
import { LESSON_PLAYBACK_WORKFLOW_ID } from '../../../src/workflows/playback/lessonPlaybackObservationContract.js';
import { createProductionRegistry } from '../../../src/workflows/runtime/workflowRuntimeComposition.js';
import { startWorkflowRun } from '../../../src/workflows/runtime/workflowStart.js';
import { playbackProject, preparedPlayback } from '../../helpers/lessonPlayback.js';
import {
  claimNextStep,
  createPostgresWorkflowIntegrationContext,
  createStore,
  setupPostgresWorkflowIntegrationContext,
  teardownPostgresWorkflowIntegrationContext,
} from '../persistence/postgresWorkflowStore.integration.fixture.js';

const context = createPostgresWorkflowIntegrationContext();
describe.skipIf(!context.enabled)('durable playback request deduplication', () => {
  beforeAll(() => setupPostgresWorkflowIntegrationContext(context));
  afterAll(() => teardownPostgresWorkflowIntegrationContext(context));

  test('claims listening deadlines first and keeps eligibility order for unobserved work', async () => {
    const { sql, projectId, userId } = context;
    if (!sql) throw new Error('Workflow integration database is required.');
    const store = createStore(sql);
    const registry = createProductionRegistry();
    const workflowId = LESSON_PLAYBACK_WORKFLOW_ID;
    const definition = registry.current(workflowId);
    const sessionId = randomUUID();
    const queue = async (blockIndex: number, leadTimeMs?: number) => {
      const target = {
        projectId,
        userId,
        sectionId: 'section-1',
        incarnationId: 'incarnation',
        lessonKey: 'a'.repeat(64),
        blockId: String(blockIndex),
      };
      const { run } = await startWorkflowRun({
        projectId,
        userId,
        workflowId,
        registry,
        store,
        requestKey: randomUUID(),
        input: { ...target, voice: 'Kore', model: 'test-tts' },
      });
      if (leadTimeMs !== undefined) {
        await store.playbackObservations.recordDecision({
          ...target,
          runId: run.id,
          blockIndex,
          leadTimeMs,
          sessionId,
          epoch: 1,
          horizonSeconds: 60,
          concurrency: 3,
          queueWaitMs: 0,
        });
      }
      return run.id;
    };
    try {
      const olderWarmup = await queue(0);
      const later = await queue(1, 25_000);
      const earlier = await queue(2, 0);
      const youngerWarmup = await queue(3);
      const claims = [];
      for (const _ of [earlier, later, olderWarmup, youngerWarmup]) {
        claims.push((await claimNextStep(store, definition, 'deadline-worker'))?.runId);
      }
      expect(claims).toEqual([earlier, later, olderWarmup, youngerWarmup]);
    } finally {
      await sql`delete from public.lesson_playback_decisions where session_id = ${sessionId}`;
      await sql`delete from public.workflow_runs where project_id = ${projectId}`;
    }
  });

  test('identical requests share one run while different blocks prepare independently', async () => {
    if (!context.sql) throw new Error('Workflow integration database is required.');
    const store = createStore(context.sql);
    const snapshot = { ...playbackProject(), id: context.projectId };
    const api = createLessonPlaybackApi({
      projectReader: {
        loadProjectWithRevision: async () => ({
          snapshot,
          incarnationId: 'incarnation-1',
          revision: 1,
        }),
      },
      registry: createProductionRegistry(),
      store,
      resolveTtsModel: async () => 'tts-model',
    });
    const target = {
      projectId: context.projectId,
      userId: context.userId,
      sectionId: 'section-1',
      blockId: '0',
      voice: 'Kore',
      lessonKey: preparedPlayback().lessonKey,
    };
    const [first, second] = await Promise.all([api.prepare(target), api.prepare(target)]);
    expect(first).toMatchObject({ runId: expect.any(String), blockId: '0', voice: 'Kore' });
    expect(second).toMatchObject({
      runId: 'runId' in first ? first.runId : '',
      blockId: '0',
      voice: 'Kore',
    });
    expect([first, second].filter(result => 'created' in result && result.created)).toHaveLength(1);
    expect(await api.prepare({ ...target, voice: 'Zephyr' })).toMatchObject({
      runId: 'runId' in first ? first.runId : '',
      created: false,
      voice: 'Kore',
    });
    expect(await api.prepare({ ...target, voice: 'Zephyr', blockId: '1' })).not.toEqual(first);
    const rows =
      await context.sql`select id from public.workflow_runs where user_id = ${context.userId} and project_id = ${context.projectId} and workflow_id = 'prepare-lesson-playback-block'`;
    expect(rows).toHaveLength(2);
  });
});
