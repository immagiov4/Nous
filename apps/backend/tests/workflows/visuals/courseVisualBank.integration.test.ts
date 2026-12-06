import { randomUUID } from 'node:crypto';
import { createCanvas } from '@napi-rs/canvas';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { reconcileProjectAssets } from '../../../src/projects/assets/projectAssetReconciliation.js';
import { ProjectSourceStorageError } from '../../../src/projects/sources/projectSourceStorage.js';
import * as structuredGeneration from '../../../src/services/providers/structuredGeneration.js';
import {
  recordWorkflowAiUsage,
  runWithWorkflowAttemptMetering,
} from '../../../src/workflows/diagnostics/workflowAiMetering.js';
import { PostgresWorkflowStore } from '../../../src/workflows/persistence/postgresWorkflowStore.js';
import { startWorkflowRun } from '../../../src/workflows/runtime/workflowStart.js';
import { runWorkflowStepClaim } from '../../../src/workflows/runtime/workflowStepRunner.js';
import { createWorkflowRegistry } from '../../../src/workflows/shared/definition.js';
import { createCourseVisualBankApi } from '../../../src/workflows/visuals/courseVisualBank/api.js';
import { createCourseBankConsumers } from '../../../src/workflows/visuals/courseVisualBank/consumers.js';
import {
  atlasHash,
  type CourseVisualBankServices,
} from '../../../src/workflows/visuals/courseVisualBank/services.js';
import {
  COURSE_VISUAL_BANK_WORKFLOW_ID,
  createCourseVisualBankWorkflow,
} from '../../../src/workflows/visuals/courseVisualBank/workflow.js';
import {
  claimNextStep,
  createPostgresWorkflowIntegrationContext,
  createStore,
  definitionBoundary,
  registeredStepWorkflow,
  setupPostgresWorkflowIntegrationContext,
  stepMaterialization,
  teardownPostgresWorkflowIntegrationContext,
} from '../persistence/postgresWorkflowStore.integration.fixture.js';

const context = createPostgresWorkflowIntegrationContext();
const registry = createWorkflowRegistry();
const { current: definition } = registry.register({
  current: createCourseVisualBankWorkflow({
    maxAttempts: 3,
    timeoutMs: 600_000,
    imageModel: 'test-image',
    textProvider: 'openrouter',
  }),
});
const input = {
  courseId: 'course',
  planRevision: 1,
  projectId: context.projectId,
  userId: context.userId,
  targetLanguage: 'Italian',
  lessons: [
    {
      lessonId: 'first',
      description: 'Lesson description',
      keyConcepts: [],
      guidingQuestions: [],
      sourceUrls: [],
      hasSourceImage: false,
    },
  ],
};
const canvas = createCanvas(160, 160);
canvas.getContext('2d').fillRect(0, 0, 160, 160);
const bytes = canvas.toBuffer('image/png');

describe.skipIf(!context.enabled)('course visual bank durable storage', () => {
  let incarnationId: string;
  beforeAll(async () => {
    const { sql, userId, projectId } = context;
    if (!sql) throw new Error('Workflow integration database is required.');
    await setupPostgresWorkflowIntegrationContext(context);
    const [project] = await sql<{ incarnation_id: string }[]>`
      select incarnation_id from public.projects where user_id = ${userId} and id = ${projectId}
    `;
    if (!project) throw new Error('Expected the seeded project.');
    incarnationId = project.incarnation_id;
  });
  afterAll(async () => {
    const { sql, userId, projectId } = context;
    if (!sql) return;
    await sql`delete from public.project_assets where user_id = ${userId} and project_id = ${projectId}`;
    await teardownPostgresWorkflowIntegrationContext(context);
  });

  test('reuses linked historical banks but leaves an orphan behind when a project ID is restored', async ({
    onTestFinished,
  }) => {
    const { sql, userId } = context;
    if (!sql) throw new Error('Workflow integration database is required.');
    const projectId = `${context.projectId}-restored`;
    onTestFinished(async () => {
      // Keep this test's queued runs out of the other workflow claims.
      await sql`
        delete from public.workflow_runs
        where user_id = ${userId} and input ->> 'projectId' = ${projectId}
      `;
    });
    const plan = { ...input, projectId, courseId: projectId };
    const store = createStore(sql);
    const api = createCourseVisualBankApi(registry, store);
    const insertProject = () => sql<{ incarnation_id: string }[]>`
      insert into public.projects (user_id, id, meta, updated_at, last_opened_at)
      values (${userId}, ${projectId}, '{}'::jsonb, now(), now())
      returning incarnation_id
    `;
    const [original] = await insertProject();
    if (!original) throw new Error('Expected the original project.');
    const originalPlan = { ...plan, incarnationId: original.incarnation_id };
    const historicalKey = JSON.stringify([projectId, plan.courseId, plan.planRevision]);
    const { run: historical } = await startWorkflowRun({
      configOverride: { textProvider: 'openrouter', imageModel: 'test-image' },
      dedupeKey: historicalKey,
      idempotencyInput: historicalKey,
      input: plan,
      projectId,
      registry,
      requestKey: historicalKey,
      store,
      userId,
      workflowId: COURSE_VISUAL_BANK_WORKFLOW_ID,
    });
    await expect(api.start(originalPlan)).resolves.toMatchObject({
      created: false,
      run: { id: historical.id },
    });

    await sql`delete from public.projects where user_id = ${userId} and id = ${projectId}`;
    const [restored] = await insertProject();
    if (!restored) throw new Error('Expected the restored project.');
    expect(restored.incarnation_id).not.toBe(original.incarnation_id);
    expect((await store.getRun({ runId: historical.id, userId }))?.projectId).toBeUndefined();
    const restoredPlan = { ...plan, incarnationId: restored.incarnation_id };
    await expect(api.lookup(restoredPlan)).resolves.toMatchObject({ status: 'missing' });
    const successor = await api.start(restoredPlan);
    expect(successor.created).toBe(true);
    expect(successor.run.id).not.toBe(historical.id);
    expect(successor.run.requestKey).toContain(restored.incarnation_id);
    await expect(api.start(restoredPlan)).resolves.toMatchObject({
      created: false,
      run: { id: successor.run.id },
    });
    await expect(api.lookup(originalPlan)).resolves.toMatchObject({ status: 'missing' });
    await expect(api.start(originalPlan)).rejects.toMatchObject({ name: 'ProjectNotFoundError' });
  });

  test('reserves the fourth worker slot for lesson text while atlas batches are queued', async () => {
    const { sql, projectId, userId } = context;
    if (!sql) throw new Error('Workflow integration database is required.');
    const store = createStore(sql);
    const atlas = registeredStepWorkflow(COURSE_VISUAL_BANK_WORKFLOW_ID, 'render-and-review-atlas');
    const lesson = registeredStepWorkflow('lesson-generation', 'generate-lesson');
    const queueStep = async (workflow: typeof atlas, stepId: string) => {
      const id = randomUUID();
      const payload = { content: stepId };
      await store.createRun({
        id,
        input: payload,
        config: workflow.executionDefaults,
        definitionHash: workflow.definitionHash,
        definitionHashVersion: workflow.definitionHashVersion,
        materialization: stepMaterialization(payload, stepId),
        projectId,
        requestKey: id,
        userId,
        workflowId: workflow.id,
      });
      return id;
    };
    for (let index = 0; index < 4; index += 1) await queueStep(atlas, 'render-and-review-atlas');
    const claimOptions = {
      leaseMs: 60_000,
      supportedDefinitions: [definitionBoundary(atlas), definitionBoundary(lesson)],
      workerId: 'atlas-capacity-worker',
    };
    for (let index = 0; index < 3; index += 1) {
      expect((await store.steps.claimNext(claimOptions))?.workflowId).toBe(atlas.id);
    }
    const claimReservedSlot = () =>
      store.steps.claimNext({ ...claimOptions, playbackPreparation: 'skip-visuals' });
    await expect(claimReservedSlot()).resolves.toBeNull();
    const lessonRunId = await queueStep(lesson, 'generate-lesson');
    await expect(claimReservedSlot()).resolves.toMatchObject({ runId: lessonRunId });
  });

  test('deduplicates starts, resumes after atlas staging and adopts only the approved crop', async () => {
    const { sql, projectId, userId } = context;
    if (!sql) throw new Error('Workflow integration database is required.');
    const upload = vi.fn(async () => {});
    const store = new PostgresWorkflowStore({
      sqlClient: sql,
      enforceCurrentDefinitions: false,
      projectAssetStorage: { upload, download: async () => bytes, delete: async () => {} },
    });
    const api = createCourseVisualBankApi(registry, store);
    const persistence = store.courseVisualBankPersistence;
    const services = {
      ...persistence,
      plan: vi.fn(async () => ({
        briefs: [
          {
            lessonId: 'first',
            route: 'generated',
            fallbackRoute: 'none',
            reason: 'One example',
            subjectEn: 'Example',
            subjectTarget: 'Esempio',
            promptEn: 'Show the example',
            gridLayout: '4x4',
            commonsQuery: null,
          },
        ],
      })),
      imageAvailability: () => 'enabled',
      generateAtlas: vi.fn(async () => {
        await recordWorkflowAiUsage({ model: 'test-image', provider: 'openai', outputTokens: 7 });
        return { bytes, mediaType: 'image/png' as const };
      }),
      resolveCommons: async () => undefined,
      stageCrop: store.projectAssets.stage.bind(store.projectAssets),
      stageAtlas: vi
        .fn(persistence.stageAtlas)
        .mockRejectedValueOnce(
          Object.assign(new Error('Atlas transaction rolled back'), { code: '40001' })
        ),
      review: vi.fn<CourseVisualBankServices['review']>().mockResolvedValue({
        verdict: 'keep',
        suggestedMedium: 'generated',
        reason: 'Accurate',
        reasonCode: 'approved',
        bleedDetected: false,
      }),
      observe: vi.fn(),
    } satisfies CourseVisualBankServices;
    const request = { ...input, incarnationId };
    const starts = await Promise.all([api.start(request), api.start(request)]);
    const [first, second] = starts;
    const runId = first.run.id;
    expect(second.run.id).toBe(runId);
    expect(starts.filter(result => result.created)).toHaveLength(1);
    expect(await api.read(request)).toBeNull();

    let planningNodeId = '';
    async function runNext(expectedStep: string, workerId = 'before-restart') {
      const claim = await claimNextStep(store, definition, workerId);
      expect(claim?.nodeDefinitionId).toBe(expectedStep);
      if (!claim) throw new Error('Expected a workflow step.');
      if (expectedStep === 'plan-visual-briefs') planningNodeId = claim.nodeInstanceId;
      return runWorkflowStepClaim({ claim, registry, services, store });
    }
    await expect(runNext('plan-visual-briefs')).resolves.toMatchObject({ status: 'checkpointed' });
    await expect(runNext('pack-atlases')).resolves.toMatchObject({ status: 'checkpointed' });
    const recordResult = store.providerEffects.recordResult.bind(store.providerEffects);
    const resultWrite = vi
      .spyOn(store.providerEffects, 'recordResult')
      .mockImplementation(result => {
        if (result.idempotencyKey.endsWith(':provider:generate-atlas')) {
          throw new Error('Simulated interruption after durable atlas insert');
        }
        return recordResult(result);
      });
    // A hard process exit also loses the in-memory buffer the runner would otherwise flush.
    const flush = vi.spyOn(store, 'recordAiUsage').mockResolvedValue(undefined);
    await expect(runNext('render-and-review-atlas')).resolves.toMatchObject({
      status: 'failure-recorded',
    });
    resultWrite.mockRestore();
    flush.mockRestore();
    const [atlas] = await sql`
      select receipt, octet_length(bytes) as byte_size
      from public.workflow_course_visual_atlases where run_id = ${runId}
    `;
    expect(atlas?.byte_size).toBe(bytes.length);
    expect(JSON.stringify(atlas?.receipt).length).toBeLessThan(2_048);
    expect(services.review).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    const [failure] = await sql`
      select error from public.workflow_node_attempts where run_id = ${runId} and status = 'failed'
    `;
    expect(failure?.error).toMatchObject({ code: 'course_visual_atlas_failed' });
    expect(JSON.stringify(failure?.error)).not.toContain('Simulated interruption');
    await sql`update public.workflow_node_runs set available_at = now() where run_id = ${runId} and status = 'retrying'`;

    const readAtlasUsage = () => sql`
      select id, attempt_number, output_tokens::float8
      from public.workflow_ai_usage where run_id = ${runId} and model = 'test-image'
    `;
    const usageAfterInterruption = await readAtlasUsage();
    await expect(runNext('render-and-review-atlas', 'after-restart')).resolves.toMatchObject({
      status: 'checkpointed',
    });
    await expect(readAtlasUsage()).resolves.toEqual([
      { id: expect.any(String), attempt_number: 1, output_tokens: 7 },
    ]);
    await expect(readAtlasUsage()).resolves.toEqual(usageAfterInterruption);
    await expect(runNext('commit-visual-bank', 'after-restart')).resolves.toMatchObject({
      status: 'checkpointed',
    });
    expect(services.generateAtlas).toHaveBeenCalledTimes(1);
    expect(services.stageAtlas.mock.calls.map(([staged]) => staged.bytes)).toEqual([bytes, bytes]);
    expect(services.review).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
    const bank = await api.read(request);
    expect(bank?.atlasCleanup).toEqual([{ batchId: '1', cleanup: 'reclaimed' }]);
    expect(bank?.entries[0]).toMatchObject({
      status: 'ready',
      subjectTarget: 'Esempio',
      approved: {
        provenance: { kind: 'generated', credit: 'AI illustration' },
        asset: { mediaType: 'image/webp' },
      },
    });
    const panel = bank?.entries[0];
    if (panel?.status !== 'ready') throw new Error('Expected the saved panel.');
    const project = {
      id: projectId,
      version: '1',
      createdAt: '2026-12-01',
      updatedAt: '2026-12-01',
      lastOpenedAt: '2026-12-01',
    };
    const consumer = createCourseBankConsumers(api, store.projectAssets, {
      loadProjectWithRevision: async () => ({ snapshot: project, revision: 1, incarnationId }),
    });
    const provider = vi
      .spyOn(structuredGeneration, 'generateStructuredOutput')
      .mockImplementationOnce(async () => {
        await recordWorkflowAiUsage({
          model: 'luna-alignment',
          provider: 'openrouter',
          inputTokens: 7,
        });
        return { chosen: 0 };
      });
    const logs = vi.spyOn(console, 'info');
    try {
      await runWithWorkflowAttemptMetering(
        {
          runId,
          nodeInstanceId: planningNodeId,
          attemptNumber: 1,
          record: usage => store.recordAiUsage(usage),
        },
        () =>
          consumer.annotateBankPanel({
            target: { projectId, userId, sectionId: 'first' },
            consumerRunId: runId,
            entry: panel,
            narration: 'An example',
            visualTarget: 'Example',
            provider: 'openrouter',
            signal: new AbortController().signal,
          })
      );
      const usage = await sql`
        select decision_id, call_role, input_tokens
        from public.workflow_ai_usage where run_id = ${runId} and model = 'luna-alignment'
      `;
      expect(usage).toEqual([
        {
          decision_id: expect.stringMatching(/^[a-f0-9-]{36}$/u),
          call_role: 'studio-selection',
          input_tokens: 7,
        },
      ]);
      expect(logs).toHaveBeenCalledWith(
        '[course-visual-bank] Panel alignment',
        expect.objectContaining({
          runId,
          briefId: panel.briefId,
          decisionId: usage[0]?.decision_id,
        })
      );
    } finally {
      provider.mockRestore();
      logs.mockRestore();
    }
    const previousSnapshot = {
      ...project,
      learningPlan: {
        sections: [
          {
            kind: 'lesson',
            id: 'first',
            generatedVisuals: [
              {
                id: 'panel',
                slotId: 'slot',
                createdAt: '2026-12-01T00:00:00.000Z',
                render: {
                  kind: 'image',
                  asset: panel.approved.asset,
                  provenance: panel.approved.provenance,
                },
              },
            ],
          },
        ],
      },
    };
    await expect(
      sql.begin(transaction =>
        reconcileProjectAssets(transaction, {
          projectId,
          userId,
          previousSnapshot,
          snapshot: project,
        })
      )
    ).resolves.toBe(0);
    expect(
      await sql`select media_type, state from public.project_assets where workflow_run_id = ${runId}`
    ).toEqual([{ media_type: 'image/webp', state: 'active' }]);
    expect(
      await sql`select receipt from public.workflow_course_visual_atlases where run_id = ${runId}`
    ).toHaveLength(0);
  });

  test.each([
    false,
    true,
  ])('recovers paid panel work after cancellation (interrupted atlas: %s)', async interrupted => {
    const { sql } = context;
    if (!sql) throw new Error('Workflow integration database is required.');
    const store = new PostgresWorkflowStore({
      sqlClient: sql,
      enforceCurrentDefinitions: false,
      projectAssetStorage: {
        upload: async () => {},
        download: async () => bytes,
        delete: async () => {},
      },
    });
    const persistence = store.courseVisualBankPersistence;
    const api = createCourseVisualBankApi(registry, store, {
      readRecovery: persistence.readRecovery,
      imageAvailability: () => 'enabled',
    });
    const request = { ...input, incarnationId, planRevision: interrupted ? 5 : 4 };
    const services = {
      ...persistence,
      plan: vi.fn(async () => ({
        briefs: ['first crop', 'second crop'].map(subject => ({
          lessonId: 'first',
          route: 'generated',
          fallbackRoute: 'none',
          reason: 'One example',
          subjectEn: subject,
          subjectTarget: subject,
          promptEn: 'Show the example',
          gridLayout: '4x4',
          commonsQuery: null,
        })),
      })),
      imageAvailability: () => 'enabled',
      generateAtlas: vi.fn(async () => {
        await recordWorkflowAiUsage({
          model: 'gpt-image-2.6-sunburst',
          provider: 'openai',
          inputTextTokens: 8,
          inputImageTokens: 3,
          outputImageTokens: 7,
          estimatedCostUsd: 0.000274,
          costSource: 'estimated',
        });
        return { bytes, mediaType: 'image/png' as const };
      }),
      resolveCommons: async () => undefined,
      stageCrop: store.projectAssets.stage.bind(store.projectAssets),
      review: vi
        .fn<CourseVisualBankServices['review']>()
        .mockImplementation(async ({ panelIndex }) => {
          if (panelIndex === 0)
            return {
              verdict: 'drop',
              suggestedMedium: 'none',
              reason: 'Wrong subject',
              reasonCode: 'accuracy',
              bleedDetected: false,
            };
          if (interrupted) throw new Error('Interrupted second review');
          return {
            verdict: 'keep',
            suggestedMedium: 'generated',
            reason: 'Accurate',
            reasonCode: 'approved',
            bleedDetected: false,
          };
        }),
      observe: vi.fn(),
    } satisfies CourseVisualBankServices;
    const { run } = await api.start(request);
    const next = async (id: string, expectedNode: string) => {
      const claim = await claimNextStep(store, definition, 'bank-recovery-worker');
      expect(claim).toMatchObject({ runId: id, nodeDefinitionId: expectedNode });
      if (!claim) throw new Error('Expected a workflow step.');
      return runWorkflowStepClaim({ claim, registry, services, store });
    };
    await next(run.id, 'plan-visual-briefs');
    await next(run.id, 'pack-atlases');
    await expect(next(run.id, 'render-and-review-atlas')).resolves.toMatchObject({
      status: interrupted ? 'failure-recorded' : 'checkpointed',
    });
    const [usage] = await sql`
      select input_text_tokens::float8, input_image_tokens::float8, output_image_tokens::float8,
        estimated_cost_usd::float8, provider_cost
      from public.workflow_ai_usage where run_id = ${run.id}
    `;
    expect(usage).toEqual({
      input_text_tokens: 8,
      input_image_tokens: 3,
      output_image_tokens: 7,
      estimated_cost_usd: 0.000274,
      provider_cost: null,
    });
    await sql`update public.workflow_node_runs set status = 'cancelled'
      where run_id = ${run.id} and status in ('retrying', 'queued')`;
    await sql`update public.workflow_runs set status = 'cancelled', completed_at = now()
      where id = ${run.id}`;
    const recovered = await api.start(request);
    expect(recovered.created).toBe(true);
    expect(recovered.run.input).toMatchObject({
      recovery: {
        complete: true,
        entries: [
          { status: 'dropped', luna: { verdict: 'drop' } },
          { status: interrupted ? 'pending' : 'ready' },
        ],
      },
    });
    await next(recovered.run.id, 'plan-visual-briefs');
    await next(recovered.run.id, 'pack-atlases');
    if (interrupted) {
      services.review.mockResolvedValueOnce({
        verdict: 'keep',
        suggestedMedium: 'generated',
        reason: 'Accurate',
        reasonCode: 'approved',
        bleedDetected: false,
      });
      await next(recovered.run.id, 'render-and-review-atlas');
    }
    await next(recovered.run.id, 'commit-visual-bank');
    await expect(api.read(request)).resolves.toMatchObject({
      entries: [{ status: 'dropped', luna: { verdict: 'drop' } }, { status: 'ready' }],
    });
    expect(services.plan).toHaveBeenCalledOnce();
    expect(services.generateAtlas).toHaveBeenCalledTimes(interrupted ? 2 : 1);
  });

  test('recovers only the verified image staged for the same run, node and role', async () => {
    const { sql, projectId, userId } = context;
    if (!sql) throw new Error('Workflow integration database is required.');
    const objects = new Map<string, Uint8Array>();
    const store = new PostgresWorkflowStore({
      sqlClient: sql,
      enforceCurrentDefinitions: false,
      projectAssetStorage: {
        upload: vi
          .fn(async (path: string, raster: Uint8Array) => {
            objects.set(path, raster);
          })
          .mockRejectedValueOnce(new ProjectSourceStorageError('upload-failed', 503)),
        download: async path => {
          const object = objects.get(path);
          if (!object) throw new ProjectSourceStorageError('download-failed', 404);
          return object;
        },
        delete: async () => {},
      },
    });
    const { run } = await createCourseVisualBankApi(registry, store).start({
      ...input,
      incarnationId,
      planRevision: 3,
    });
    const claim = await claimNextStep(store, definition, 'stage-asset');
    if (!claim || claim.runId !== run.id) throw new Error('Expected the new bank claim.');
    const owner = {
      runId: run.id,
      nodeInstanceId: claim.nodeInstanceId,
      projectId,
      userId,
      idempotencyKey: 'embedded-image',
      signal: new AbortController().signal,
    };

    await expect(
      store.projectAssets.stage({ ...owner, bytes, mediaType: 'image/png' })
    ).rejects.toMatchObject({ code: 'upload-failed' });
    await expect(store.projectAssets.recoverStaged(owner)).resolves.toBeNull();

    const assetRef = await store.projectAssets.stage({ ...owner, bytes, mediaType: 'image/png' });
    await expect(store.projectAssets.recoverStaged(owner)).resolves.toEqual({ assetRef, bytes });
    await expect(
      store.projectAssets.recoverStaged({ ...owner, idempotencyKey: 'another-role' })
    ).resolves.toBeNull();
    for (const path of objects.keys()) objects.set(path, new Uint8Array([0]));
    await expect(store.projectAssets.recoverStaged(owner)).rejects.toMatchObject({
      code: 'integrity-mismatch',
    });
  });

  test('reclaims transient bytes when a run ends and rejects a late stage', async () => {
    const { sql } = context;
    if (!sql) throw new Error('Workflow integration database is required.');
    const store = new PostgresWorkflowStore({
      sqlClient: sql,
      enforceCurrentDefinitions: false,
      projectAssetStorage: {
        upload: async () => {},
        download: async () => bytes,
        delete: async () => {},
      },
    });
    const { run } = await createCourseVisualBankApi(registry, store).start({
      ...input,
      incarnationId,
      planRevision: 2,
    });
    const staged = {
      batchId: '1',
      runId: run.id,
      bytes,
      receipt: {
        assetRef: JSON.stringify([run.id, '1']),
        sha256: atlasHash(bytes),
        mediaType: 'image/png' as const,
        width: canvas.width,
        height: canvas.height,
      },
    };
    await sql`update public.workflow_runs set status = 'running' where id = ${run.id} and workflow_id = ${COURSE_VISUAL_BANK_WORKFLOW_ID}`;
    const { stageAtlas, readAtlasReceipt } = store.courseVisualBankPersistence;
    await expect(stageAtlas(staged)).resolves.toEqual(staged.receipt);
    await sql`update public.workflow_runs set status = 'cancelled', completed_at = now() where id = ${run.id}`;
    expect(await readAtlasReceipt(staged)).toBeUndefined();
    await expect(stageAtlas(staged)).rejects.toThrow();
  });
});
