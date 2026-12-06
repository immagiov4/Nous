import { randomUUID } from 'node:crypto';
import postgres, { type TransactionSql } from 'postgres';
import { describe, expect, test, vi } from 'vitest';
import { findProjectLessonSection } from '../../../src/projects/lessons/projectLesson.js';
import { PostgresProjectStore } from '../../../src/projects/persistence/postgresProjectStore.js';
import { applyProjectPatch } from '../../../src/projects/persistence/projectPatch.js';
import type { ProjectSnapshot } from '../../../src/projects/persistence/types.js';
import { normalizeLessonStructure } from '../../../src/services/lesson-generation/lessonGenerationNormalization.js';
import {
  buildLessonGenerationSourceFingerprint,
  buildLessonGenerationTargetFingerprint,
} from '../../../src/workflows/lesson/lessonGenerationAuthority.js';
import {
  buildLessonGenerationCommitPatch,
  buildLessonGenerationUndoPatch,
  buildSublessonCommitPatch,
  buildSublessonUndoPatch,
  createLessonPersistenceStage,
  createLessonResultFinalizer,
  PostgresLessonGenerationPersistence,
  ProjectLessonGenerationTargetError,
} from '../../../src/workflows/lesson/lessonGenerationPersistence.js';
import { readCompletedResult } from '../../../src/workflows/lesson/lessonGenerationStageServices.js';
import {
  LessonPersistenceStateSchema,
  LessonVisualsStateSchema,
  SublessonReadyStateSchema,
} from '../../../src/workflows/lesson/lessonGenerationWorkflowContract.js';
import { materializeWorkflowStart } from '../../../src/workflows/persistence/materialization.js';
import { runWorkflowStepClaim } from '../../../src/workflows/runtime/workflowStepRunner.js';
import { WorkflowExecutionDefaultsSchema } from '../../../src/workflows/shared/config.js';
import {
  createWorkflowRegistry,
  step,
  workflow,
} from '../../../src/workflows/shared/definition.js';
import { snapshotImmutableJson } from '../../../src/workflows/shared/jsonSnapshot.js';
import { InMemoryProjectStore } from '../../helpers/inMemoryProjectStore.js';
import { preparedPlayback } from '../../helpers/lessonPlayback.js';
import {
  claimNextStep,
  createStore,
} from '../persistence/postgresWorkflowStore.integration.fixture.js';

const NOW = '2026-07-29T22:30:00.000Z';
const PDF_ASSET_ID = 'a'.repeat(64);
const UNUSED_PDF_ASSET_ID = 'b'.repeat(64);
const VISUAL_ASSET_ID = 'c'.repeat(64);
const UNUSED_VISUAL_ASSET_ID = 'd'.repeat(64);
const OTHER_ASSET_ID = 'e'.repeat(64);
const PDF_PLACEHOLDER = '{{PDF_IMAGE:pdf-new|alt=Nuova}}';

const asset = (id: string) => ({
  byteSize: 5,
  hash: id,
  id,
  mediaType: 'image/png',
});

const project = (): ProjectSnapshot => ({
  createdAt: '2026-07-29T20:00:00.000Z',
  documentAssets: {
    imageCount: 2,
    kind: 'pdf',
    parsedAt: '2026-07-29T20:00:00.000Z',
    usedImages: [
      {
        asset: asset('f'.repeat(64)),
        id: 'pdf-old',
        sourceOrder: 1,
        textAfter: '',
        textBefore: '',
      },
      {
        asset: asset(OTHER_ASSET_ID),
        id: 'pdf-other',
        sourceOrder: 2,
        textAfter: '',
        textBefore: '',
      },
    ],
  },
  id: 'project-1',
  lastOpenedAt: '2026-07-29T20:00:00.000Z',
  learningPlan: {
    modules: [
      {
        children: [
          {
            content: 'Lezione precedente',
            contentBlocks: [{ markdown: 'Lezione precedente', type: 'markdown' }],
            description: 'Descrizione',
            id: 'lesson-1',
            imageRefs: [{ alt: 'Vecchia', assetId: 'pdf-old' }],
            kind: 'lesson',
            lastGenerationRunId: 'run-old',
            learningAids: [],
            quiz: [],
            title: 'Lezione',
          },
          {
            id: 'lesson-2',
            imageRefs: [{ alt: 'Altra', assetId: 'pdf-other' }],
            kind: 'lesson',
            title: 'Altra lezione',
          },
        ],
        id: 'module-1',
        title: 'Modulo',
      },
    ],
    title: 'Corso',
  },
  researchDossiersBySectionId: {
    'lesson-1': { customMetadata: 'preserve-me', sectionId: 'lesson-1' },
    'lesson-2': { customMetadata: 'concurrent-dossier', sectionId: 'lesson-2' },
  },
  source: { kind: 'document', ref: { hash: '1'.repeat(64), id: 'source-1' } },
  sourceKind: 'document',
  updatedAt: '2026-07-29T20:00:00.000Z',
  userProfile: { language: 'Italiano' },
  version: '4.1',
});

const visualsState = (snapshot: ProjectSnapshot) =>
  LessonVisualsStateSchema.parse({
    content: `## Lezione\n\n${PDF_PLACEHOLDER}\n\nContenuto nuovo.`,
    contentBlocks: [
      { markdown: `## Lezione\n\n${PDF_PLACEHOLDER}\n\nContenuto nuovo.`, type: 'markdown' },
      { slotId: 'visual-1', type: 'generated-visual', visualId: 'visual-1' },
    ],
    discoveredYoutubeSources: [],
    documentAssetOwners: [
      {
        assetIds: [PDF_ASSET_ID, UNUSED_PDF_ASSET_ID],
        nodeInstanceId: 'root/stage-document-sources',
      },
    ],
    documentAssets: {
      imageCount: 1,
      kind: 'pdf',
      parsedAt: NOW,
      usedImages: [
        {
          asset: asset(PDF_ASSET_ID),
          id: 'pdf-new',
          sourceOrder: 1,
          textAfter: '',
          textBefore: '',
        },
      ],
    },
    documentSourceHash: '1'.repeat(64),
    draft: {
      contentBlocks: [{ markdown: '## Lezione\n\nContenuto nuovo.', type: 'markdown' }],
      generatedVisuals: [],
      imageRefs: [],
    },
    existingDossierJson: JSON.stringify(snapshot.researchDossiersBySectionId?.['lesson-1']),
    existingSources: [],
    generatedVisuals: [
      {
        createdAt: NOW,
        id: 'visual-1',
        render: { asset: asset(VISUAL_ASSET_ID), kind: 'image' },
        slotId: 'visual-1',
      },
    ],
    imageRefs: [{ alt: 'Nuova', anchorHeading: 'Lezione', assetId: 'pdf-new' }],
    learningAids: [],
    lessonInputData: {
      description: 'Descrizione',
      imageCandidates: [],
      instructionPacks: [],
      language: 'Italiano',
      pedagogicalContext: '',
      previousLessonTitles: [],
      sectionTitle: 'Lezione',
      sourceContext: 'Fonte originale',
    },
    lessonSources: [],
    originalSources: [],
    pdfImages: [],
    quiz: [],
    request: {
      forceRegenerate: true,
      projectId: 'project-1',
      sectionId: 'lesson-1',
      userId: 'user-1',
    },
    requiresCoverageAssessment: false,
    research: {
      context: '',
      summary: {
        avoidOversimplifying: [],
        controversies: [],
        difficultSteps: [],
        factualSummary: 'Sintesi verificata.',
        keyExamples: [],
        recentDevelopments: [],
        sources: [],
      },
      youtube: null,
    },
    sourceFingerprint: buildLessonGenerationSourceFingerprint(snapshot, 'lesson-1'),
    stage: 'visuals',
    targetFingerprint: buildLessonGenerationTargetFingerprint(snapshot, 'lesson-1'),
    visualAssetOwners: [
      {
        assetIds: [VISUAL_ASSET_ID, UNUSED_VISUAL_ASSET_ID],
        nodeInstanceId: 'root/render-visuals/item:visual-1/render',
      },
    ],
    visualPlanningDecision: {
      initial: { outcome: 'none', plans: [], rationale: 'Nessun altro visuale.' },
      reviewed: { outcome: 'none', plans: [], rationale: 'Nessun altro visuale.' },
      reviewedAt: NOW,
    },
    warnings: [],
    youtubePlanning: { courseTitle: 'Corso', keyConcepts: [] },
  });

const context = (input: ReturnType<typeof visualsState>) => ({
  attemptNumber: 1,
  config: {} as never,
  execution: { nodeInstanceId: 'root/persist-lesson', runId: 'run-new' },
  idempotencyKey: 'persist-key',
  input,
  retryFeedback: '',
  signal: new AbortController().signal,
});

describe('durable lesson generation persistence', () => {
  test.runIf(process.env.RUN_SUPABASE_LOCAL_TESTS === '1')(
    'commits an embedded-image rollback row through the migrated PostgreSQL checkpoint',
    async () => {
      const sql = postgres(
        process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
      );
      const userId = randomUUID();
      const runId = randomUUID();
      const projectId = randomUUID();
      const projectStore = new PostgresProjectStore(undefined, sql);
      const store = createStore(sql);
      const persistence = store.lessonGenerationPersistence;
      try {
        await sql`
          insert into auth.users (id, aud, role, created_at, updated_at)
          values (${userId}, 'authenticated', 'authenticated', now(), now())
        `;
        const { snapshot } = await projectStore.saveProject(userId, {
          ...project(),
          id: projectId,
          source: null,
          documentAssets: {
            imageCount: 1,
            kind: 'pdf',
            usedImages: [{ id: 'pdf-old', dataUrl: 'data:image/png;base64,cHJldmlvdXM=' }],
          },
        });
        const input = LessonVisualsStateSchema.parse({
          ...visualsState(snapshot),
          content: 'Regenerated lesson text',
          contentBlocks: [{ type: 'markdown', markdown: 'Regenerated lesson text' }],
          documentAssetOwners: [],
          documentAssets: null,
          generatedVisuals: [],
          imageRefs: [],
          request: { forceRegenerate: true, projectId, sectionId: 'lesson-1', userId },
          visualAssetOwners: [],
        });
        const build = createLessonPersistenceStage({
          loadProject: projectStore.loadProject.bind(projectStore),
          now: () => NOW,
        });
        const registry = createWorkflowRegistry();
        const definition = registry.register({
          current: workflow({
            compatibilityId: 'test-v1',
            configSchema: WorkflowExecutionDefaultsSchema,
            executionDefaults: { maxAttempts: 1, timeoutMs: 60_000 },
            id: 'lesson-document-asset-rollback-contract',
            inputSchema: LessonVisualsStateSchema,
            outputSchema: LessonPersistenceStateSchema,
            root: step({
              id: 'persist-reviewed-lesson',
              inputSchema: LessonVisualsStateSchema,
              outputSchema: LessonPersistenceStateSchema,
              run: ({ input, execution }) => build({ ...context(input), execution }, true),
              commit: ({ execution, input, output, transaction }) =>
                persistence.persistLesson({ execution, input, output, transaction }),
            }),
          }),
        }).current;
        const config = definition.executionDefaults;
        await store.createRun({
          config,
          definitionHash: definition.definitionHash,
          definitionHashVersion: definition.definitionHashVersion,
          id: runId,
          input,
          materialization: materializeWorkflowStart(definition, input, { resolvedConfig: config }),
          projectId,
          requestKey: runId,
          userId,
          workflowId: definition.id,
        });
        const claim = await claimNextStep(store, definition, 'lesson-rollback-contract');
        if (!claim) throw new Error('Expected the lesson persistence claim.');
        await expect(
          runWorkflowStepClaim({ claim, registry, services: {}, store })
        ).resolves.toMatchObject({
          status: 'checkpointed',
        });
        const committed = await projectStore.loadProject(userId, projectId);
        expect(committed && findProjectLessonSection(committed, 'lesson-1')).toMatchObject({
          content: input.content,
          lastGenerationRunId: runId,
        });
        expect(committed?.documentAssets).toMatchObject({ usedImages: [] });
        const [record] = await sql`
          select node.output, rollback.document_assets_json::jsonb as assets
          from public.workflow_node_runs node
          join public.lesson_document_asset_rollbacks rollback using (run_id, node_instance_id)
          where node.run_id = ${runId} and node.node_instance_id = ${claim.nodeInstanceId}
        `;
        expect(record?.assets).toEqual(snapshot.documentAssets);
        await persistence.undoLesson({
          ...context(input),
          execution: { runId, nodeInstanceId: claim.nodeInstanceId },
          output: LessonPersistenceStateSchema.parse(record?.output),
        });
        const restored = await projectStore.loadProject(userId, projectId);
        expect(restored && findProjectLessonSection(restored, 'lesson-1')).toMatchObject({
          content: 'Lezione precedente',
        });
        expect(restored?.documentAssets).toEqual(snapshot.documentAssets);
      } finally {
        try {
          await sql`delete from auth.users where id = ${userId}`;
        } finally {
          await sql.end();
        }
      }
    }
  );

  test('saves regenerated text through a durable checkpoint and restores a previous embedded image', async () => {
    const dataUrl = 'data:image/png;base64,cHJldmlvdXM=';
    const siblingDataUrl = 'data:image/png;base64,b3RoZXI=';
    const unusedDataUrl = 'data:image/png;base64,dW51c2Vk';
    const snapshot = project();
    snapshot.documentAssets = {
      kind: 'pdf',
      imageCount: 3,
      usedImages: [
        { id: 'pdf-old', dataUrl },
        { id: 'pdf-other', dataUrl: siblingDataUrl },
        { id: 'pdf-unused', dataUrl: unusedDataUrl },
      ],
    };
    const input = visualsState(snapshot);
    const stage = {
      ...context(input),
      execution: { nodeInstanceId: 'root/persist-reviewed-lesson', runId: 'run-new' },
    };
    const store = new InMemoryProjectStore();
    store.seedProject(input.request.userId, snapshot);
    let rollbackJson: unknown;
    const transaction = vi.fn(async (query: TemplateStringsArray, ...values: unknown[]) => {
      if (query[0].includes('insert into public.lesson_document_asset_rollbacks')) {
        rollbackJson = values[2];
        return [];
      }
      if (query[0].includes('from public.lesson_document_asset_rollbacks')) {
        return rollbackJson === undefined ? [] : [{ document_assets_json: rollbackJson }];
      }
      throw new Error('Unexpected SQL in lesson checkpoint test.');
    }) as unknown as TransactionSql;
    const persistence = new PostgresLessonGenerationPersistence({
      appendRevision: vi.fn(async () => {}),
      assets: { adoptNodeAssets: vi.fn(async () => []) },
      patchProject: store.patchProjectInTransaction,
      sql: { begin: vi.fn(async operation => operation(transaction)) } as never,
    });
    const build = createLessonPersistenceStage({
      loadProject: store.loadProject.bind(store),
      now: () => NOW,
    });
    const output = snapshotImmutableJson(await build(stage, true));

    await persistence.persistLesson({
      execution: stage.execution,
      input,
      output,
      publishRevision: true,
      transaction,
    });
    const read = () => store.loadProject(input.request.userId, input.request.projectId);
    const committed = await store.loadProjectWithRevision(
      input.request.userId,
      input.request.projectId
    );
    if (!committed) throw new Error('Expected the saved project.');
    expect(committed.snapshot.learningPlan?.modules?.[0]?.children?.[0]?.lastGenerationRunId).toBe(
      stage.execution.runId
    );
    expect(committed.snapshot.documentAssets).toMatchObject({
      usedImages: [
        expect.objectContaining({ id: 'pdf-new' }),
        { id: 'pdf-other', dataUrl: siblingDataUrl },
      ],
    });
    const reviewedResult = readCompletedResult(
      committed.snapshot,
      input.request.sectionId,
      committed.revision
    );
    const finalize = createLessonResultFinalizer({
      loadProjectWithRevision: store.loadProjectWithRevision.bind(store),
    });
    const expectedAssets = { usedImages: [expect.objectContaining({ id: 'pdf-new' })] };
    expect(snapshotImmutableJson(reviewedResult)?.result.documentAssets).toMatchObject(
      expectedAssets
    );
    const historicalResult = await finalize({ ...stage, input: output });
    expect(snapshotImmutableJson(historicalResult).documentAssets).toMatchObject(expectedAssets);

    await persistence.undoLesson({ ...stage, output });
    const restored = await read();
    expect(restored?.learningPlan?.modules?.[0]?.children?.[0]?.content).toBe('Lezione precedente');
    expect(restored?.documentAssets).toEqual(snapshot.documentAssets);
  });

  test('preserves quiz explanation through normalization, workflow state and the saved project', async () => {
    const snapshot = project();
    const quiz = {
      correctIndex: 1,
      exerciseType: 'application-card',
      explanation: 'La massa rimane uguale mentre il volume aumenta.',
      options: ['Aumenta', 'Diminuisce', 'Resta uguale', 'Si annulla'],
      question: 'Come cambia la concentrazione aggiungendo solo acqua?',
    };
    const normalized = normalizeLessonStructure({
      availableImages: [],
      draft: {
        contentBlocks: [
          { markdown: 'La concentrazione confronta massa e volume.', type: 'markdown' },
          { quiz, type: 'inline-quiz' },
        ],
        generatedVisuals: [],
        imageRefs: [],
      },
      generatedAt: NOW,
      sectionDescription: 'Rapporti',
      sectionTitle: 'Concentrazione',
      sources: [],
      visualsBySlotId: new Map(),
    });
    const input = LessonVisualsStateSchema.parse({ ...visualsState(snapshot), ...normalized });
    const state = await createLessonPersistenceStage({
      loadProject: vi.fn().mockResolvedValue(snapshot),
      now: () => NOW,
    })(context(input));
    const patch = buildLessonGenerationCommitPatch(
      { revision: 4, snapshot },
      input,
      state,
      context(input).execution
    );
    const saved = applyProjectPatch(snapshot, patch, NOW);
    const savedLesson = findProjectLessonSection(saved, 'lesson-1');
    expect(savedLesson).toMatchObject({
      content: 'La concentrazione confronta massa e volume.',
      contentBlocks: normalized.contentBlocks,
      quiz: [quiz],
    });
  });

  test('regeneration clears learner state only at commit and restores it on compensation', async () => {
    const snapshot = project();
    const lesson = findProjectLessonSection(snapshot, 'lesson-1');
    if (!lesson) throw new Error('Missing test lesson.');
    const annotations = [{ id: 'highlight-1', quote: 'Lezione precedente', note: 'Remember this' }];
    const quizState = { answers: [1, 0], isSubmitted: true };
    const quiz = { question: 'Previous?', options: ['A', 'B'], correctIndex: 1 };
    Object.assign(lesson, {
      annotations,
      quizState,
      quiz: [quiz, quiz],
      contentBlocks: [
        { type: 'markdown', markdown: 'Lezione precedente' },
        { type: 'inline-quiz', quiz },
        { type: 'inline-quiz', quiz },
      ],
    });
    const original = structuredClone(snapshot);
    const input = visualsState(snapshot);
    const execution = context(input).execution;
    const state = await createLessonPersistenceStage({
      loadProject: vi.fn().mockResolvedValue(snapshot),
      now: () => NOW,
    })(context(input));
    expect(snapshot).toEqual(original);
    const committed = applyProjectPatch(
      snapshot,
      buildLessonGenerationCommitPatch({ revision: 4, snapshot }, input, state, execution),
      NOW
    );
    expect(findProjectLessonSection(committed, 'lesson-1')).toMatchObject({ annotations: [] });
    expect(findProjectLessonSection(committed, 'lesson-1')?.quizState).toBeUndefined();
    expect(findProjectLessonSection(committed, 'lesson-2')).toEqual(
      findProjectLessonSection(original, 'lesson-2')
    );
    const restored = applyProjectPatch(
      committed,
      buildLessonGenerationUndoPatch(
        { revision: 5, snapshot: committed },
        input,
        state,
        execution
      ) ?? {},
      NOW
    );
    expect(findProjectLessonSection(restored, 'lesson-1')).toMatchObject({
      annotations,
      quizState,
    });
    expect(
      buildLessonGenerationUndoPatch({ revision: 6, snapshot: restored }, input, state, execution)
    ).toBeNull();
  });

  test('learner edits after commit do not fail finalization and compensation restores the replaced state', async () => {
    const snapshot = project();
    const oldAnnotations = [{ id: 'old', note: 'Previous note' }];
    const oldQuiz = { answers: [1], isSubmitted: true };
    const original = findProjectLessonSection(snapshot, 'lesson-1');
    if (!original) throw new Error('Missing lesson');
    const quiz = { question: 'Previous?', options: ['A', 'B', 'C', 'D'], correctIndex: 1 };
    Object.assign(original, {
      annotations: oldAnnotations,
      quizState: oldQuiz,
      quiz: [quiz],
      contentBlocks: [
        { type: 'markdown', markdown: 'Lezione precedente' },
        { type: 'inline-quiz', quiz },
      ],
    });
    const input = visualsState(snapshot);
    input.contentBlocks.push({ type: 'inline-quiz', quiz });
    input.quiz = [quiz];
    const execution = context(input).execution;
    const state = await createLessonPersistenceStage({
      loadProject: async () => snapshot,
      now: () => NOW,
    })(context(input));
    const committed = applyProjectPatch(
      snapshot,
      buildLessonGenerationCommitPatch({ snapshot, revision: 4 }, input, state, execution),
      NOW
    );
    const answered = applyProjectPatch(
      committed,
      {
        section: {
          sectionId: 'lesson-1',
          annotations: [{ id: 'new', note: 'New note' }],
          quizState: { answers: [2], isSubmitted: false },
        },
      },
      NOW
    );
    const finalize = createLessonResultFinalizer({
      loadProjectWithRevision: async () => ({ snapshot: answered, revision: 6 }),
    });
    await expect(finalize({ ...context(input), input: state })).resolves.toMatchObject({
      projectRevision: 6,
    });
    const undo = buildLessonGenerationUndoPatch(
      { snapshot: answered, revision: 6 },
      input,
      state,
      execution
    );
    expect(
      findProjectLessonSection(applyProjectPatch(answered, undo ?? {}, NOW), 'lesson-1')
    ).toMatchObject({ annotations: oldAnnotations, quizState: oldQuiz });
  });

  test('inserts a sublesson after the complete parent subtree and removes it on undo', () => {
    const snapshot = project();
    snapshot.activeSectionId = 'lesson-1';
    const module = snapshot.learningPlan?.modules?.[0];
    if (!module?.children) throw new Error('Missing test module.');
    module.children.splice(1, 0, {
      id: 'lesson-1-child',
      kind: 'lesson',
      parentId: 'lesson-1',
      title: 'Approfondimento esistente',
    });
    module.children.push({ id: 'exercise-1', kind: 'exercise', title: 'Laboratorio' });
    const state = SublessonReadyStateSchema.parse({
      createdDocumentIndex: null,
      parentSectionId: 'lesson-1',
      previousActiveSectionId: 'lesson-1',
      projectRevision: 4,
      request: {
        forceRegenerate: false,
        projectId: 'project-1',
        sectionId: 'sublesson-1',
        userId: 'user-1',
      },
      section: {
        contextPrompt: 'Approfondisci.',
        description: 'Nuovo approfondimento.',
        id: 'sublesson-1',
        isCompleted: false,
        kind: 'lesson',
        parentId: 'lesson-1',
        title: 'Nuovo approfondimento',
        type: 'deep-dive',
      },
      stage: 'sublesson-ready',
    });

    const commitPatch = buildSublessonCommitPatch({ revision: 4, snapshot }, state);
    const committed = applyProjectPatch(snapshot, commitPatch, NOW);
    const ids = committed.learningPlan?.modules?.[0]?.children?.map(child => child.id);
    expect(ids).toEqual(['lesson-1', 'lesson-1-child', 'sublesson-1', 'lesson-2', 'exercise-1']);
    expect(committed.activeSectionId).toBe('sublesson-1');

    const undoPatch = buildSublessonUndoPatch(committed, state);
    const restored = applyProjectPatch(committed, undoPatch ?? {}, NOW);
    expect(restored.learningPlan?.modules?.[0]?.children?.map(child => child.id)).toEqual([
      'lesson-1',
      'lesson-1-child',
      'lesson-2',
      'exercise-1',
    ]);
    expect(restored.activeSectionId).toBe('lesson-1');
    expect(buildSublessonUndoPatch(restored, state)).toBeNull();

    const changed = structuredClone(committed);
    const inserted = changed.learningPlan?.modules?.[0]?.children?.find(
      child => child.id === 'sublesson-1'
    );
    if (!inserted) throw new Error('Missing inserted sublesson.');
    inserted.title = 'Modifica concorrente';
    expect(() => buildSublessonUndoPatch(changed, state)).toThrow(
      ProjectLessonGenerationTargetError
    );
  });

  test('captures the previous target and builds a deterministic dossier before the transaction', async () => {
    const snapshot = project();
    const stage = createLessonPersistenceStage({
      loadProject: vi.fn().mockResolvedValue(snapshot),
      now: () => NOW,
    });

    const state = await stage(context(visualsState(snapshot)));

    expect(state.persistedAt).toBe(NOW);
    expect(JSON.parse(state.previous.sectionJson)).toMatchObject({
      content: 'Lezione precedente',
      lastGenerationRunId: 'run-old',
    });
    expect(state.result.researchDossier).toMatchObject({
      factualSummary: 'Sintesi verificata.',
      generatedAt: NOW,
      sectionId: 'lesson-1',
    });
    expect(state.result.researchDossier).not.toHaveProperty('youtubeResearch');
    expect(state.committedTargetFingerprint).toMatch(/^[a-f0-9]{64}$/u);
  });

  test.each([
    'image',
    'Commons annotation',
  ])('commits atomically and adopts only referenced assets (%s)', async kind => {
    const snapshot = project();
    const section = findProjectLessonSection(snapshot, 'lesson-1');
    if (!section) throw new Error('Missing lesson');
    section.playback = preparedPlayback(section);
    const input = visualsState(snapshot);
    if (kind === 'Commons annotation') {
      const raster = asset(VISUAL_ASSET_ID);
      input.generatedVisuals[0] = {
        ...input.generatedVisuals[0],
        render: {
          kind: 'scene',
          scene: {
            body: '',
            items: [],
            groups: [],
            quote: '',
            note: '',
            type: 'geometry',
            title: 'Intreccio',
            autoplay: true,
            narration: 'Trama e ordito si incrociano.',
            studioCues: [{ anchor: 'Trama e ordito si incrociano.' }],
            geometryStudio: {
              id: 'image-annotate',
              asset: { ...raster, mediaType: 'image/png' },
              spec: {
                title: 'Intreccio',
                alt: 'Due fili si incrociano',
                image: {
                  title: 'Fabric.jpg',
                  author: 'Example',
                  license: 'Public domain',
                  licenseUrl: '',
                  source: 'https://commons.wikimedia.org/wiki/File:Fabric.jpg',
                  width: 640,
                  height: 480,
                },
                beats: [{ at: 'b1', region: { x: 0, y: 0, w: 1, h: 1 } }],
              },
            },
          },
        },
      };
    }
    input.content = 'Copia Markdown obsoleta';
    input.warnings = [
      { code: 'lesson_youtube_research_unavailable', stage: 'sources' },
      {
        code: 'lesson_pdf_image_extraction_incomplete',
        pageNumber: 4,
        sourceId: 'source-1',
        stage: 'sources',
      },
    ];
    const state = await createLessonPersistenceStage({
      loadProject: vi.fn().mockResolvedValue(snapshot),
      now: () => NOW,
    })(context(input));
    const transaction = {} as TransactionSql;
    const adoptNodeAssets = vi.fn(async () => []);
    const store = new InMemoryProjectStore();
    const savedMeta = store.seedProject('user-1', snapshot);
    const patchProject = vi.fn(store.patchProjectInTransaction);
    const persistence = new PostgresLessonGenerationPersistence({
      assets: { adoptNodeAssets },
      patchProject,
      sql: { begin: vi.fn() } as never,
    });

    await persistence.persistLesson({
      execution: context(input).execution,
      input,
      output: state,
      transaction,
    });

    expect(patchProject).toHaveBeenCalledOnce();
    const committed = await store.loadProjectWithRevision('user-1', 'project-1');
    expect(committed?.revision).toBe(savedMeta.revision + 1);
    expect(
      findProjectLessonSection(committed?.snapshot as ProjectSnapshot, 'lesson-1')?.playback
    ).toBeUndefined();
    expect(
      findProjectLessonSection(committed?.snapshot as ProjectSnapshot, 'lesson-1')
    ).toMatchObject({ lastGenerationRunId: 'run-new' });

    expect(adoptNodeAssets).toHaveBeenNthCalledWith(1, transaction, {
      assetIds: [PDF_ASSET_ID],
      nodeInstanceId: 'root/stage-document-sources',
      projectId: 'project-1',
      runId: 'run-new',
      userId: 'user-1',
    });
    expect(adoptNodeAssets).toHaveBeenNthCalledWith(2, transaction, {
      assetIds: [VISUAL_ASSET_ID],
      nodeInstanceId: 'root/render-visuals/item:visual-1/render',
      projectId: 'project-1',
      runId: 'run-new',
      userId: 'user-1',
    });
    const patch = buildLessonGenerationCommitPatch(
      { revision: 4, snapshot },
      input,
      state,
      context(input).execution
    );
    expect(patch.documentAssets).toMatchObject({
      usedImages: [
        expect.objectContaining({ id: 'pdf-new' }),
        expect.objectContaining({ id: 'pdf-other' }),
      ],
    });
    expect(patch.section).toMatchObject({
      content: `## Lezione\n\n${PDF_PLACEHOLDER}\n\nContenuto nuovo.`,
      generationWarnings: input.warnings,
      lastGenerationRunId: 'run-new',
      sectionId: 'lesson-1',
    });
    expect(patch.researchDossiersBySectionId?.['lesson-1']).toMatchObject({
      customMetadata: 'preserve-me',
      factualSummary: 'Sintesi verificata.',
    });
    expect(patch.researchDossiersBySectionId?.['lesson-1']).not.toHaveProperty('youtubeResearch');
    expect(patch.researchDossiersBySectionId?.['lesson-2']).toEqual({
      customMetadata: 'concurrent-dossier',
      sectionId: 'lesson-2',
    });
  });

  test('attaches late visuals to the reviewed revision and preserves learner edits', async () => {
    const snapshot = project();
    const visuals = visualsState(snapshot);
    const reviewed = {
      ...visuals,
      contentBlocks: visuals.contentBlocks.filter(block => block.type !== 'generated-visual'),
      generatedVisuals: [],
      visualAssetOwners: [],
    };
    const store = new InMemoryProjectStore();
    const meta = store.seedProject('user-1', snapshot);
    const appendRevision = vi.fn(async () => {});
    const adoptNodeAssets = vi.fn(async () => []);
    const persistence = new PostgresLessonGenerationPersistence({
      assets: { adoptNodeAssets },
      appendRevision,
      patchProject: store.patchProjectInTransaction,
      sql: { begin: vi.fn() } as never,
    });
    const output = await createLessonPersistenceStage({
      loadProject: async () => snapshot,
      now: () => NOW,
    })(context(reviewed), true);
    const fingerprint = output.committedSourceFingerprint;
    if (!fingerprint) throw new Error('Expected the committed source fingerprint.');
    const { execution } = context(reviewed);
    const transaction = {} as TransactionSql;
    await persistence.persistLesson({
      execution,
      input: reviewed,
      output,
      transaction,
      publishRevision: true,
    });
    const saved = await store.loadProjectWithRevision('user-1', snapshot.id);
    if (!saved) throw new Error('Expected the reviewed checkpoint.');
    expect(saved.revision).toBe(meta.revision + 1);
    expect(findProjectLessonSection(saved.snapshot, 'lesson-1')).toMatchObject({
      content: output.result.content,
      generatedVisuals: [],
    });
    const annotations = [{ id: 'existing-note', text: 'My note' }];
    await store.patchProjectInTransaction(transaction, {
      userId: 'user-1',
      projectId: snapshot.id,
      updatedAt: NOW,
      buildPatch: () => ({ section: { sectionId: 'lesson-1', annotations } }),
    });
    await persistence.persistLessonVisuals({
      execution,
      input: { ...visuals, sourceFingerprint: fingerprint },
      transaction,
    });
    const attached = await store.loadProjectWithRevision('user-1', snapshot.id);
    if (!attached) throw new Error('Expected the visual checkpoint.');
    expect(findProjectLessonSection(attached.snapshot, 'lesson-1')).toMatchObject({
      annotations,
      content: output.result.content,
      generatedVisuals: visuals.generatedVisuals,
    });
    expect(appendRevision.mock.calls).toHaveLength(2);
  });

  test('restores a retryable visual at its reviewed position and preserves newer lesson text', async () => {
    const snapshot = project();
    const planned = visualsState(snapshot);
    const [markdown] = planned.draft.contentBlocks;
    const slot = { type: 'generated-visual' as const, slotId: 'visual-1' };
    const plan = {
      ...slot,
      altText: 'Schema',
      anchorHeading: 'Lezione',
      complexity: 'simple',
      concept: 'Meccanismo',
      coverage: 'single_complex',
      coverageRationale: 'Mostra il meccanismo.',
      factualRequirements: ['Vincolo'],
      interactionLevel: 'none',
      pedagogicalGoal: 'Chiarire il meccanismo.',
      reason: 'Serve una struttura.',
      requiresDepiction: false,
      title: 'Schema',
      visualDirection: 'Diagramma semplice.',
      visualType: 'structural_svg',
    };
    const reviewed = {
      ...planned,
      contentBlocks: [markdown],
      content: markdown.type === 'markdown' ? markdown.markdown : '',
      imageRefs: [],
      generatedVisuals: [],
      visualAssetOwners: [],
    };
    const { execution } = context(reviewed);
    const output = await createLessonPersistenceStage({
      loadProject: async () => snapshot,
      now: () => NOW,
    })(context(reviewed), true);
    const checkpoint = {
      lesson: {
        ...reviewed,
        draft: { ...reviewed.draft, contentBlocks: [markdown, slot], generatedVisuals: [plan] },
        sourceFingerprint: output.committedSourceFingerprint,
        stage: 'aids',
      },
      nodeInstanceId: 'root/persist-reviewed-lesson',
      originalVisualPlanningDecision: reviewed.visualPlanningDecision,
    };
    const transaction = vi.fn(async () => [checkpoint]) as unknown as TransactionSql;
    const store = new InMemoryProjectStore();
    store.seedProject('user-1', snapshot);
    const appendRevision = vi.fn(async () => {});
    const persistence = new PostgresLessonGenerationPersistence({
      assets: { adoptNodeAssets: vi.fn(async () => []) },
      appendRevision,
      patchProject: store.patchProjectInTransaction,
      sql: { begin: vi.fn(async operation => operation(transaction)) } as never,
    });
    await persistence.persistLesson({ execution, input: reviewed, output, transaction });
    const target = { ...reviewed.request, runId: execution.runId };
    const read = async () => {
      const current = await store.loadProjectWithRevision(target.userId, target.projectId);
      if (!current) throw new Error('Expected the saved project.');
      return findProjectLessonSection(current.snapshot, target.sectionId);
    };
    expect((await read())?.contentBlocks).toEqual([markdown]);
    const edit = async (block: typeof markdown) =>
      store.patchProjectInTransaction(transaction, {
        userId: target.userId,
        projectId: target.projectId,
        updatedAt: NOW,
        buildPatch: () => ({ section: { sectionId: target.sectionId, contentBlocks: [block] } }),
      });
    const edited = { type: 'markdown' as const, markdown: 'Testo modificato.' };
    await edit(edited);
    await persistence.recoverInterruptedVisuals(target);
    expect((await read())?.contentBlocks).toEqual([edited]);
    expect(appendRevision).not.toHaveBeenCalled();

    await edit(markdown);
    await persistence.recoverInterruptedVisuals(target);
    expect(await read()).toMatchObject({
      content: reviewed.content,
      contentBlocks: [markdown, { ...slot, retryPlan: { slotId: slot.slotId } }],
      generatedVisuals: [],
      generationWarnings: [
        {
          code: 'lesson_visual_generation_incomplete',
          stage: 'visuals',
          sourceId: 'course-visual-bank',
          subjectId: slot.slotId,
        },
      ],
    });
    await persistence.recoverInterruptedVisuals(target);
    expect(appendRevision).toHaveBeenCalledOnce();

    // An editorial text outcome removes the slot and its warning.
    await store.patchProjectInTransaction(transaction, {
      userId: target.userId,
      projectId: target.projectId,
      updatedAt: NOW,
      buildPatch: () => ({
        section: { sectionId: target.sectionId, contentBlocks: [markdown], generationWarnings: [] },
      }),
    });
    await persistence.recoverInterruptedVisuals(target);
    expect((await read())?.contentBlocks).toEqual([markdown]);
    expect(appendRevision).toHaveBeenCalledOnce();
  });

  test('finalizes the public result from the committed global project state and revision', async () => {
    const snapshot = project();
    const input = visualsState(snapshot);
    const execution = context(input).execution;
    const state = await createLessonPersistenceStage({
      loadProject: vi.fn().mockResolvedValue(snapshot),
      now: () => NOW,
    })(context(input));
    const committed = applyProjectPatch(
      snapshot,
      buildLessonGenerationCommitPatch({ revision: 4, snapshot }, input, state, execution),
      NOW
    );
    const finalize = createLessonResultFinalizer({
      loadProjectWithRevision: vi.fn().mockResolvedValue({ revision: 5, snapshot: committed }),
    });

    const result = await finalize({ ...context(input), input: state });
    const reloadedSection = findProjectLessonSection(committed, 'lesson-1');

    expect(result.projectRevision).toBe(5);
    expect(reloadedSection?.content).toBe(`## Lezione\n\n${PDF_PLACEHOLDER}\n\nContenuto nuovo.`);
    expect(reloadedSection?.contentBlocks).toEqual(input.contentBlocks);
    expect(result.documentAssets?.usedImages.map(image => image.id)).toEqual([
      'pdf-new',
      'pdf-other',
    ]);
    expect(result.documentAssets?.usedImages[0]).toMatchObject({
      asset: asset(PDF_ASSET_ID),
      id: 'pdf-new',
    });
  });

  test('finalizes a lesson without incoming assets over historical source provenance', async () => {
    const otherImage = {
      asset: asset(OTHER_ASSET_ID),
      id: 'pdf-other',
      sourceHash: '1'.repeat(64),
      sourceOrder: 2,
      textAfter: '',
      textBefore: '',
    };
    for (const usedImages of [[], [otherImage]]) {
      const snapshot = project();
      snapshot.documentAssets = {
        imageCount: 0,
        kind: 'pdf',
        parsedAt: NOW,
        sourceHash: 'a'.repeat(40),
        usedImages,
      };
      const input = visualsState(snapshot);
      input.documentAssets = null;
      input.imageRefs = [];
      input.contentBlocks = [{ markdown: 'Contenuto nuovo.', type: 'markdown' }];
      input.content = 'Contenuto nuovo.';
      const execution = context(input).execution;
      const state = await createLessonPersistenceStage({
        loadProject: vi.fn().mockResolvedValue(snapshot),
        now: () => NOW,
      })(context(input));
      expect(state.result.documentAssets).toBeNull();
      const committed = applyProjectPatch(
        snapshot,
        buildLessonGenerationCommitPatch({ revision: 4, snapshot }, input, state, execution),
        NOW
      );
      const finalize = createLessonResultFinalizer({
        loadProjectWithRevision: vi.fn().mockResolvedValue({ revision: 5, snapshot: committed }),
      });

      const result = await finalize({ ...context(input), input: state });

      expect(result.projectRevision).toBe(5);
      expect(result.contentBlocks).toEqual(input.contentBlocks);
      expect(result.documentAssets).toEqual({
        imageCount: 0,
        kind: 'pdf',
        parsedAt: NOW,
        usedImages,
      });
      expect(committed.documentAssets).toHaveProperty('sourceHash', 'a'.repeat(40));
    }
  });

  test('rejects source or generated-target changes instead of overwriting them', async () => {
    const snapshot = project();
    const input = visualsState(snapshot);
    const state = await createLessonPersistenceStage({
      loadProject: vi.fn().mockResolvedValue(snapshot),
      now: () => NOW,
    })(context(input));
    const editedSource = structuredClone(snapshot);
    const editedSourceLesson = editedSource.learningPlan?.modules?.[0]?.children?.[0];
    if (!editedSourceLesson) throw new Error('Missing source test lesson.');
    editedSourceLesson.description = 'Descrizione aggiornata';
    const editedTarget = structuredClone(snapshot);
    const editedTargetLesson = editedTarget.learningPlan?.modules?.[0]?.children?.[0];
    if (!editedTargetLesson) throw new Error('Missing target test lesson.');
    editedTargetLesson.content = 'Modifica concorrente';
    const removedTarget = structuredClone(snapshot);
    const targetModule = removedTarget.learningPlan?.modules?.[0];
    if (!targetModule) throw new Error('Missing target list.');
    targetModule.children = targetModule.children.filter(lesson => lesson.id !== 'lesson-1');

    expect(() =>
      buildLessonGenerationCommitPatch(
        { revision: 5, snapshot: editedSource },
        input,
        state,
        context(input).execution
      )
    ).toThrow(ProjectLessonGenerationTargetError);
    expect(() =>
      buildLessonGenerationCommitPatch(
        { revision: 5, snapshot: editedTarget },
        input,
        state,
        context(input).execution
      )
    ).toThrow(ProjectLessonGenerationTargetError);
    expect(() =>
      buildLessonGenerationCommitPatch(
        { revision: 5, snapshot: removedTarget },
        input,
        state,
        context(input).execution
      )
    ).toThrow(ProjectLessonGenerationTargetError);
  });

  test('undo restores the prior lesson without clobbering other lesson assets and is idempotent', async () => {
    const snapshot = project();
    const historicalLesson = snapshot.learningPlan?.modules?.[0]?.children?.[0];
    if (!historicalLesson) throw new Error('Missing historical test lesson.');
    historicalLesson.content = 'Copia storica divergente';
    const input = visualsState(snapshot);
    const execution = context(input).execution;
    const state = await createLessonPersistenceStage({
      loadProject: vi.fn().mockResolvedValue(snapshot),
      now: () => NOW,
    })(context(input));
    const committed = applyProjectPatch(
      snapshot,
      buildLessonGenerationCommitPatch({ revision: 4, snapshot }, input, state, execution),
      NOW
    );
    const undoPatch = buildLessonGenerationUndoPatch(
      { revision: 5, snapshot: committed },
      input,
      state,
      execution
    );
    expect(undoPatch).not.toBeNull();
    const restored = applyProjectPatch(committed, undoPatch ?? {}, NOW);
    expect(restored.learningPlan?.modules?.[0]?.children?.[0]?.content).toBe('Lezione precedente');
    expect(buildLessonGenerationTargetFingerprint(restored, 'lesson-1')).not.toBe(
      input.targetFingerprint
    );
    expect(restored.documentAssets).toMatchObject({
      usedImages: [
        expect.objectContaining({ id: 'pdf-old' }),
        expect.objectContaining({ id: 'pdf-other' }),
      ],
    });
    expect(
      buildLessonGenerationUndoPatch({ revision: 6, snapshot: restored }, input, state, execution)
    ).toBeNull();

    const overwritten = structuredClone(committed);
    const overwrittenLesson = overwritten.learningPlan?.modules?.[0]?.children?.[0];
    if (!overwrittenLesson) throw new Error('Missing overwritten test lesson.');
    overwrittenLesson.content = 'Risultato di un altro processo';
    expect(() =>
      buildLessonGenerationUndoPatch(
        { revision: 6, snapshot: overwritten },
        input,
        state,
        execution
      )
    ).toThrow(ProjectLessonGenerationTargetError);
  });

  test('undo migrates an artifact-draft slot from a historical durable checkpoint', async () => {
    const snapshot = project();
    const input = visualsState(snapshot);
    const execution = context(input).execution;
    const state = await createLessonPersistenceStage({
      loadProject: vi.fn().mockResolvedValue(snapshot),
      now: () => NOW,
    })(context(input));
    const previousSection = JSON.parse(state.previous.sectionJson);
    previousSection.content = 'Copia storica divergente';
    previousSection.contentBlocks = [
      { markdown: 'Contenuto storico autorevole.', type: 'markdown' },
      { slotId: 'lesson-slot-1', type: 'generated-visual', visualId: 'visual-old' },
    ];
    previousSection.generatedVisuals = [
      {
        createdAt: NOW,
        id: 'visual-old',
        render: { code: '<svg></svg>', kind: 'svg' },
        slotId: 'artifact-draft',
      },
    ];
    state.previous.sectionJson = JSON.stringify(previousSection);
    const committed = applyProjectPatch(
      snapshot,
      buildLessonGenerationCommitPatch({ revision: 4, snapshot }, input, state, execution),
      NOW
    );

    const undoPatch = buildLessonGenerationUndoPatch(
      { revision: 5, snapshot: committed },
      input,
      state,
      execution
    );
    const restored = applyProjectPatch(committed, undoPatch ?? {}, NOW);
    const restoredLesson = restored.learningPlan?.modules?.[0]?.children?.[0];

    expect(restoredLesson?.content).toBe('Contenuto storico autorevole.');
    expect(restoredLesson?.contentBlocks).toEqual(previousSection.contentBlocks);
    expect(restoredLesson?.generatedVisuals).toEqual([
      expect.objectContaining({ id: 'visual-old', slotId: 'lesson-slot-1' }),
    ]);
    expect(
      buildLessonGenerationUndoPatch({ revision: 6, snapshot: restored }, input, state, execution)
    ).toBeNull();
  });

  test.each([
    ['empty', []],
    ['malformed', [null]],
  ])('undo restores legacy content and clears %s historical content blocks', async (_description, historicalContentBlocks) => {
    const snapshot = project();
    const historicalLesson = snapshot.learningPlan?.modules?.[0]?.children?.[0];
    if (!historicalLesson) throw new Error('Missing historical test lesson.');
    historicalLesson.content = 'Copia legacy recuperabile';
    historicalLesson.contentBlocks = historicalContentBlocks;
    const input = visualsState(snapshot);
    const execution = context(input).execution;
    const state = await createLessonPersistenceStage({
      loadProject: vi.fn().mockResolvedValue(snapshot),
      now: () => NOW,
    })(context(input));
    const committed = applyProjectPatch(
      snapshot,
      buildLessonGenerationCommitPatch({ revision: 4, snapshot }, input, state, execution),
      NOW
    );

    const undoPatch = buildLessonGenerationUndoPatch(
      { revision: 5, snapshot: committed },
      input,
      state,
      execution
    );
    expect(undoPatch).not.toBeNull();
    const restored = applyProjectPatch(committed, undoPatch ?? {}, NOW);
    const restoredLesson = restored.learningPlan?.modules?.[0]?.children?.[0];
    expect(restoredLesson?.content).toBe('Copia legacy recuperabile');
    expect(restoredLesson?.contentBlocks).toBeNull();
    expect(
      buildLessonGenerationUndoPatch({ revision: 6, snapshot: restored }, input, state, execution)
    ).toBeNull();
  });

  test('appends the restored lesson revision inside the undo transaction', async () => {
    const snapshot = project();
    const input = visualsState(snapshot);
    const output = await createLessonPersistenceStage({
      loadProject: vi.fn().mockResolvedValue(snapshot),
      now: () => NOW,
    })(context(input));
    const transaction = {} as TransactionSql;
    const appendRevision = vi.fn(async () => undefined);
    const patchProject = vi.fn(async () => ({
      projectChanged: true,
      meta: { revision: 6 } as never,
      snapshot,
    }));
    const persistence = new PostgresLessonGenerationPersistence({
      appendRevision,
      assets: { adoptNodeAssets: vi.fn(async () => []) },
      patchProject,
      sql: {
        begin: vi.fn(async callback => callback(transaction)),
      } as never,
    });

    await persistence.undoLesson({
      execution: context(input).execution,
      idempotencyKey: 'undo-lesson',
      input,
      output,
      signal: new AbortController().signal,
    });

    expect(appendRevision).toHaveBeenCalledWith(transaction, {
      eventType: 'lesson.project-revision',
      projectId: 'project-1',
      revision: 6,
      runId: 'run-new',
    });
    expect(patchProject.mock.invocationCallOrder[0]).toBeLessThan(
      appendRevision.mock.invocationCallOrder[0] as number
    );
  });

  test('does not publish another revision when a retried lesson undo is already applied', async () => {
    const snapshot = project();
    const input = visualsState(snapshot);
    const output = await createLessonPersistenceStage({
      loadProject: vi.fn().mockResolvedValue(snapshot),
      now: () => NOW,
    })(context(input));
    const appendRevision = vi.fn(async () => undefined);
    const persistence = new PostgresLessonGenerationPersistence({
      appendRevision,
      assets: { adoptNodeAssets: vi.fn(async () => []) },
      patchProject: vi.fn(async () => ({
        projectChanged: false,
        meta: { revision: 6 } as never,
        snapshot,
      })),
      sql: { begin: vi.fn(async callback => callback({} as TransactionSql)) } as never,
    });

    await persistence.undoLesson({
      execution: context(input).execution,
      idempotencyKey: 'undo-lesson-retry',
      input,
      output,
      signal: new AbortController().signal,
    });

    expect(appendRevision).not.toHaveBeenCalled();
  });
});
