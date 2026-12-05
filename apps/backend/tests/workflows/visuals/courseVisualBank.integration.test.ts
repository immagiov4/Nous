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
  setupPostgresWorkflowIntegrationContext,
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
  beforeAll(() => setupPostgresWorkflowIntegrationContext(context));
  afterAll(async () => {
    const { sql, userId, projectId } = context;
    if (!sql) return;
    await sql`delete from public.project_assets where user_id = ${userId} and project_id = ${projectId}`;
    await teardownPostgresWorkflowIntegrationContext(context);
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
      generateAtlas: vi.fn(async () => ({ bytes, mediaType: 'image/png' as const })),
      resolveCommons: async () => undefined,
      stageCrop: store.projectAssets.stage.bind(store.projectAssets),
      stageAtlas: vi.fn(persistence.stageAtlas).mockImplementationOnce(async staged => {
        await persistence.stageAtlas(staged);
        throw new Error('Simulated interruption after durable atlas insert');
      }),
      review: vi.fn<CourseVisualBankServices['review']>().mockResolvedValue({
        verdict: 'keep',
        suggestedMedium: 'generated',
        reason: 'Accurate',
        reasonCode: 'approved',
        bleedDetected: false,
      }),
      observe: vi.fn(),
    } satisfies CourseVisualBankServices;
    const starts = await Promise.all([api.start(input), api.start(input)]);
    const [first, second] = starts;
    const runId = first.run.id;
    expect(second.run.id).toBe(runId);
    expect(starts.filter(result => result.created)).toHaveLength(1);
    expect(await api.read(input)).toBeNull();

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
    await expect(runNext('render-and-review-atlas')).resolves.toMatchObject({
      status: 'failure-recorded',
    });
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

    await expect(runNext('render-and-review-atlas', 'after-restart')).resolves.toMatchObject({
      status: 'checkpointed',
    });
    await expect(runNext('commit-visual-bank', 'after-restart')).resolves.toMatchObject({
      status: 'checkpointed',
    });
    expect(services.generateAtlas).toHaveBeenCalledTimes(1);
    expect(services.review).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
    const bank = await api.read(input);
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
      loadProject: async () => project,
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
