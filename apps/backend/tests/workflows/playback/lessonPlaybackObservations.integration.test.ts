import { randomUUID } from 'node:crypto';
import {
  PLAYBACK_CANCELLATION_CAUSE_HEADER,
  PLAYBACK_DECISION_HEADER,
} from '@shared/playback/lessonPlaybackObservations';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { createApp } from '../../../src/index.js';
import { readLessonPlayback } from '../../../src/projects/lessons/lessonPlayback.js';
import { PostgresProjectStore } from '../../../src/projects/persistence/postgresProjectStore.js';
import { buildProjectMeta } from '../../../src/projects/persistence/projectMeta.js';
import * as scenes from '../../../src/services/lessonScenes/lessonSceneGeneration.js';
import { ttsClient } from '../../../src/services/speech/ttsClient.js';
import { PostgresWorkflowStore } from '../../../src/workflows/persistence/postgresWorkflowStore.js';
import {
  createLessonPlaybackApi,
  createLessonPlaybackVisualStarter,
} from '../../../src/workflows/playback/lessonPlaybackApi.js';
import { LESSON_PLAYBACK_WORKFLOW_ID } from '../../../src/workflows/playback/lessonPlaybackObservationContract.js';
import { createProductionLessonPlaybackServices } from '../../../src/workflows/playback/lessonPlaybackProduction.js';
import { createWorkflowRuntimeApi } from '../../../src/workflows/runtime/workflowRuntimeApi.js';
import { createProductionRegistry } from '../../../src/workflows/runtime/workflowRuntimeComposition.js';
import { runWorkflowStepClaim } from '../../../src/workflows/runtime/workflowStepRunner.js';
import { playbackProject, playbackSection } from '../../helpers/lessonPlayback.js';
import {
  claimNextStep,
  createPostgresWorkflowIntegrationContext,
  definitionBoundary,
  registeredStepWorkflow,
  setupPostgresWorkflowIntegrationContext,
  stepMaterialization,
  teardownPostgresWorkflowIntegrationContext,
} from '../persistence/postgresWorkflowStore.integration.fixture.js';

const context = createPostgresWorkflowIntegrationContext();
const registry = context.enabled ? createProductionRegistry() : undefined;

function silentWav(): ArrayBuffer {
  const sampleRate = 24_000;
  const wav = Buffer.alloc(44 + sampleRate * 2);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  return Uint8Array.from(wav).buffer;
}

describe.skipIf(!context.enabled)('durable lesson playback stall diagnostics', () => {
  beforeAll(() => setupPostgresWorkflowIntegrationContext(context));
  afterAll(() => teardownPostgresWorkflowIntegrationContext(context));

  test('serves saved narration before preparing visuals and records each retry claim wait', async () => {
    const { sql, projectId, userId } = context;
    if (!sql || !registry) throw new Error('Workflow integration database is required.');
    const definition = registry.current(LESSON_PLAYBACK_WORKFLOW_ID);
    const projectReader = new PostgresProjectStore(undefined, sql);
    const upload = vi.fn(async () => {});
    const store = new PostgresWorkflowStore({
      sqlClient: sql,
      enforceCurrentDefinitions: false,
      projectAssetStorage: {
        upload,
        download: async () => {
          throw new Error('Preparation does not download staged audio.');
        },
        delete: async () => {},
      },
    });
    const api = createLessonPlaybackApi({
      projectReader,
      registry,
      store,
      observations: store.playbackObservations,
      resolveTtsModel: async () => 'tts-model',
    });
    const production = createProductionLessonPlaybackServices(store.projectAssets, projectReader);
    const readAudioEffect = vi.fn(async (runId: string) => {
      const [effect] = await sql`
        select output from public.workflow_provider_effect_results
        where run_id = ${runId} and output ? 'durationSeconds'
      `;
      return effect?.output;
    });
    const services: typeof production = {
      ...production,
      async preparePlayback(...args) {
        const result = await production.preparePlayback(...args);
        const { runId } = args[0].execution;
        if (result.assetOwner && !result.target.visualOnly) {
          expect(await readAudioEffect(runId)).toEqual(result.block.audio[0]);
        }
        return result;
      },
      queueVisualPreparation: createLessonPlaybackVisualStarter({ registry, store }),
    };
    const section = playbackSection();
    const { lessonKey } = readLessonPlayback(section);
    const snapshot = { ...playbackProject(section), id: projectId };
    await sql`
      update public.projects set meta = ${sql.json(buildProjectMeta(snapshot))}
      where id = ${projectId} and user_id = ${userId}
    `;
    await sql`
      insert into public.project_snapshots (user_id, id, snapshot, updated_at)
      values (${userId}, ${projectId}, ${sql.json(snapshot)}, ${snapshot.updatedAt})
    `;
    const sessionId = randomUUID();
    const boundary = { sessionId, epoch: 1, blockIndex: 0 };
    vi.stubEnv('LOCAL_USER_ID', userId);
    const app = createApp({
      lessonPlaybackApi: api,
      workflowRuntimeApi: createWorkflowRuntimeApi({ registry, store }),
    });
    const url = `/api/projects/${projectId}/sections/${section.id}/playback`;
    const speech = vi
      .spyOn(ttsClient, 'generateSpeech')
      .mockRejectedValueOnce(new Error('fixture provider unavailable'))
      .mockResolvedValue({
        audioBuffer: silentWav(),
        contentType: 'audio/wav',
        model: 'tts-model',
        voice: 'Kore',
      });
    const scene = vi.spyOn(scenes, 'generateLessonScene').mockResolvedValue({ kind: 'text' });
    try {
      const stall = { ...boundary, lessonKey, boundaryAtMs: Date.now(), readyAheadSeconds: 0 };
      expect((await request(app).post(`${url}/stalls`).send(stall)).status).toBe(204);
      expect((await request(app).post(`${url}/stalls`).send(stall)).status).toBe(204);
      const coldVisual = await request(app)
        .post(`${url}/blocks/0/prepare`)
        .send({ lessonKey, voice: 'Kore', visualOnly: true });
      expect(coldVisual.body).toMatchObject({ runId: expect.any(String), created: true });
      const visualRunId = coldVisual.body.runId;
      await sql`update public.workflow_node_runs set available_at = 'infinity'
        where run_id = ${visualRunId}`;
      const prepare = await request(app)
        .post(`${url}/blocks/0/prepare`)
        .set(
          PLAYBACK_DECISION_HEADER,
          JSON.stringify({
            ...boundary,
            leadTimeMs: -21,
            horizonSeconds: 60,
            concurrency: 3,
            queueWaitMs: 11,
          })
        )
        .send({ lessonKey, voice: 'Kore' });
      expect(prepare.status).toBe(202);
      const { runId } = prepare.body;
      const joined = await request(app)
        .post(`${url}/blocks/0/prepare`)
        .send({ lessonKey, voice: 'Kore' });
      expect(joined.body).toMatchObject({ runId, created: false, audioCheckpoint: true });
      const runStep = async (expectedRunId = runId) => {
        const claim = await claimNextStep(store, definition, 'playback-observations-worker');
        if (!claim || claim.runId !== expectedRunId)
          throw new Error('Expected the playback workflow step.');
        return runWorkflowStepClaim({ registry, claim, services, store });
      };
      expect((await runStep()).status).toBe('failure-recorded');
      const [retry] = await sql`
        update public.workflow_node_runs
        set available_at = clock_timestamp() - interval '10 milliseconds'
        where run_id = ${runId} and status = 'retrying'
        returning available_at::text as eligible_at
      `;
      for (const _step of ['prepare-synchronized-block', 'persist-block']) {
        expect((await runStep()).status).toBe('checkpointed');
      }
      expect(readAudioEffect).toHaveBeenCalledWith(runId);
      expect(upload).toHaveBeenCalledOnce();
      expect(scene).not.toHaveBeenCalled();
      const during = await request(app)
        .post(`${url}/blocks/0/prepare`)
        .send({ lessonKey, voice: 'Kore' });
      expect(during.status).toBe(200);
      expect(during.body.block.audio).toHaveLength(1);
      const [{ state }] = await sql`
        select state from public.project_assets where id = ${during.body.block.audio[0].asset.id}
      `;
      expect(state).toBe('active');
      expect(during.body.block.prepared.scene).toBeUndefined();
      const waitingVisual = await request(app)
        .post(`${url}/blocks/0/prepare`)
        .send({ lessonKey, voice: 'Kore', visualOnly: true });
      expect(waitingVisual.body).toMatchObject({ runId: visualRunId, created: false });
      const anotherVoice = await request(app)
        .post(`${url}/blocks/0/prepare`)
        .send({ lessonKey, voice: 'Zephyr' });
      expect(anotherVoice.status).toBe(202);
      expect(anotherVoice.body).toMatchObject({ created: true, audioCheckpoint: true });
      expect(anotherVoice.body.runId).not.toBe(runId);
      await store.cancellation.request({ runId: anotherVoice.body.runId, userId });
      for (const _step of ['queue-alignment', 'prepare-visuals', 'persist-visuals']) {
        expect((await runStep()).status).toBe('checkpointed');
      }
      expect(scene).not.toHaveBeenCalled();
      const visualWorkflows = await sql`select id from public.workflow_runs
        where project_id = ${projectId} and input->>'visualOnly' = 'true'`;
      expect(visualWorkflows).toEqual([{ id: visualRunId }]);
      await sql`update public.workflow_node_runs set available_at = clock_timestamp()
        where run_id = ${visualRunId}`;
      for (const _step of ['prepare-synchronized-block', 'persist-block', 'queue-alignment']) {
        expect((await runStep(visualRunId)).status).toBe('checkpointed');
      }
      const visualOnReservedSlot = await store.steps.claimNext({
        leaseMs: 60_000,
        playbackPreparation: 'skip-visuals',
        supportedDefinitions: [definitionBoundary(definition)],
        workerId: 'playback-observations-worker',
      });
      expect(visualOnReservedSlot).toBeNull();
      const newNarration = await request(app)
        .post(`${url}/blocks/0/prepare`)
        .send({ lessonKey, voice: 'Puck' });
      expect(newNarration.status).toBe(202);
      const unrelated = registeredStepWorkflow('playback-test-unrelated', 'prepare');
      const unrelatedInput = { content: 'Other queued work' };
      const unrelatedRunId = randomUUID();
      await store.createRun({
        id: unrelatedRunId,
        input: unrelatedInput,
        config: unrelated.executionDefaults,
        definitionHash: unrelated.definitionHash,
        definitionHashVersion: unrelated.definitionHashVersion,
        materialization: stepMaterialization(unrelatedInput, 'prepare'),
        projectId,
        requestKey: randomUUID(),
        userId,
        workflowId: unrelated.id,
      });
      const claimWhenAlone = () =>
        store.steps.claimNext({
          leaseMs: 60_000,
          playbackPreparation: 'narration-first',
          supportedDefinitions: [definitionBoundary(definition), definitionBoundary(unrelated)],
          workerId: 'playback-observations-worker',
        });
      const narrationClaim = await claimWhenAlone();
      expect(narrationClaim?.runId).toBe(newNarration.body.runId);
      await store.cancellation.request({ runId: newNarration.body.runId, userId });
      const visualClaim = await claimWhenAlone();
      expect(visualClaim?.runId).toBe(visualRunId);
      if (!visualClaim) throw new Error('Expected the playback visual workflow step.');
      expect(
        (await runWorkflowStepClaim({ registry, claim: visualClaim, services, store })).status
      ).toBe('checkpointed');
      expect((await runStep(visualRunId)).status).toBe('checkpointed');
      expect((await claimWhenAlone())?.runId).toBe(unrelatedRunId);
      await store.cancellation.request({ runId: unrelatedRunId, userId });
      const complete = await request(app).get(url);
      expect(complete.status).toBe(200);
      expect(complete.body.blocks[0].audio).toEqual(during.body.block.audio);
      expect(complete.body.blocks[0].prepared.textOnlyRanges).not.toHaveLength(0);
      const readAttempts = () => sql`
        select n.node_definition_id as step, a.attempt_number as attempt, a.status,
          a.eligible_at::text, a.finished_at::text,
          extract(epoch from (a.started_at - a.eligible_at)) * 1000 as claim_wait_ms,
          a.playback_observation as observation, d.run_id, d.lead_time_ms, s.ready_ahead_seconds,
          pg_column_size(a.playback_observation) as observation_bytes
        from public.lesson_playback_stalls s
        join public.lesson_playback_decisions d
          on (d.user_id, d.project_id, d.section_id, d.incarnation_id, d.lesson_key, d.block_id,
              d.session_id, d.epoch, d.block_index)
           = (s.user_id, s.project_id, s.section_id, s.incarnation_id, s.lesson_key, s.block_id,
              s.session_id, s.epoch, s.block_index)
        join public.workflow_runs r on r.id = d.run_id and r.user_id = s.user_id and r.project_id = s.project_id
        join public.workflow_node_runs n on n.run_id = r.id
        join public.workflow_node_attempts a
          on a.run_id = n.run_id and a.node_instance_id = n.node_instance_id
        where s.session_id = ${sessionId}
        order by a.started_at
      `;
      const rows = await vi.waitFor(async () => {
        const attempts = await readAttempts();
        expect(attempts).toHaveLength(6);
        expect(attempts.slice(0, 3).every(row => row.observation)).toBe(true);
        return attempts;
      });
      expect(rows.map(row => [row.step, row.attempt, row.status])).toEqual([
        ['prepare-synchronized-block', 1, 'failed'],
        ['prepare-synchronized-block', 2, 'completed'],
        ['persist-block', 1, 'completed'],
        ['queue-alignment', 1, 'completed'],
        ['prepare-visuals', 1, 'completed'],
        ['persist-visuals', 1, 'completed'],
      ]);
      expect(rows.every(row => row.run_id === runId && Number(row.claim_wait_ms) >= 0)).toBe(true);
      expect(rows[0].eligible_at).not.toBe(retry.eligible_at);
      expect(rows[1].eligible_at).toBe(retry.eligible_at);
      expect(new Date(rows[3].eligible_at).getTime()).toBeGreaterThanOrEqual(
        new Date(rows[2].finished_at).getTime()
      );
      const [visualAttempt] = await sql`select a.playback_observation as observation
        from public.workflow_node_attempts a
        join public.workflow_node_runs n using (run_id, node_instance_id)
        where a.run_id = ${visualRunId} and n.node_definition_id = 'prepare-visuals'`;
      expect(visualAttempt.observation.sceneAttemptCount).toBeGreaterThan(0);
      expect(rows[0].observation.stages).toContainEqual(
        expect.objectContaining({
          name: 'playback-tts',
          outcome: 'failed',
        })
      );
      expect(rows[1]).toMatchObject({
        lead_time_ms: -21,
        ready_ahead_seconds: 0,
        observation: {
          ttsProviderCost: null,
          spokenCharacters: 'Prima frase.'.length,
          spokenSeconds: 1,
          targets: { tts: expect.stringContaining('"voiceId":"') },
          stages: expect.arrayContaining(
            ['playback-speech', 'playback-tts', 'playback-encoding', 'stage-assets'].map(name =>
              expect.objectContaining({
                name,
                durationMs: expect.any(Number),
                outcome: 'succeeded',
              })
            )
          ),
        },
      });
      expect(rows[2].observation.stages).toEqual(
        expect.arrayContaining(
          ['playback-project-load', 'playback-project-patch', 'playback-project-write'].map(name =>
            expect.objectContaining({ name, durationMs: expect.any(Number), outcome: 'succeeded' })
          )
        )
      );
      expect(JSON.stringify(rows)).not.toMatch(/Prima frase|fixture provider unavailable|Kore/u);
      const saved = await projectReader.loadProjectWithRevision(userId, projectId);
      expect(saved?.snapshot.learningPlan?.sections[0]?.playback).toBeDefined();
      console.info('[playback-observation-proof]', JSON.stringify(rows));

      const next = await request(app)
        .post(`${url}/blocks/1/prepare`)
        .send({ lessonKey, voice: 'Kore' });
      expect(next.status).toBe(202);
      const claimed = await claimNextStep(store, definition, 'playback-observations-worker');
      if (!claimed || claimed.runId !== next.body.runId)
        throw new Error('Expected the next playback step.');
      const cancelUrl = `/api/workflows/runs/${claimed.runId}/cancellation`;
      expect(
        (
          await request(app)
            .post(cancelUrl)
            .set(PLAYBACK_CANCELLATION_CAUSE_HEADER, 'seek')
            .send({})
        ).status
      ).toBe(200);
      expect(
        (
          await request(app)
            .post(cancelUrl)
            .set(PLAYBACK_CANCELLATION_CAUSE_HEADER, 'close')
            .send({})
        ).status
      ).toBe(200);
      expect(
        (await runWorkflowStepClaim({ registry, claim: claimed, services, store })).status
      ).toBe('cancelled');
      const [cancelled] = await sql`
        select r.playback_cancellation_cause as cause, a.status,
          extract(epoch from (r.playback_cancellation_requested_at - a.started_at)) * 1000 as elapsed_ms
        from public.workflow_runs r join public.workflow_node_attempts a on a.run_id = r.id
        where r.id = ${claimed.runId}
      `;
      expect(cancelled).toMatchObject({ cause: 'seek', status: 'cancelled' });
      expect(Number(cancelled.elapsed_ms)).toBeGreaterThanOrEqual(0);
      console.info('[playback-cancellation-proof]', JSON.stringify(cancelled));
    } finally {
      speech.mockRestore();
      scene.mockRestore();
      vi.unstubAllEnvs();
      await sql`delete from public.lesson_playback_decisions where user_id = ${userId} and project_id = ${projectId}`;
      await sql`delete from public.lesson_playback_stalls where user_id = ${userId} and project_id = ${projectId}`;
      await sql`delete from public.project_assets where user_id = ${userId} and project_id = ${projectId}`;
    }
  });
});
