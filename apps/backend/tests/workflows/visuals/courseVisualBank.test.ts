import { createCanvas, loadImage } from '@napi-rs/canvas';
import { expect, test, vi } from 'vitest';
import { buildProjectAssetDescriptor } from '../../../src/projects/assets/projectAsset.js';
import { imageClient } from '../../../src/services/visuals/imageClient.js';
import { runWithWorkflowAttemptMetering } from '../../../src/workflows/diagnostics/workflowAiMetering.js';
import { getRetryDecision, toStepFailure } from '../../../src/workflows/runtime/retryPolicy.js';
import { createWorkflowRegistry } from '../../../src/workflows/shared/definition.js';
import type {
  WorkflowProviderEffectExecutor,
  WorkflowRun,
} from '../../../src/workflows/shared/types.js';
import { createCourseVisualBankApi } from '../../../src/workflows/visuals/courseVisualBank/api.js';
import {
  bankPassageDecision,
  createCourseBankConsumers,
} from '../../../src/workflows/visuals/courseVisualBank/consumers.js';
import {
  type BankEntry,
  CourseVisualBankSchema,
  RecoverableBankInputSchema,
} from '../../../src/workflows/visuals/courseVisualBank/contracts.js';
import { projectVisualBankInput } from '../../../src/workflows/visuals/courseVisualBank/projectPlan.js';
import type { CourseVisualBankServices } from '../../../src/workflows/visuals/courseVisualBank/services.js';
import {
  COURSE_VISUAL_BANK_WORKFLOW_ID,
  createCourseVisualBankSteps,
  createCourseVisualBankWorkflow,
} from '../../../src/workflows/visuals/courseVisualBank/workflow.js';

const defaults = {
  maxAttempts: 3,
  timeoutMs: 600_000,
  imageModel: 'test-image',
  textProvider: 'openrouter' as const,
};
const signal = new AbortController().signal;
const input = {
  courseId: 'course',
  incarnationId: 'incarnation',
  planRevision: 4,
  projectId: 'project',
  targetLanguage: 'Italian',
  userId: 'user',
  lessons: Array.from({ length: 18 }, (_, index) => ({
    lessonId: String(index),
    description: 'Lesson description',
    keyConcepts: [],
    guidingQuestions: [],
    sourceUrls: [],
    hasSourceImage: index === 17,
  })),
};
const generated = {
  route: 'generated' as const,
  fallbackRoute: 'simple_diagram' as const,
  reason: 'Shows a concrete example',
  subjectEn: 'Example',
  promptEn: 'Show the example',
  gridLayout: '4x4' as const,
  commonsQuery: null,
};
const canvas = createCanvas(160, 160);
const ctx = canvas.getContext('2d');
ctx.fillStyle = '#ff0000';
ctx.fillRect(0, 0, 40, 40);
ctx.fillStyle = '#0000ff';
ctx.fillRect(40, 0, 40, 40);
const bytes = canvas.toBuffer('image/png');

test('plans and looks up the lessons from the module-linked photography course', async () => {
  // The recovered playtest outline stored all eight lessons under module-1, with no flat aliases.
  const lessonIds = Array.from({ length: 8 }, (_, index) => `module-1-lesson-${index + 1}`);
  const module = {
    id: 'module-1',
    children: lessonIds.map(id => ({ id, kind: 'lesson', parentId: 'module-1' })),
  };
  const project = {
    incarnationId: 'incarnation',
    revision: 1,
    snapshot: {
      id: 'photography',
      version: '1',
      userProfile: { language: 'Italian' },
      learningPlan: { modules: [module] },
    },
  };
  const lookup = vi.fn().mockResolvedValue({ status: 'queued' });
  const consumers = createCourseBankConsumers(
    { lookup, start: vi.fn(), read: vi.fn() },
    { readActive: vi.fn() },
    { loadProjectWithRevision: async () => project }
  );

  const plan = projectVisualBankInput(project, 'user');
  expect(plan.lessons.map(lesson => lesson.lessonId)).toEqual(lessonIds);
  await expect(
    consumers.readReaderLessonBank({
      userId: 'user',
      projectId: 'photography',
      sectionId: 'module-1-lesson-1',
    })
  ).resolves.toEqual({ entries: [], pending: true });
  expect(lookup).toHaveBeenCalledWith(plan);

  const sections = [
    { id: module.id, kind: 'module' },
    { id: 'flat-lesson', title: 'Standalone lesson' },
    { id: 'exercise', kind: 'exercise' },
  ];
  const mixed = { ...project.snapshot, learningPlan: { modules: [module], sections } };
  expect(
    projectVisualBankInput({ ...project, snapshot: mixed }, 'user').lessons.map(
      lesson => lesson.lessonId
    )
  ).toEqual([...lessonIds, 'flat-lesson']);
});

test('a lesson losing its source image gets a new bank identity', () => {
  const project = {
    incarnationId: 'incarnation',
    revision: 1,
    snapshot: { id: 'course', version: '1' },
  };
  const lesson = { id: 'lesson', kind: 'lesson', title: 'Photography' };
  const inputFor = (imageRefs: unknown[]) =>
    projectVisualBankInput(
      {
        ...project,
        snapshot: { ...project.snapshot, learningPlan: { sections: [{ ...lesson, imageRefs }] } },
      },
      'user'
    );
  const withImage = inputFor([{ assetId: 'source-image' }]);
  const withoutImage = inputFor([]);
  expect(withImage.lessons[0]?.hasSourceImage).toBe(true);
  expect(withoutImage.lessons[0]?.hasSourceImage).toBe(false);
  expect(withoutImage.planRevision).not.toBe(withImage.planRevision);
});

test('finds an English legacy fallback inside narration without matching substrings', () => {
  const entry: BankEntry = {
    ...generated,
    briefId: 'legacy',
    lessonId: '0',
    route: 'simple_diagram',
    status: 'dropped',
    subjectEn: 'Binary search',
    targetLanguage: 'English',
  };
  expect(bankPassageDecision([entry], ['Try BINARY SEARCH, then compare.'])).toMatchObject({
    briefId: 'legacy',
    medium: 'simple_diagram',
  });
  expect(
    bankPassageDecision([entry], ['Compare nonbinary searches with linear scans.'])
  ).toBeUndefined();
});

test.each([
  ['failed', 'image-disabled'],
  ['cancelled', 'image-disabled'],
  ['expired', 'image-disabled'],
  ['completed', 'image-disabled'],
  ['completed', 'image-missing-key'],
] as const)('deduplicates a successor after a %s bank with %s and retains usable entries', async (status, fallbackReason) => {
  const { context, plan, steps } = fixture();
  const planned = await plan();
  const [image, rejected, disabled] = planned.entries;
  if (!image || !rejected || !disabled) throw new Error('Expected three planned entries.');
  const asset = buildProjectAssetDescriptor({
    bytes,
    mediaType: 'image/png',
    userId: input.userId,
    projectId: input.projectId,
    idempotencyKey: 'approved-image',
    runId: 'approved-run',
    nodeInstanceId: 'approved-node',
  });
  const output = {
    courseId: input.courseId,
    planRevision: input.planRevision,
    atlasCleanup: [],
    entries: [
      {
        ...image,
        status: 'ready',
        approved: {
          asset,
          width: 40,
          height: 40,
          provenance: { kind: 'generated', model: 'image', provider: 'openai' },
        },
      },
      {
        ...rejected,
        status: 'dropped',
        luna: {
          verdict: 'drop',
          suggestedMedium: 'none',
          reasonCode: 'accuracy',
          reason: 'Wrong subject',
          bleedDetected: false,
        },
      },
      { ...disabled, status: 'dropped', fallbackReason },
    ],
  };
  const registry = createWorkflowRegistry();
  const { current } = registry.register({ current: createCourseVisualBankWorkflow(defaults) });
  const requestKey = JSON.stringify([input.projectId, input.courseId, input.planRevision]);
  const prior: WorkflowRun = {
    id: 'prior',
    userId: input.userId,
    projectId: input.projectId,
    input,
    definitionHash: current.definitionHash,
    definitionHashVersion: current.definitionHashVersion,
    workflowId: COURSE_VISUAL_BANK_WORKFLOW_ID,
    requestKey,
    status,
    output: status === 'completed' ? current.outputSchema.parse(output) : undefined,
    createdAt: '2026-12-01',
    updatedAt: '2026-12-01',
    cancellationRequested: false,
    cleanupStatus: 'not-required',
    resolvedConfig: defaults,
    stepPolicies: {},
    stepPoliciesVersion: 1,
  };
  const runs = new Map([[requestKey, prior]]);
  const createRun = vi.fn<Parameters<typeof createCourseVisualBankApi>[1]['createRun']>(
    async run => {
      const existing = runs.get(run.requestKey);
      if (existing) return { created: false, run: existing };
      const saved: WorkflowRun = { ...prior, ...run, status: 'queued', output: undefined };
      runs.set(run.requestKey, saved);
      return { created: true, run: saved };
    }
  );
  const imageAvailability = vi.fn((): 'enabled' | 'missing-key' => 'enabled');
  const api = createCourseVisualBankApi(
    registry,
    {
      createRun,
      getRunByRequestKey: async key => runs.get(key.requestKey) ?? null,
    },
    {
      imageAvailability,
      readRecovery: async () => ({
        entries: CourseVisualBankSchema.parse(output).entries,
        complete: false,
      }),
    }
  );
  if (fallbackReason === 'image-missing-key') {
    imageAvailability.mockReturnValueOnce('missing-key');
    await expect(api.start(input)).resolves.toEqual({ created: false, run: prior });
    expect(createRun).not.toHaveBeenCalled();
  }
  const attempts = await Promise.all([api.start(input), api.start(input)]);
  expect(attempts.map(({ created }) => created).sort()).toEqual([false, true]);
  const successor = attempts[0].run;
  expect(successor.id).not.toBe(prior.id);
  expect(attempts[1].run.id).toBe(successor.id);
  const resumed = await steps.plan.run({
    ...context,
    input: RecoverableBankInputSchema.parse(successor.input),
  });
  expect(resumed.entries.slice(0, 3)).toMatchObject([
    { status: 'ready', approved: { asset: { id: asset.id, hash: asset.hash } } },
    { status: 'dropped', luna: { verdict: 'drop' } },
    { status: 'pending' },
  ]);
});

test.each([
  ['image-disabled', 'generated'],
  ['image-missing-key', 'generated'],
  ['commons-unavailable', 'commons'],
] as const)('honors the planned fallback for %s on a matching passage', (fallbackReason, route) => {
  const entry: BankEntry = {
    ...generated,
    briefId: 'example',
    lessonId: '0',
    targetLanguage: 'English',
    status: 'dropped',
    route,
    fallbackReason,
  };
  const names = [entry.subjectEn];
  expect(bankPassageDecision([entry], names)).toMatchObject({
    briefId: entry.briefId,
    medium: 'simple_diagram',
  });
  expect(bankPassageDecision([{ ...entry, fallbackRoute: 'none' }], names)).toMatchObject({
    briefId: entry.briefId,
    medium: 'none',
  });
  expect(
    bankPassageDecision([{ ...entry, fallbackReason: 'source-image' }], names)
  ).toBeUndefined();
  expect(
    bankPassageDecision(
      [
        {
          ...entry,
          luna: {
            verdict: 'drop',
            suggestedMedium: 'none',
            reasonCode: 'accuracy',
            reason: 'Wrong subject',
            bleedDetected: false,
          },
        },
      ],
      names
    )
  ).toMatchObject({ medium: 'none', reason: 'luna-drop' });
});

test('identifies a unique Japanese brief in continuous narration', () => {
  const entry: BankEntry = {
    ...generated,
    briefId: 'binary-search',
    lessonId: '0',
    targetLanguage: 'Japanese',
    subjectEn: 'Binary search',
    subjectTarget: '二分探索',
    status: 'dropped',
    route: 'simple_diagram',
  };
  const names = ['二分探索は探索範囲を半分にします。'];
  expect(bankPassageDecision([entry], names)).toMatchObject({
    briefId: entry.briefId,
    medium: 'simple_diagram',
  });
  const other = { ...entry, briefId: 'search-range', subjectTarget: '探索範囲' };
  expect(bankPassageDecision([entry, other], names)).toBeUndefined();
  expect(
    bankPassageDecision([{ ...entry, subjectTarget: 'search' }], ['A researcher'])
  ).toBeUndefined();
});

test.each([
  'historical',
  'incarnation',
] as const)('replaces an Italian v1 bank with a localized bank from a %s key', async keyScope => {
  const { context, services, steps } = fixture();
  const registry = createWorkflowRegistry();
  const { current, previous: legacy } = registry.register({
    current: createCourseVisualBankWorkflow(defaults),
    previous: createCourseVisualBankWorkflow(defaults, false),
  });
  if (!legacy) throw new Error('Expected the registered legacy bank.');
  const identity = [input.projectId, input.courseId, input.planRevision];
  const requestKey = JSON.stringify(
    keyScope === 'historical' ? identity : [input.incarnationId, ...identity]
  );
  const entry = {
    ...generated,
    lessonId: '0',
    briefId: '["0",0]',
    targetLanguage: input.targetLanguage,
    subjectEn: 'Water condensation',
    status: 'dropped',
    luna: {
      verdict: 'drop',
      suggestedMedium: 'none',
      reason: 'Inaccurate',
      reasonCode: 'accuracy',
      bleedDetected: false,
    },
  };
  const output = {
    courseId: input.courseId,
    planRevision: input.planRevision,
    atlasCleanup: [],
    entries: [entry],
  };
  services.plan.mockResolvedValueOnce({
    briefs: [
      { ...generated, lessonId: '0', subjectEn: entry.subjectEn, subjectTarget: 'Condensazione' },
      { ...generated, lessonId: '1', subjectEn: 'Evaporation', subjectTarget: 'Evaporazione' },
    ],
  });
  const legacyRun: WorkflowRun = {
    id: 'legacy',
    definitionHash: legacy.definitionHash,
    definitionHashVersion: legacy.definitionHashVersion,
    requestKey,
    input,
    output: legacy.outputSchema.parse(output),
    workflowId: COURSE_VISUAL_BANK_WORKFLOW_ID,
    projectId: input.projectId,
    userId: input.userId,
    createdAt: '2026-12-01',
    updatedAt: '2026-12-01',
    resolvedConfig: defaults,
    status: 'completed',
    cancellationRequested: false,
    cleanupStatus: 'not-required',
    stepPolicies: {},
    stepPoliciesVersion: 1,
  };
  const runs = new Map([[requestKey, legacyRun]]);
  const createRun = vi.fn<Parameters<typeof createCourseVisualBankApi>[1]['createRun']>(
    async run => {
      const planned = await steps.plan.run({
        ...context,
        input: RecoverableBankInputSchema.parse(run.input),
      });
      const packed = await steps.pack.run({ ...context, input: planned });
      const [batch] = packed.batches;
      if (!batch) throw new Error('Expected an atlas for the new brief.');
      const result = await steps.atlas.run({ ...context, input: { target: packed.target, batch } });
      const localized = await steps.commit.run({
        ...context,
        input: { ...packed, results: [result] },
      });
      const saved: WorkflowRun = {
        ...legacyRun,
        ...run,
        output: localized,
      };
      runs.set(run.requestKey, saved);
      return { created: true, run: saved };
    }
  );
  const api = createCourseVisualBankApi(registry, {
    createRun,
    getRunByRequestKey: async key => runs.get(key.requestKey) ?? null,
  });

  await expect(api.read(input)).resolves.toBeNull();
  const replacement = await api.start(input);
  expect(replacement.created).toBe(true);
  expect(replacement.run.definitionHash).toBe(current.definitionHash);
  const bank = await api.read(input);
  expect(bank?.entries).toMatchObject([
    { briefId: entry.briefId, status: 'dropped', luna: entry.luna },
    { lessonId: '1', status: 'ready', subjectTarget: 'Evaporazione' },
  ]);
  expect(services.review.mock.calls.map(([request]) => request.brief.lessonId)).toEqual(['1']);
  await expect(api.start(input)).resolves.toEqual({ created: false, run: replacement.run });
  expect(createRun).toHaveBeenCalledOnce();
});

function fixture() {
  const afterEffect = vi.fn<(key: string) => void>();
  const effects = new Map<string, unknown>();
  const staged = new Map<string, { bytes: Uint8Array; receipt: unknown }>();
  const providerEffect: WorkflowProviderEffectExecutor = {
    async run({ key, operation, outputSchema }) {
      if (!effects.has(key)) {
        effects.set(key, outputSchema.parse(await operation()));
        afterEffect(key);
      }
      return outputSchema.parse(effects.get(key));
    },
  };
  const services = {
    plan: vi.fn<CourseVisualBankServices['plan']>(async () => ({
      briefs: [...input.lessons]
        .reverse()
        .map(lesson => ({ ...generated, lessonId: lesson.lessonId })),
    })),
    imageAvailability: vi.fn((): 'enabled' | 'disabled' | 'missing-key' => 'enabled'),
    generateAtlas: vi.fn<CourseVisualBankServices['generateAtlas']>(async () => ({
      bytes,
      mediaType: 'image/png',
    })),
    resolveCommons: vi.fn(async () => undefined),
    review: vi
      .fn<CourseVisualBankServices['review']>()
      .mockImplementation(async ({ panelIndex }) =>
        panelIndex === 0
          ? {
              verdict: 'keep',
              suggestedMedium: 'generated',
              reason: 'Accurate',
              reasonCode: 'approved',
              bleedDetected: false,
            }
          : {
              verdict: 'drop',
              suggestedMedium: 'simple_diagram',
              reason: 'The hand has six visible digits.',
              reasonCode: 'accuracy',
              bleedDetected: false,
            }
      ),
    readAtlasReceipt: vi.fn(async ({ batchId }) => staged.get(batchId)?.receipt),
    readAtlasBytes: vi.fn(async ({ batchId }) => {
      const row = staged.get(batchId);
      if (!row) throw new Error('Atlas missing');
      return row.bytes;
    }),
    stageAtlas: vi.fn(async ({ batchId, receipt, bytes: atlas }) => {
      staged.set(batchId, { bytes: atlas, receipt });
      return receipt;
    }),
    stageCrop: vi.fn(async asset => buildProjectAssetDescriptor(asset)),
    commitBank: vi.fn(async () => {
      staged.clear();
    }),
    observe: vi.fn(),
  } satisfies CourseVisualBankServices;
  const steps = createCourseVisualBankSteps();
  const context = {
    attemptNumber: 1,
    config: defaults,
    execution: { runId: 'run', nodeInstanceId: 'node' },
    idempotencyKey: 'key',
    providerEffect,
    retryFeedback: '',
    services,
    signal,
  };
  const plan = async () => steps.plan.run({ ...context, input });
  return { afterEffect, context, plan, services, staged, steps };
}

test.each([
  'subjectEn',
  'promptEn',
] as const)('rejects a generated planner brief with blank %s', async field => {
  const { plan, services } = fixture();
  services.plan.mockResolvedValue({ briefs: [{ ...generated, lessonId: '0', [field]: ' \t' }] });
  await expect(plan()).rejects.toMatchObject({ failure: { code: 'course_visual_planner_failed' } });
  expect(services.generateAtlas).not.toHaveBeenCalled();
});

test.each([
  16, 17,
])('packs %i mixed-layout illustrations into full 4x4 atlases in course order', async count => {
  const { context, plan, services, steps } = fixture();
  services.plan.mockResolvedValueOnce({
    briefs: input.lessons
      .filter((lesson, index) => index < count || lesson.hasSourceImage)
      .reverse()
      .map(lesson => ({
        ...generated,
        lessonId: lesson.lessonId,
        gridLayout: Number(lesson.lessonId) % 2 ? '4x3' : '4x4',
      })),
  });
  const packed = await steps.pack.run({ ...context, input: await plan() });
  expect(services.plan).toHaveBeenCalledTimes(1);
  expect(packed.entries.find(entry => entry.lessonId === '17')).toMatchObject({ route: 'none' });
  expect(
    packed.batches.map(batch => ({
      layout: batch.gridLayout,
      lessons: batch.briefs.map(brief => brief.lessonId),
    }))
  ).toEqual([
    { layout: '4x4', lessons: Array.from({ length: 16 }, (_, index) => String(index)) },
    ...(count === 17 ? [{ layout: '4x4', lessons: ['16'] }] : []),
  ]);
});

test('sends one addressed illustration brief per occupied atlas cell in crop order', async () => {
  const { context, plan, services, steps } = fixture();
  const prompts = [
    'Show a sphere on a blue surface. No text.',
    'Show a child reaching for a cube.',
    'Show a prism.',
    'Show a cone.',
    'Show a cylinder on a green surface. No text.',
  ];
  services.plan.mockResolvedValueOnce({
    briefs: prompts.map((promptEn, index) => ({
      ...generated,
      lessonId: String(index),
      promptEn,
    })),
  });
  const { target, batches } = await steps.pack.run({ ...context, input: await plan() });
  const [batch] = batches;
  if (!batch) throw new Error('Expected an atlas batch');
  await steps.atlas.run({ ...context, input: { target, batch } });

  const request = services.generateAtlas.mock.lastCall?.[0];
  if (!request) throw new Error('Expected an atlas request');
  expect(request.prompt).toContain('Avoid photorealistic close-ups of hands or fingers');
  expect(request.prompt).toContain('four fingers and one thumb per hand');
  expect(request.prompt).toContain('Avoid extra, missing, fused, or deformed body parts');
  expect(JSON.parse(request.prompt.split('\n').at(-1) ?? '')).toEqual([
    { row: 1, column: 1, subjectEn: 'Example', promptEn: prompts[0] },
    { row: 1, column: 2, subjectEn: 'Example', promptEn: prompts[1] },
    { row: 1, column: 3, subjectEn: 'Example', promptEn: prompts[2] },
    { row: 1, column: 4, subjectEn: 'Example', promptEn: prompts[3] },
    { row: 2, column: 1, subjectEn: 'Example', promptEn: prompts[4] },
  ]);
});

test('resumes after atlas staging, keeps only an isolated WebP crop and records the terminal drop', async () => {
  const { context, plan, services, staged, steps } = fixture();
  const planned = await plan();
  const packed = await steps.pack.run({
    ...context,
    input: { ...planned, entries: planned.entries.slice(0, 2) },
  });
  const [batch] = packed.batches;
  if (!batch) throw new Error('Expected an atlas batch');
  const batchInput = { target: packed.target, batch };
  services.stageAtlas.mockImplementationOnce(async ({ batchId, receipt, bytes: atlas }) => {
    staged.set(batchId, { receipt, bytes: atlas });
    throw new Error('Worker interrupted after staging');
  });
  await expect(steps.atlas.run({ ...context, input: batchInput })).rejects.toThrow(
    'A course visual bank step could not finish.'
  );
  const result = await steps.atlas.run({ ...context, input: batchInput, attemptNumber: 2 });
  expect(services.generateAtlas).toHaveBeenCalledTimes(1);
  expect(services.review).toHaveBeenCalledTimes(2);
  expect(services.stageCrop).toHaveBeenCalledTimes(1);
  expect(result.entries).toMatchObject([
    {
      status: 'ready',
      approved: {
        asset: { mediaType: 'image/webp' },
        width: 40,
        height: 40,
        provenance: { kind: 'generated', credit: 'AI illustration' },
      },
    },
    {
      status: 'dropped',
      fallbackRoute: 'simple_diagram',
      luna: { verdict: 'drop', reasonCode: 'accuracy', reason: 'The hand has six visible digits.' },
    },
  ]);
  const cropInput = services.stageCrop.mock.calls[0]?.[0];
  const image = await loadImage(Buffer.from(cropInput?.bytes ?? []));
  const decoded = createCanvas(image.width, image.height).getContext('2d');
  decoded.drawImage(image, 0, 0);
  const [red, , blue] = decoded.getImageData(image.width - 1, image.height - 1, 1, 1).data;
  expect(red).toBeGreaterThan(240);
  expect(blue).toBeLessThan(15);
  expect(services.observe.mock.calls.map(([event]) => event)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ event: 'atlas-failed', batchId: batch.batchId }),
      expect.objectContaining({ event: 'atlas-staged', cleanup: 'pending', reused: true }),
      expect.objectContaining({
        event: 'panel-reviewed',
        verdict: 'drop',
        panelIndex: 1,
        reason: 'accuracy',
      }),
      expect.objectContaining({ event: 'atlas-reviewed', approvalRate: 0.5 }),
    ])
  );
  const bank = await steps.commit.run({
    ...context,
    input: { ...packed, results: [result] },
  });
  expect(bank.entries).toHaveLength(2);
  expect(bank.atlasCleanup).toEqual([{ batchId: batch.batchId, cleanup: 'reclaimed' }]);
  expect(bank.entries[1]?.approved).toBeUndefined();
  expect([...staged.values()].map(({ receipt }) => JSON.stringify(receipt).length)).toEqual([
    expect.any(Number),
  ]);
  expect(JSON.stringify([...staged.values()][0]?.receipt).length).toBeLessThan(2_048);
});

test('retries a rolled-back atlas write with the original OpenAI response', async () => {
  const { context, plan, services, steps } = fixture();
  const planned = await plan();
  const {
    target,
    batches: [batch],
  } = await steps.pack.run({
    ...context,
    input: { ...planned, entries: planned.entries.slice(0, 1) },
  });
  if (!batch) throw new Error('Expected an atlas batch');
  services.stageAtlas.mockRejectedValueOnce(
    Object.assign(new Error('Atlas transaction rolled back'), { code: '40001' })
  );
  const result = await steps.atlas.run({ ...context, input: { target, batch } });
  expect(result.entries[0]).toMatchObject({ status: 'ready' });
  expect(services.stageAtlas.mock.calls.map(([staged]) => staged.bytes)).toEqual([bytes, bytes]);
  expect(services.generateAtlas).toHaveBeenCalledOnce();
});

test('recovers the paid atlas after interruption between metering and staging', async () => {
  const { afterEffect, context, plan, services, staged, steps } = fixture();
  const planned = await plan();
  const {
    target,
    batches: [batch],
  } = await steps.pack.run({
    ...context,
    input: { ...planned, entries: planned.entries.slice(0, 1) },
  });
  if (!batch) throw new Error('Expected an atlas batch');
  afterEffect.mockImplementation(key => {
    if (key.startsWith('atlas-metering:')) throw new Error('Worker interrupted after metering');
  });
  const batchInput = { target, batch };
  await expect(steps.atlas.run({ ...context, input: batchInput })).rejects.toMatchObject({
    failure: { code: 'course_visual_atlas_failed' },
  });
  expect(staged.size).toBe(0);
  const resumed = await steps.atlas.run({ ...context, input: batchInput, attemptNumber: 2 });
  expect(resumed.entries[0]).toMatchObject({ status: 'ready' });
  expect(services.generateAtlas).toHaveBeenCalledOnce();
  expect(services.stageAtlas.mock.calls[0]?.[0].bytes).toEqual(bytes);
});

test('a later attempt never dispatches an atlas again when the provider outcome is uncertain', async () => {
  const { context, plan, services, steps } = fixture();
  const planned = await plan();
  const {
    target,
    batches: [batch],
  } = await steps.pack.run({
    ...context,
    input: { ...planned, entries: planned.entries.slice(0, 1) },
  });
  if (!batch) throw new Error('Expected an atlas batch');
  services.generateAtlas.mockRejectedValueOnce(new Error('Connection lost after dispatch'));
  await expect(steps.atlas.run({ ...context, input: { target, batch } })).rejects.toMatchObject({
    failure: { code: 'course_visual_atlas_failed' },
  });
  services.imageAvailability.mockReturnValue('missing-key');
  const resumed = await steps.atlas.run({ ...context, input: { target, batch }, attemptNumber: 2 });
  expect(resumed.entries[0]).toMatchObject({ status: 'failed', fallbackReason: 'atlas-failed' });
  expect(services.generateAtlas).toHaveBeenCalledOnce();
  expect(services.stageAtlas).not.toHaveBeenCalled();
  expect(services.observe).toHaveBeenCalledWith(
    expect.objectContaining({ event: 'atlas-failed', reason: 'atlas-dispatch-uncertain' })
  );
});

test('retries an atlas after a definite HTTP 429 and stages the successful response', async ({
  onTestFinished,
}) => {
  const { context, plan, services, steps } = fixture();
  const planned = await plan();
  const {
    target,
    batches: [batch],
  } = await steps.pack.run({
    ...context,
    input: { ...planned, entries: planned.entries.slice(0, 1) },
  });
  if (!batch) throw new Error('Expected an atlas batch');
  vi.stubEnv('OPENAI_IMAGE_ENABLED', 'true');
  vi.stubEnv('OPENAI_API_KEY', 'test-key');
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: 'rate_limit_exceeded' } },
        { status: 429, headers: { 'Retry-After': '30' } }
      )
    )
    .mockResolvedValueOnce(Response.json({ data: [{ b64_json: bytes.toString('base64') }] }));
  onTestFinished(() => {
    fetchMock.mockRestore();
    vi.unstubAllEnvs();
  });
  const run = (attemptNumber: number) =>
    runWithWorkflowAttemptMetering(
      { ...context.execution, attemptNumber, record: async () => undefined },
      () =>
        steps.atlas.run({
          ...context,
          attemptNumber,
          input: { target, batch },
          services: {
            ...services,
            generateAtlas: request => imageClient.generateImage({ ...request, provider: 'openai' }),
          },
        })
    );

  const failure = await run(1).then(() => undefined, toStepFailure);
  expect(failure).toMatchObject({
    code: 'course_visual_atlas_failed',
    details: { diagnostic: { status: 429 } },
  });
  if (!failure) throw new Error('Expected the rate-limited attempt to fail.');
  expect(getRetryDecision({ attemptNumber: 1, failure, maxAttempts: 3, random: () => 0 })).toEqual({
    retry: true,
    delayMs: 30_000,
  });
  await expect(run(2)).resolves.toMatchObject({ entries: [{ status: 'ready' }] });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(services.stageAtlas).toHaveBeenCalledOnce();
});

test.each([
  'disabled',
  'missing-key',
] as const)('uses the fallback when the image service is %s', async availability => {
  const { context, plan, services, steps } = fixture();
  services.imageAvailability.mockReturnValue(availability);
  const packed = await steps.pack.run({ ...context, input: await plan() });
  expect(packed.batches).toEqual([]);
  expect(packed.entries[0]).toMatchObject({
    route: 'generated',
    status: 'dropped',
    fallbackRoute: 'simple_diagram',
  });
  expect(services.generateAtlas).not.toHaveBeenCalled();
  expect(services.review).not.toHaveBeenCalled();
});

test.each([
  'it',
  'simple',
])('keeps Commons and schematic anatomy briefs out of the atlas when Commons fails for %s', async targetWiki => {
  const { context, plan, services, steps } = fixture();
  services.resolveCommons.mockRejectedValueOnce(new Error('Wikimedia unavailable'));
  services.plan.mockResolvedValueOnce({
    briefs: [
      { ...generated, lessonId: '4' },
      { ...generated, lessonId: '3', gridLayout: '4x3' },
      {
        ...generated,
        lessonId: '2',
        route: 'commons',
        subjectEn: 'Infant palmar grasp',
        fallbackRoute: 'simple_diagram',
        commonsQuery: {
          subjectTarget: 'Riflesso di prensione palmare',
          targetWiki,
          query: 'infant palmar grasp reflex',
        },
      },
      {
        ...generated,
        lessonId: '2',
        route: 'simple_diagram',
        subjectEn: 'Reflexive and voluntary grasp motor pathways',
      },
      { ...generated, lessonId: '1' },
    ],
  });
  const planned = await plan();
  const packed = await steps.pack.run({ ...context, input: planned });
  expect(services.resolveCommons).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      brief: expect.objectContaining({ commonsQuery: expect.objectContaining({ targetWiki }) }),
    })
  );
  expect(planned.entries.filter(entry => entry.lessonId === '2')).toMatchObject([
    {
      route: 'commons',
      status: 'failed',
      fallbackReason: 'commons-failed',
      fallbackRoute: 'simple_diagram',
    },
    { route: 'simple_diagram', status: 'dropped' },
  ]);
  expect(
    packed.batches.map(batch => [batch.gridLayout, batch.briefs.map(brief => brief.lessonId)])
  ).toEqual([['4x4', ['1', '3', '4']]]);
});

test('replays a saved drop without calling Luna again when a later panel needs a retry', async () => {
  const { context, plan, services, steps } = fixture();
  const planned = await plan();
  const {
    target,
    batches: [batch],
  } = await steps.pack.run({
    ...context,
    input: { ...planned, entries: planned.entries.slice(0, 3) },
  });
  if (!batch) throw new Error('Expected an atlas batch');
  const review = services.review.getMockImplementation();
  if (!review) throw new Error('Expected a Luna mock');
  services.review.mockImplementation(async request => {
    if (request.panelIndex === 2) throw new Error('sentinel private provider body');
    return review(request);
  });
  await expect(steps.atlas.run({ ...context, input: { target, batch } })).rejects.toMatchObject({
    failure: {
      code: 'course_visual_atlas_failed',
      details: { diagnostic: { type: 'Error' } },
    },
  });
  services.review.mockImplementation(review);
  const completed = await steps.atlas.run({
    ...context,
    input: { target, batch },
    attemptNumber: 2,
  });
  expect(completed.entries.map(entry => entry.status)).toEqual(['ready', 'dropped', 'dropped']);
  expect(services.review.mock.calls.map(([request]) => request.panelIndex)).toEqual([0, 1, 2, 2]);
  expect(services.generateAtlas).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(services.observe.mock.calls)).not.toContain(
    'sentinel private provider body'
  );
});
