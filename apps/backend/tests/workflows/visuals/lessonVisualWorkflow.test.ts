import { createCanvas } from '@napi-rs/canvas';
import {
  type GeometryLessonScene,
  HistoricalLessonSceneSchemas,
  LessonSceneSchema,
} from '@shared/playback/lessonScene';
import type { ProjectAssetRef } from '@shared/project/projectAsset';
import type { TransactionSql } from 'postgres';
import { describe, expect, test, vi } from 'vitest';
import { buildProjectAssetDescriptor } from '../../../src/projects/assets/projectAsset.js';
import { createArtifactDraftWorkflow } from '../../../src/workflows/artifacts/artifactDraftWorkflow.js';
import { recordWorkflowAiUsage } from '../../../src/workflows/diagnostics/workflowAiMetering.js';
import { readWorkflowErrorDiagnostic } from '../../../src/workflows/diagnostics/workflowErrorDiagnostics.js';
import { WorkflowLeaseLostError } from '../../../src/workflows/diagnostics/workflowErrors.js';
import { createSceneLessonVisualContractSchemas } from '../../../src/workflows/lesson/lessonGenerationWorkflowSchemas.js';
import { parseStepFailure } from '../../../src/workflows/runtime/retryPolicy.js';
import { createProductionRegistry } from '../../../src/workflows/runtime/workflowRuntimeComposition.js';
import {
  runWorkflowStepClaim,
  type WorkflowStepRunnerStore,
} from '../../../src/workflows/runtime/workflowStepRunner.js';
import { createWorkflowRegistry } from '../../../src/workflows/shared/definition.js';
import type {
  JsonValue,
  WorkflowProviderEffectExecutor,
  WorkflowStepClaim,
} from '../../../src/workflows/shared/types.js';
import { indexWorkflowNodes } from '../../../src/workflows/shared/workflowNodeIndex.js';
import type { BankEntry } from '../../../src/workflows/visuals/courseVisualBank/contracts.js';
import { buildLessonVisualContextFingerprint } from '../../../src/workflows/visuals/lessonVisualContext.js';
import {
  buildLessonVisualRetryCommitPatch,
  ProjectLessonVisualTargetError,
} from '../../../src/workflows/visuals/lessonVisualPersistence.js';
import {
  createLessonVisualWorkflows,
  type LessonVisualWorkflowConfig,
  type LessonVisualWorkflowInput,
  type LessonVisualWorkflowResult,
  type LessonVisualWorkflowServices,
} from '../../../src/workflows/visuals/lessonVisualWorkflow.js';
import { imageAnnotateGold } from '../../services/lessonScenes/imageAnnotateGold';
import workflowSets from '../fixtures/productionWorkflowContracts.json';

const FIRST_ASSET_ID = 'a'.repeat(64);
const SECOND_ASSET_ID = 'b'.repeat(64);
const RUN_ID = '11111111-1111-4111-8111-111111111111';

const config: LessonVisualWorkflowConfig = {
  maxAttempts: 3,
  timeoutMs: 60_000,
  visual: {
    artifact: { model: 'artifact', provider: 'openrouter', reasoningEffort: 'low' },
    artifactInteractive: {
      model: 'interactive',
      provider: 'codex',
      reasoningEffort: 'low',
    },
    image: { model: 'image', provider: 'openrouter' },
    review: { enabled: true, maxRounds: 1 },
  },
};

const input: LessonVisualWorkflowInput = {
  contextFingerprint: buildLessonVisualContextFingerprint({
    lessonMarkdown: '## Intreccio\n\nTrama e ordito si incrociano.',
    sectionDescription: 'Riconoscere trama e ordito.',
    sectionTitle: 'Intreccio',
  }),
  lessonMarkdown: '## Intreccio\n\nTrama e ordito si incrociano.',
  plan: {
    altText: 'Intreccio del tessuto',
    anchorHeading: 'Intreccio',
    complexity: 'moderate',
    concept: 'Intreccio di trama e ordito',
    coverage: 'complete_synthesis',
    coverageRationale: 'Mostra la struttura.',
    factualRequirements: ['Fili perpendicolari'],
    interactionLevel: 'low',
    pedagogicalGoal: 'Riconoscere l intreccio',
    reason: 'Confronto visivo',
    requiresDepiction: false,
    slotId: 'visual-intreccio',
    title: 'Intreccio',
    visualDirection: 'Macro ordinata',
    visualType: 'interactive_html',
  },
  projectId: 'project-1',
  sectionDescription: 'Riconoscere trama e ordito.',
  sectionId: 'section-1',
  sectionTitle: 'Intreccio',
  userId: 'user-1',
};

const checklistScene = {
  body: '',
  groups: [],
  items: [
    { detail: '', icon: 'arrows-cross', label: 'Trama' },
    { detail: '', icon: 'arrows-vertical', label: 'Ordito' },
  ],
  note: '',
  quote: '',
  title: 'Intreccio',
  type: 'checklist' as const,
};

const assetRef = (id: string, mediaType = 'image/png'): ProjectAssetRef => ({
  byteSize: 4,
  hash: id,
  id,
  mediaType,
});

const makeServices = (
  overrides: Partial<LessonVisualWorkflowServices> = {}
): LessonVisualWorkflowServices => ({
  assets: { stage: vi.fn(async () => assetRef(FIRST_ASSET_ID)) },
  finalizeRetryResult: vi.fn(async ({ input: rendered }) => ({
    ...rendered,
    projectRevision: 5,
  })),
  generateArtifact: vi.fn(async () => ({
    code: '<svg viewBox="0 0 680 200"></svg>',
    imageRequests: [],
    kind: 'svg' as const,
  })),
  generateEmbeddedImage: vi.fn(async () => ({
    bytes: new Uint8Array([1]),
    mediaType: 'image/png' as const,
  })),
  generateRaster: vi.fn(async () => ({
    bytes: new Uint8Array([1, 2, 3, 4]),
    mediaType: 'image/png' as const,
  })),
  generateScene: vi.fn(async () => ({ kind: 'scene' as const, scene: checklistScene })),
  now: () => '2026-07-29T17:00:00.000Z',
  persistRetryResult: vi.fn(async () => undefined),
  reviseArtifact: vi.fn(async ({ visual }) => visual),
  undoRetryResult: vi.fn(async () => undefined),
  ...overrides,
});

const execution = (nodeInstanceId: string) => Object.freeze({ nodeInstanceId, runId: RUN_ID });
const providerEffect: WorkflowProviderEffectExecutor = {
  run: ({ operation }) => operation(),
};

const rasterBytes = () => {
  const canvas = createCanvas(64, 64);
  const context = canvas.getContext('2d');
  const pixels = context.createImageData(64, 64);
  let state = 1;
  for (let index = 0; index < pixels.data.length; index += 1) {
    state = Math.imul(1664525, state) + 1013904223;
    pixels.data[index] = index % 4 === 3 ? 255 : state >>> 24;
  }
  context.putImageData(pixels, 0, 0);
  return Uint8Array.from(canvas.toBuffer('image/png'));
};

const legacySceneContract = createSceneLessonVisualContractSchemas(LessonSceneSchema, true, true);
const getRenderRoute = (
  workflowConfig = config,
  contract = legacySceneContract,
  protectTextFallbackUndo = false
) => {
  const route = createLessonVisualWorkflows(
    workflowConfig,
    undefined,
    contract,
    false,
    protectTextFallbackUndo
  ).render.root;
  if (route.kind !== 'routeBy') throw new TypeError('Expected the visual format route.');
  return route;
};

const getArtifactNodes = (workflowConfig = config) => {
  const artifact = getRenderRoute(workflowConfig).cases.artifact;
  if (artifact?.kind !== 'sequence') throw new TypeError('Expected the artifact sequence.');
  const [generate, review, images] = artifact.nodes;
  if (generate?.kind !== 'step' || review?.kind !== 'repeat' || images?.kind !== 'fanOut') {
    throw new TypeError('Expected generate, review and embedded-image nodes.');
  }
  if (review.body.kind !== 'step' || images.worker.kind !== 'step') {
    throw new TypeError('Expected step workers.');
  }
  return { generate, images, imageWorker: images.worker, review, reviewStep: review.body };
};

const productionRegistry = createProductionRegistry();

describe('lesson visual workflows', () => {
  const bankEntry = {
    lessonId: input.sectionId,
    briefId: 'approved-1',
    targetLanguage: 'it',
    route: 'generated',
    fallbackRoute: 'none',
    reason: 'Shows the crossing threads',
    subjectEn: 'Thread intersection',
    subjectTarget: input.plan.concept,
    promptEn: 'Show two crossing threads',
    gridLayout: '4x4',
  } as const;

  const runHybrid = (
    services: LessonVisualWorkflowServices,
    request: LessonVisualWorkflowInput,
    effect: WorkflowProviderEffectExecutor = providerEffect
  ) => {
    const contract = createSceneLessonVisualContractSchemas(
      LessonSceneSchema,
      true,
      true,
      undefined,
      false,
      { useVisualBank: true }
    );
    const route = getRenderRoute(config, contract, true);
    const parsed = route.inputSchema.parse(request);
    const step = route.cases[route.select(parsed)];
    if (step.kind !== 'step') throw new TypeError('Expected a render step.');
    return step.run({
      attemptNumber: 1,
      config,
      execution: execution('render-hybrid'),
      idempotencyKey: 'render-hybrid',
      input: parsed,
      services,
      signal: new AbortController().signal,
      providerEffect: effect,
    });
  };

  test('persists and replays the annotated course panel with its narration cues', async () => {
    const spec = imageAnnotateGold[0];
    const asset = { ...assetRef(SECOND_ASSET_ID), mediaType: 'image/png' as const };
    const narration = 'Il viale prosegue. Le rette convergono. Le file si stringono.';
    const scene = {
      type: 'geometry',
      title: spec.title,
      body: '',
      quote: '',
      note: '',
      items: [],
      groups: [],
      narration,
      autoplay: true,
      studioCues: [{ anchor: 'Il viale' }, { anchor: 'Le rette' }, { anchor: 'Le file' }],
      geometryStudio: { id: 'image-annotate', asset, spec },
    } satisfies GeometryLessonScene;
    const annotateBankPanel = vi.fn<NonNullable<LessonVisualWorkflowServices['annotateBankPanel']>>(
      async () => ({ aligned: true, scene: structuredClone(scene) })
    );
    const services = makeServices({
      readReaderLessonBank: async () => ({
        pending: false,
        entries: [
          {
            ...bankEntry,
            status: 'ready',
            approved: {
              asset,
              width: spec.image.width,
              height: spec.image.height,
              provenance: { kind: 'generated', provider: 'openai', model: 'sunburst' },
            },
          },
        ],
      }),
      annotateBankPanel,
    });
    const receipts = new Map<string, unknown>();
    const effect: WorkflowProviderEffectExecutor = {
      async run({ key, operation, outputSchema }) {
        if (!receipts.has(key)) receipts.set(key, outputSchema.parse(await operation()));
        return outputSchema.parse(receipts.get(key));
      },
    };
    const request = {
      ...input,
      plan: { ...input.plan, visualType: 'illustrative_image' as const },
      studioNarration: narration,
    };
    for (const _attempt of [1, 2]) {
      await expect(runHybrid(services, request, effect)).resolves.toMatchObject({
        assetOwners: [],
        visual: { render: { kind: 'scene', scene } },
      });
    }
    expect(annotateBankPanel).toHaveBeenCalledOnce();
    expect(services.generateScene).not.toHaveBeenCalled();
  });

  test.each([
    'none',
    'simple_diagram',
  ] as const)('uses the reader planner route %s without a Luna verdict', async route => {
    const services = makeServices({
      readReaderLessonBank: async () => ({
        pending: false,
        entries: [{ ...bankEntry, route, status: 'dropped' }],
      }),
    });
    const result = runHybrid(services, {
      ...input,
      retrySlotIndex: 1,
      plan: { ...input.plan, complexity: 'complex' },
    });
    if (route === 'none') {
      await expect(result).resolves.toMatchObject({ visual: null, textFallback: { slotIndex: 1 } });
      expect(services.generateScene).not.toHaveBeenCalled();
    } else {
      await result;
      expect(services.generateScene).toHaveBeenCalledWith(
        expect.objectContaining({ skipDiagram: false })
      );
    }
    expect(services.generateRaster).not.toHaveBeenCalled();
  });

  test('rechecks a replacement crop under the same brief in a resumed reader render', async () => {
    const crop = (id: string) => ({
      ...bankEntry,
      status: 'ready' as const,
      approved: {
        asset: assetRef(id, 'image/webp'),
        width: 384,
        height: 256,
        provenance: {
          kind: 'generated' as const,
          provider: 'openai',
          model: 'sunburst',
          credit: 'AI illustration',
        },
      },
    });
    const first = crop(SECOND_ASSET_ID);
    const replacement = crop('c'.repeat(64));
    const services = makeServices({
      readReaderLessonBank: vi
        .fn()
        .mockResolvedValueOnce({ pending: false, entries: [first] })
        .mockResolvedValueOnce({ pending: false, entries: [replacement] }),
      annotateBankPanel: vi
        .fn()
        .mockResolvedValueOnce({ aligned: true })
        .mockResolvedValueOnce({ aligned: false }),
    });
    const checkpoints = new Map<string, unknown>();
    const effect: WorkflowProviderEffectExecutor = {
      async run({ key, operation, outputSchema }) {
        if (!checkpoints.has(key)) checkpoints.set(key, await operation());
        return outputSchema.parse(checkpoints.get(key));
      },
    };
    const request = {
      ...input,
      plan: { ...input.plan, visualType: 'illustrative_image' as const },
    };
    await expect(runHybrid(services, request, effect)).resolves.toMatchObject({
      visual: { render: { asset: first.approved.asset } },
    });
    const resumed = await runHybrid(services, request, effect);
    expect(resumed.visual?.render).not.toMatchObject({ asset: replacement.approved.asset });
    expect(services.annotateBankPanel).toHaveBeenCalledTimes(2);
  });

  test('uses the aligned crop and its credit without staging or buying an image', async () => {
    const approved = {
      asset: assetRef(SECOND_ASSET_ID, 'image/webp'),
      width: 384,
      height: 256,
      provenance: {
        kind: 'generated',
        provider: 'openai',
        model: 'sunburst',
        credit: 'AI illustration',
      },
    } as const;
    const services = makeServices({
      readReaderLessonBank: async () => ({
        pending: false,
        entries: [{ ...bankEntry, status: 'ready', approved }],
      }),
      annotateBankPanel: vi.fn(async () => ({ aligned: true })),
    });
    const request = {
      ...input,
      plan: { ...input.plan, visualType: 'illustrative_image' as const },
    };
    const result = await runHybrid(services, request);
    expect(result).toMatchObject({
      assetOwners: [],
      visual: { render: { kind: 'image', asset: approved.asset, provenance: approved.provenance } },
    });
    expect(services.annotateBankPanel).toHaveBeenCalledWith(
      expect.objectContaining({ narration: input.lessonMarkdown })
    );
    expect(services.assets.stage).not.toHaveBeenCalled();
    expect(services.generateRaster).not.toHaveBeenCalled();
  });

  test('retries unavailable reader alignment without checkpointing a rejection', async () => {
    const approved = {
      asset: assetRef(SECOND_ASSET_ID, 'image/webp'),
      width: 384,
      height: 256,
      provenance: { kind: 'generated', provider: 'openai', model: 'sunburst' },
    } as const;
    const services = makeServices({
      readReaderLessonBank: async () => ({
        pending: false,
        entries: [{ ...bankEntry, status: 'ready', approved }],
      }),
      annotateBankPanel: vi
        .fn()
        .mockResolvedValueOnce({ aligned: false, unavailable: true })
        .mockResolvedValueOnce({ aligned: true }),
      generateScene: vi.fn(async () => ({ kind: 'text' }) as const),
    });
    const checkpoints = new Map<string, unknown>();
    const effect: WorkflowProviderEffectExecutor = {
      async run({ key, operation, outputSchema }) {
        if (!checkpoints.has(key)) checkpoints.set(key, await operation());
        return outputSchema.parse(checkpoints.get(key));
      },
    };
    const request = {
      ...input,
      plan: { ...input.plan, visualType: 'illustrative_image' as const },
    };
    await expect(runHybrid(services, request, effect)).rejects.toMatchObject({
      failure: { kind: 'operational', code: 'lesson_visual_bank_unavailable' },
    });
    expect(checkpoints.size).toBe(0);
    await expect(runHybrid(services, request, effect)).resolves.toMatchObject({
      visual: { render: { kind: 'image', asset: approved.asset } },
    });
    expect(services.annotateBankPanel).toHaveBeenCalledTimes(2);
    expect(services.generateScene).not.toHaveBeenCalled();
  });

  test('leaves a reader slot pending until the bank can supply the approved panel', async () => {
    const approved = {
      asset: assetRef(SECOND_ASSET_ID, 'image/webp'),
      width: 384,
      height: 256,
      provenance: { kind: 'generated', provider: 'openai', model: 'sunburst' },
    } as const;
    const services = makeServices({
      readReaderLessonBank: vi
        .fn()
        .mockResolvedValueOnce({ pending: true, entries: [] })
        .mockResolvedValueOnce({
          pending: false,
          entries: [{ ...bankEntry, status: 'ready', approved }],
        }),
      annotateBankPanel: vi.fn(async () => ({ aligned: true })),
      generateScene: vi.fn(async () => ({ kind: 'text' }) as const),
    });
    const request = {
      ...input,
      plan: { ...input.plan, visualType: 'illustrative_image' as const },
    };
    await expect(runHybrid(services, request)).rejects.toMatchObject({
      failure: { code: 'lesson_visual_bank_pending' },
    });
    const result = await runHybrid(services, { ...request, retrySlotIndex: 1 });
    expect(result).toMatchObject({
      visual: { render: { kind: 'image', asset: approved.asset } },
    });
    expect(services.generateScene).not.toHaveBeenCalled();

    const section = {
      id: request.sectionId,
      title: request.sectionTitle,
      description: request.sectionDescription,
      content: request.lessonMarkdown,
      contentBlocks: [
        { type: 'markdown', markdown: request.lessonMarkdown },
        { type: 'generated-visual', slotId: request.plan.slotId, retryPlan: request.plan },
      ],
      generatedVisuals: [],
      generationWarnings: [
        {
          code: 'lesson_visual_generation_incomplete',
          stage: 'visuals',
          subjectId: request.plan.slotId,
          sourceId: 'course-visual-bank',
        },
      ],
    };
    const savedProject = (content = section.content) => ({
      revision: 3,
      snapshot: {
        id: request.projectId,
        version: '4.1',
        createdAt: '2026-07-29T17:00:00.000Z',
        lastOpenedAt: '2026-07-29T17:00:00.000Z',
        updatedAt: '2026-07-29T17:00:00.000Z',
        learningPlan: { sections: [{ ...section, content }] },
      },
    });
    const patch = buildLessonVisualRetryCommitPatch(savedProject(), result);
    expect(patch.section).toMatchObject({
      contentBlocks: [
        section.contentBlocks[0],
        { type: 'generated-visual', visualId: result.visual?.id },
      ],
      generatedVisuals: [result.visual],
      generationWarnings: [],
    });
    expect(() =>
      buildLessonVisualRetryCommitPatch(savedProject('A regenerated lesson.'), result)
    ).toThrow(ProjectLessonVisualTargetError);
  });

  test('makes a dropped panel terminal and routes technical retries away from paid images', async () => {
    const dropped: BankEntry = {
      ...bankEntry,
      status: 'dropped',
      luna: {
        verdict: 'drop',
        suggestedMedium: 'none',
        reasonCode: 'accuracy',
        reason: 'Wrong geometry',
        bleedDetected: false,
      },
    };
    const request = {
      ...input,
      retrySlotIndex: 1,
      plan: { ...input.plan, complexity: 'complex' as const },
    };
    const services = makeServices({
      readReaderLessonBank: vi
        .fn()
        .mockResolvedValueOnce({ pending: false, entries: [dropped] })
        .mockResolvedValueOnce({ pending: false, entries: [] }),
    });
    await expect(runHybrid(services, request)).resolves.toMatchObject({
      visual: null,
      textFallback: { slotIndex: 1 },
    });
    expect(services.generateScene).not.toHaveBeenCalled();
    await runHybrid(services, request);
    expect(services.generateScene).toHaveBeenCalledWith(
      expect.objectContaining({
        commonsOrTextOnly: true,
        skipDiagram: true,
      })
    );
    expect(services.generateEmbeddedImage).not.toHaveBeenCalled();
    expect(services.generateRaster).not.toHaveBeenCalled();
  });

  test('tries Commons or text on manual retry while the visual bank is pending', async () => {
    const retryLayoutFingerprint = 'a'.repeat(64);
    const services = makeServices({
      readReaderLessonBank: async () => ({ pending: true, entries: [] }),
      generateScene: vi.fn(async () => ({ kind: 'text' }) as const),
    });
    await expect(
      runHybrid(services, {
        ...input,
        retryLayoutFingerprint,
        retrySlotIndex: 1,
        plan: { ...input.plan, visualType: 'illustrative_image', complexity: 'complex' },
      })
    ).resolves.toMatchObject({
      visual: null,
      textFallback: { slotIndex: 1, layoutFingerprint: retryLayoutFingerprint },
    });
    expect(services.generateScene).toHaveBeenCalledWith(
      expect.objectContaining({ commonsOrTextOnly: true, skipDiagram: true })
    );
    expect(services.generateEmbeddedImage).not.toHaveBeenCalled();
    expect(services.generateRaster).not.toHaveBeenCalled();
  });

  test('keeps the diagram in a separate passage after Luna drops an illustration', async () => {
    const log = vi.spyOn(console, 'info');
    try {
      const dropped: BankEntry = {
        ...bankEntry,
        status: 'dropped',
        luna: {
          verdict: 'drop',
          suggestedMedium: 'none',
          reasonCode: 'accuracy',
          reason: 'Wrong geometry',
          bleedDetected: false,
        },
      };
      const services = makeServices({
        readReaderLessonBank: async () => ({ pending: false, entries: [dropped] }),
      });
      await expect(
        runHybrid(services, {
          ...input,
          plan: { ...input.plan, visualType: 'illustrative_image' },
        })
      ).rejects.toMatchObject({ failure: { code: 'lesson_visual_bank_dropped' } });
      expect(log).toHaveBeenCalledWith(
        '[course-visual-bank] Visual fallback',
        expect.objectContaining({
          briefId: dropped.briefId,
          decisionId: expect.stringMatching(/^[a-f0-9-]{36}$/u),
          runId: RUN_ID,
          reason: 'luna-drop',
        })
      );
      await expect(
        runHybrid(services, {
          ...input,
          plan: {
            ...input.plan,
            concept: 'Bobbin winding',
            slotId: 'winding',
            visualType: 'lesson_scene',
            complexity: 'simple',
          },
        })
      ).resolves.toMatchObject({ visual: { render: { kind: 'scene' }, slotId: 'winding' } });
    } finally {
      log.mockRestore();
    }
  });

  test('keeps an invalid scene eligible for technical retry', async () => {
    const services = makeServices({
      generateScene: async () => ({ kind: 'invalid', problems: ['The scene is malformed'] }),
    });
    await expect(
      runHybrid(services, {
        ...input,
        plan: { ...input.plan, visualType: 'illustrative_image' },
      })
    ).rejects.toMatchObject({
      failure: { kind: 'corrective', code: 'lesson_visual_generation_incomplete' },
    });
  });

  test('retains contextual-artifact scene diagnostics through the public runner failure checkpoint', async () => {
    const registry = createWorkflowRegistry();
    const definition = registry.register({
      current: createArtifactDraftWorkflow(config),
    }).current;
    const entry = [...indexWorkflowNodes(definition)].find(
      ([, entry]) => entry.node.id === 'render-scene'
    );
    if (!entry) throw new Error('Expected the scene node.');
    const [nodeDefinitionId] = entry;
    const generateScene = vi.fn();
    const recordFailure = vi.fn<WorkflowStepRunnerStore['steps']['recordFailure']>(async () => ({
      status: 'failed',
      transientEvents: [],
    }));
    const store: WorkflowStepRunnerStore = {
      checkpointStep: vi.fn(),
      cancellation: { releaseClaim: vi.fn() },
      recordAiUsage: vi.fn(),
      providerEffects: { getResult: vi.fn(), recordResult: vi.fn() },
      steps: {
        heartbeat: vi.fn(async () => ({
          status: 'renewed',
          leaseExpiresAt: '2026-10-30T12:00:00.000Z',
        })),
        recordDefinitionUnavailable: vi.fn(),
        recordFailure,
      },
    };
    for (let attemptNumber = 1; attemptNumber <= config.maxAttempts; attemptNumber++) {
      const diagnostic = {
        type: 'Error',
        originalMessage: JSON.stringify({
          outputPath: attemptNumber === 1 ? 'direct' : 'json-envelope',
          stage: 'domain',
          problems: ['evidence must be an exact quotation from the lesson.'],
          supportComparison: { outcome: 'absent', evidenceChars: attemptNumber },
        }),
      };
      generateScene.mockResolvedValueOnce({
        kind: 'invalid',
        problems: ['evidence must be an exact quotation from the lesson.'],
        diagnostic,
      });
      const claim: WorkflowStepClaim = {
        attemptNumber,
        definitionHash: definition.definitionHash,
        definitionHashVersion: definition.definitionHashVersion,
        fencingToken: String(attemptNumber),
        input: { ...input, plan: { ...input.plan, visualType: 'lesson_scene' } },
        kind: 'step',
        leaseExpiresAt: '2026-10-30T12:00:00.000Z',
        maxAttempts: config.maxAttempts,
        nodeDefinitionId,
        nodeInstanceId: nodeDefinitionId,
        retryFeedback: '',
        runId: RUN_ID,
        stepPolicies: {
          [nodeDefinitionId]: {
            config,
            maxAttempts: config.maxAttempts,
            timeoutMs: config.timeoutMs,
          },
        },
        stepPoliciesVersion: 1,
        timeoutMs: config.timeoutMs,
        userId: input.userId,
        workerId: 'worker-1',
        workflowId: definition.id,
      };
      expect(
        (
          await runWorkflowStepClaim({
            claim,
            registry,
            services: makeServices({ generateScene }),
            store,
          })
        ).status
      ).toBe('failure-recorded');
      // The PostgreSQL store applies this parser before serializing the attempt error.
      const saved = JSON.parse(
        JSON.stringify(parseStepFailure(recordFailure.mock.calls.at(-1)?.[0].failure))
      );
      expect(saved).toMatchObject({
        code: 'lesson_visual_generation_incomplete',
        kind: 'corrective',
        message: 'The lesson visual could not be completed.',
        details: { diagnostic },
      });
      expect(readWorkflowErrorDiagnostic(saved.details.diagnostic)).toEqual(diagnostic);
      expect(saved.feedback).not.toContain('supportComparison');
    }
    expect(recordFailure).toHaveBeenCalledTimes(config.maxAttempts);
    expect(store.checkpointStep).not.toHaveBeenCalled();
  });

  test('declares real raster and artifact composition boundaries', () => {
    const route = getRenderRoute();
    const raster = route.cases.raster;
    const { generate, images, imageWorker, review, reviewStep } = getArtifactNodes();

    expect(raster).toMatchObject({
      externalEffect: 'provider-with-postprocessing',
      id: 'render-raster',
      kind: 'step',
    });
    expect(generate.id).toBe('generate-artifact');
    expect(review).toMatchObject({
      id: 'review-artifact-until-done',
      kind: 'repeat',
      maxIterations: 4,
    });
    expect(reviewStep.id).toBe('review-artifact');
    expect(images).toMatchObject({
      failureMode: 'fail-fast',
      id: 'materialize-artifact-images',
      kind: 'fanOut',
    });
    expect(imageWorker).toMatchObject({
      externalEffect: 'provider-with-postprocessing',
      id: 'render-embedded-image',
    });
  });

  test('routes abstract plans, including stored legacy SVG ones, to lesson scenes', () => {
    const route = getRenderRoute();
    expect(route.cases.scene).toMatchObject({ id: 'render-scene', kind: 'step' });
    const routeFor = (visualType: string) =>
      route.select({ ...input, plan: { ...input.plan, visualType } } as typeof input);
    expect(routeFor('lesson_scene')).toBe('scene');
    expect(routeFor('structural_svg')).toBe('scene');
    expect(routeFor('mermaid_class')).toBe('scene');
    expect(routeFor('interactive_html')).toBe('artifact');
    expect(routeFor('illustrative_image')).toBe('raster');
  });

  test('stores a generated scene and turns contract problems into corrective feedback', async () => {
    const scene = getRenderRoute().cases.scene;
    if (scene?.kind !== 'step') throw new TypeError('Expected the scene step.');
    const generateScene = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'invalid', problems: ['The quote must be copied exactly.'] })
      .mockResolvedValueOnce({ kind: 'scene', scene: checklistScene });
    const services = makeServices({ generateScene });
    const run = (retryFeedback: string) =>
      scene.run({
        attemptNumber: 1,
        config,
        execution: execution('scene'),
        idempotencyKey: 'scene-key',
        input: { ...input, plan: { ...input.plan, visualType: 'lesson_scene' } },
        retryFeedback,
        services,
        signal: new AbortController().signal,
      });

    const failure = await run('').catch(error => error);
    expect(failure).toMatchObject({
      failure: {
        feedback: expect.stringContaining('The quote must be copied exactly.'),
        kind: 'corrective',
      },
    });
    await expect(run(failure.failure.feedback)).resolves.toMatchObject({
      assetOwners: [],
      visual: { render: { kind: 'scene', scene: checklistScene } },
    });
  });

  test('rejects a generated layout before checkpointing under a frozen scene contract', async () => {
    const contract = createSceneLessonVisualContractSchemas(HistoricalLessonSceneSchemas[0]);
    const route = createLessonVisualWorkflows(config, undefined, contract).render.root;
    if (route.kind !== 'routeBy' || route.cases.scene?.kind !== 'step') {
      throw new TypeError('Expected the frozen scene step.');
    }
    const original = { ...checklistScene, type: 'concepts' as const };
    const generateScene = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'scene', scene: { ...original, conceptLayout: 'grid' } })
      .mockResolvedValueOnce({ kind: 'scene', scene: original });
    const services = makeServices({ generateScene });
    const step = route.cases.scene;
    const run = (retryFeedback: string) =>
      step.run({
        attemptNumber: 1,
        config,
        execution: execution('scene'),
        idempotencyKey: 'scene-key',
        input: { ...input, plan: { ...input.plan, visualType: 'lesson_scene' } },
        retryFeedback,
        services,
        signal: new AbortController().signal,
      });
    const failure = await run('').catch(error => error);
    expect(failure).toMatchObject({
      failure: { kind: 'corrective', feedback: expect.stringContaining('conceptLayout') },
    });
    await expect(run(failure.failure.feedback)).resolves.toMatchObject({
      visual: { render: { scene: original } },
    });
  });

  test.each([
    'fresh',
    'legacy',
    'stage failure',
    'receipt failure',
    'embedded receipt failure',
  ] as const)('checkpoints and resumes raster generation with a %s provider effect', async scenario => {
    const registry = createWorkflowRegistry();
    const definition = registry.register({
      current: createLessonVisualWorkflows(config, undefined, legacySceneContract).retry,
    }).current;
    const embedded = scenario === 'embedded receipt failure';
    const receiptFails = scenario === 'receipt failure' || embedded;
    const stepId = embedded ? 'render-embedded-image' : 'render-raster';
    const entry = [...indexWorkflowNodes(definition)].find(([, entry]) => entry.node.id === stepId);
    if (!entry) throw new Error('Expected the image node.');
    const [nodeDefinitionId] = entry;
    const bytes = rasterBytes();
    const mediaType = 'image/png' as const;
    const base64 = Buffer.from(bytes).toString('base64');
    const staged = new Map<string, Uint8Array>();
    const stage = vi.fn<LessonVisualWorkflowServices['assets']['stage']>(async request => {
      const { id, hash, byteSize } = buildProjectAssetDescriptor(request);
      staged.set(id, request.bytes);
      return { id, hash, byteSize, mediaType: request.mediaType };
    });
    if (scenario === 'stage failure') stage.mockRejectedValueOnce(new Error('Upload failed'));
    const usage = { model: 'image', outputTokens: 25, provider: 'openrouter' };
    const generateImage = vi.fn(async () => {
      await recordWorkflowAiUsage(usage);
      return { bytes, mediaType };
    });
    const recoverStaged = vi.fn(async () => {
      const [asset] = stage.mock.results.filter(result => result.type === 'return');
      const assetRef = await asset?.value;
      return assetRef ? { assetRef, bytes } : null;
    });
    const services = makeServices({
      assets: { stage, recoverStaged },
      generateRaster: generateImage,
      generateEmbeddedImage: generateImage,
    });
    const providerResults = new Map<string, JsonValue>();
    const getResult = vi.fn<WorkflowStepRunnerStore['providerEffects']['getResult']>(
      async ({ idempotencyKey }) =>
        scenario === 'legacy' ? { data: base64, mediaType } : providerResults.get(idempotencyKey)
    );
    const recordResult = vi.fn<WorkflowStepRunnerStore['providerEffects']['recordResult']>(
      async ({ idempotencyKey, output }) => {
        providerResults.set(idempotencyKey, JSON.parse(JSON.stringify(output)));
        return output;
      }
    );
    if (receiptFails) recordResult.mockRejectedValueOnce(new WorkflowLeaseLostError());
    const checkpointStep = vi.fn<WorkflowStepRunnerStore['checkpointStep']>(async () => ({
      status: 'checkpointed',
      transientEvents: [],
    }));
    if (scenario === 'fresh') checkpointStep.mockRejectedValueOnce(new WorkflowLeaseLostError());
    const recordFailure = vi.fn<WorkflowStepRunnerStore['steps']['recordFailure']>(async () => ({
      status: 'failed',
      transientEvents: [],
    }));
    const leaseExpiresAt = '2026-10-30T12:00:00.000Z';
    const store: WorkflowStepRunnerStore = {
      cancellation: { releaseClaim: vi.fn() },
      checkpointStep,
      providerEffects: { getResult, recordResult },
      recordAiUsage: vi.fn(),
      steps: {
        heartbeat: vi.fn(async () => ({ status: 'renewed', leaseExpiresAt })),
        recordDefinitionUnavailable: vi.fn(),
        recordFailure,
      },
    };
    const rasterInput = { ...input, plan: { ...input.plan, visualType: 'illustrative_image' } };
    const stepInput = embedded
      ? { input: rasterInput, request: { id: 'hero', alt: 'Hero', prompt: 'A leaf' } }
      : rasterInput;
    const run = (attemptNumber: number) =>
      runWorkflowStepClaim({
        claim: {
          attemptNumber,
          definitionHash: definition.definitionHash,
          definitionHashVersion: definition.definitionHashVersion,
          fencingToken: String(attemptNumber),
          input: stepInput,
          kind: 'step',
          leaseExpiresAt,
          maxAttempts: config.maxAttempts,
          nodeDefinitionId,
          nodeInstanceId: nodeDefinitionId,
          retryFeedback: '',
          runId: RUN_ID,
          stepPolicies: {
            [nodeDefinitionId]: {
              config,
              maxAttempts: config.maxAttempts,
              timeoutMs: config.timeoutMs,
            },
          },
          stepPoliciesVersion: 1,
          timeoutMs: config.timeoutMs,
          userId: input.userId,
          workerId: 'worker-1',
          workflowId: definition.id,
        },
        registry,
        services,
        store,
      });

    if (scenario === 'stage failure') {
      await expect(run(1)).resolves.toMatchObject({ status: 'failure-recorded' });
      expect(recordResult).not.toHaveBeenCalled();
      expect(checkpointStep).not.toHaveBeenCalled();
      expect(parseStepFailure(recordFailure.mock.calls[0]?.[0].failure)).toMatchObject({
        details: {
          substages: expect.arrayContaining([
            expect.objectContaining({ name: 'stage-assets', outcome: 'failed' }),
          ]),
        },
      });
      return;
    }

    if (receiptFails) {
      await expect(run(1)).resolves.toMatchObject({ status: 'failure-recorded' });
      expect(stage).toHaveBeenCalledOnce();
      expect(providerResults.size).toBe(0);
      await expect(run(2)).resolves.toMatchObject({ status: 'checkpointed' });
      expect(generateImage).toHaveBeenCalledOnce();
      expect(stage).toHaveBeenCalledOnce();
      expect(providerResults.size).toBe(1);
      return;
    }

    await expect(run(1)).resolves.toMatchObject({
      status: scenario === 'fresh' ? 'lease-lost' : 'checkpointed',
    });
    const output = checkpointStep.mock.calls[0]?.[0].output;
    const asset = [...staged.keys()][0];
    expect(staged.get(asset)).toEqual(bytes);
    expect(output).toMatchObject({
      assetOwners: [{ assetIds: [asset], nodeInstanceId: nodeDefinitionId }],
      visual: { render: { asset: { id: asset }, kind: 'image' } },
    });

    if (scenario === 'legacy') {
      expect(generateImage).not.toHaveBeenCalled();
      expect(recordResult).not.toHaveBeenCalled();
      expect(stage).toHaveBeenCalledOnce();
      return;
    }

    const providerOutput = recordResult.mock.calls[0]?.[0].output;
    const payload = JSON.stringify(providerOutput);
    expect(Buffer.byteLength(payload)).toBeLessThan(2_000);
    expect(payload).not.toContain(base64);
    expect(providerOutput).toMatchObject({
      assetRef: {
        id: asset,
        byteSize: bytes.byteLength,
        hash: expect.stringMatching(/^[a-f0-9]{64}$/),
        mediaType,
      },
      width: 64,
      height: 64,
    });
    expect(stage.mock.invocationCallOrder[0]).toBeLessThan(
      recordResult.mock.invocationCallOrder[0]
    );
    expect(recordResult.mock.calls[0]?.[0].aiUsage).toEqual([
      expect.objectContaining({ ...usage, attemptNumber: 1 }),
    ]);

    // The workflow's step checkpoint was lost. The next worker only has the provider row.
    await expect(run(2)).resolves.toMatchObject({ status: 'checkpointed' });
    expect(checkpointStep.mock.calls[1]?.[0].output).toEqual(output);
    expect(generateImage).toHaveBeenCalledOnce();
    expect(stage).toHaveBeenCalledOnce();
    expect(recordResult).toHaveBeenCalledOnce();
  });

  test.each([
    34, 35,
  ])('prevents fresh direct OpenAI image spend in retry workflow set %s', async version => {
    const registry = productionRegistry;
    const workflowId = 'retry-lesson-visual';
    const boundary = workflowSets
      .find(set => set.version === version)
      ?.current.find(entry => entry.workflowId === workflowId);
    const definition = boundary && registry.resolve(workflowId, boundary.definitionHash);
    if (!definition) throw new Error('Expected the deployed retry workflow.');
    const directConfig: LessonVisualWorkflowConfig = {
      ...config,
      visual: { ...config.visual, image: { model: 'gpt-image-2', provider: 'openai' } },
    };
    vi.stubEnv('OPENAI_IMAGE_ENABLED', 'true');
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    try {
      const services = makeServices({
        generateRaster: vi.fn(async () => ({ bytes: rasterBytes(), mediaType: 'image/png' })),
        generateEmbeddedImage: vi.fn(async () => ({
          bytes: rasterBytes(),
          mediaType: 'image/png',
        })),
      });
      const request = { ...input, plan: { ...input.plan, visualType: 'illustrative_image' } };
      const entry = [...indexWorkflowNodes(definition)].find(
        ([, { node }]) => node.id === (version === 34 ? 'render-raster' : 'render-scene')
      );
      const embedded = [...indexWorkflowNodes(definition)].find(
        ([, { node }]) => node.id === 'render-embedded-image'
      );
      if (!entry || !embedded) throw new Error('Expected the deployed image steps.');
      let receipt: JsonValue | undefined;
      const store: WorkflowStepRunnerStore = {
        cancellation: { releaseClaim: vi.fn() },
        checkpointStep: vi.fn(async () => ({ status: 'checkpointed', transientEvents: [] })),
        providerEffects: {
          getResult: vi.fn(async () => receipt),
          recordResult: vi.fn(async ({ output }) => output),
        },
        recordAiUsage: vi.fn(),
        steps: {
          heartbeat: vi.fn(async () => ({
            status: 'renewed',
            leaseExpiresAt: '2026-12-05T12:00:00.000Z',
          })),
          recordDefinitionUnavailable: vi.fn(),
          recordFailure: vi.fn(async () => ({ status: 'failed', transientEvents: [] })),
        },
      };
      const run = (nodeDefinitionId: string, value: unknown) =>
        runWorkflowStepClaim({
          claim: {
            attemptNumber: 1,
            definitionHash: definition.definitionHash,
            definitionHashVersion: definition.definitionHashVersion,
            fencingToken: '1',
            input: value,
            kind: 'step',
            leaseExpiresAt: '2026-12-05T12:00:00.000Z',
            maxAttempts: config.maxAttempts,
            nodeDefinitionId,
            nodeInstanceId: nodeDefinitionId,
            retryFeedback: '',
            runId: RUN_ID,
            stepPolicies: {
              [nodeDefinitionId]: {
                config: directConfig,
                maxAttempts: config.maxAttempts,
                timeoutMs: config.timeoutMs,
              },
            },
            stepPoliciesVersion: 1,
            timeoutMs: config.timeoutMs,
            userId: input.userId,
            workerId: 'worker',
            workflowId,
          },
          registry,
          services,
          store,
        });

      await expect(run(entry[0], request)).resolves.toMatchObject({
        status: version === 34 ? 'failure-recorded' : 'checkpointed',
      });
      expect(services.generateRaster).not.toHaveBeenCalled();
      const embeddedInput = {
        input: request,
        request: { id: 'hero', alt: 'Hero', prompt: 'A leaf' },
      };
      await expect(run(embedded[0], embeddedInput)).resolves.toMatchObject({
        status: 'failure-recorded',
      });
      expect(services.generateEmbeddedImage).not.toHaveBeenCalled();
      receipt = { assetRef: assetRef(FIRST_ASSET_ID), width: 64, height: 64 };
      if (version === 34) {
        await expect(run(entry[0], request)).resolves.toMatchObject({ status: 'checkpointed' });
        expect(services.generateRaster).not.toHaveBeenCalled();
      }
      await expect(run(embedded[0], embeddedInput)).resolves.toMatchObject({
        status: 'checkpointed',
      });
      expect(services.generateEmbeddedImage).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('moves invalid artifact correction to the next durable attempt with feedback', async () => {
    const { generate } = getArtifactNodes();
    const generateArtifact = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        code: '<style></style><div>Corretto</div><script></script>',
        imageRequests: [],
        kind: 'html' as const,
      });
    const services = makeServices({ generateArtifact });
    const signal = new AbortController().signal;

    const failure = await generate
      .run({
        attemptNumber: 1,
        config,
        execution: execution('artifact/generate'),
        idempotencyKey: 'generate-key',
        input,
        retryFeedback: '',
        services,
        signal,
      })
      .catch(error => error);

    expect(failure).toMatchObject({
      failure: {
        feedback: expect.any(String),
        kind: 'corrective',
      },
    });
    expect(generateArtifact).toHaveBeenCalledOnce();

    const retryFeedback = failure.failure.feedback as string;
    await expect(
      generate.run({
        attemptNumber: 2,
        config,
        execution: execution('artifact/generate'),
        idempotencyKey: 'generate-key',
        input,
        retryFeedback,
        services,
        signal,
      })
    ).resolves.toMatchObject({ draft: { code: expect.stringContaining('Corretto') } });
    expect(generateArtifact).toHaveBeenCalledTimes(2);
    expect(generateArtifact.mock.calls[1]?.[0]).toMatchObject({ retryFeedback });
  });

  test('review repeats one LLM revision and embedded images fan out into a pure ordered fan-in', async () => {
    const reviewConfig: LessonVisualWorkflowConfig = {
      ...config,
      visual: { ...config.visual, review: { enabled: true, maxRounds: 2 } },
    };
    const { generate, images, imageWorker, reviewStep } = getArtifactNodes(reviewConfig);
    const requests = [
      { alt: 'Primo', id: 'first', prompt: 'Prima immagine' },
      { alt: 'Secondo', id: 'second', prompt: 'Seconda immagine' },
    ];
    const revisedCode =
      '<style></style><img src="{{GENERATED_IMAGE:first}}"><img src="{{GENERATED_IMAGE:second}}"><script></script>';
    const reviseArtifact = vi.fn(async () => ({
      code: revisedCode,
      imageRequests: requests,
      kind: 'html' as const,
    }));
    const stage = vi
      .fn()
      .mockResolvedValueOnce(assetRef(FIRST_ASSET_ID))
      .mockResolvedValueOnce(assetRef(SECOND_ASSET_ID, 'image/webp'));
    const services = makeServices({
      assets: { stage },
      generateArtifact: vi.fn(async () => ({
        code: '<style></style><div></div><script></script>',
        imageRequests: [],
        kind: 'html' as const,
      })),
      generateEmbeddedImage: vi
        .fn()
        .mockResolvedValueOnce({
          bytes: createCanvas(1, 1).toBuffer('image/png'),
          mediaType: 'image/png',
        })
        .mockResolvedValueOnce({
          bytes: createCanvas(1, 1).toBuffer('image/webp'),
          mediaType: 'image/webp',
        }),
      reviseArtifact,
    });
    const signal = new AbortController().signal;
    const generated = await generate.run({
      attemptNumber: 1,
      config: reviewConfig,
      execution: execution('artifact/generate'),
      idempotencyKey: 'generate-key',
      input,
      retryFeedback: '',
      services,
      signal,
    });
    const firstReview = await reviewStep.run({
      attemptNumber: 1,
      config: reviewConfig,
      execution: execution('artifact/review/iteration:1'),
      idempotencyKey: 'review-key',
      input: generated,
      retryFeedback: '',
      services,
      signal,
    });
    expect(firstReview).toMatchObject({ kind: 'continue', state: { reviewRound: 1 } });
    if (firstReview.kind !== 'continue') throw new TypeError('Expected another review round.');
    const reviewed = await reviewStep.run({
      attemptNumber: 1,
      config: reviewConfig,
      execution: execution('artifact/review/iteration:2'),
      idempotencyKey: 'review-key-2',
      input: firstReview.state,
      retryFeedback: '',
      services,
      signal,
    });
    expect(reviewed).toMatchObject({ kind: 'finish', state: { reviewRound: 2 } });
    expect(reviseArtifact).toHaveBeenCalledTimes(2);
    if (reviewed.kind !== 'finish') throw new TypeError('Expected review completion.');

    const imageInputs = images.inputs(reviewed.state);
    expect(imageInputs.map(image => image.request.id)).toEqual(['first', 'second']);
    const completedImages = [];
    for (const [index, imageInput] of imageInputs.entries()) {
      const output = await imageWorker.run({
        attemptNumber: 1,
        config: reviewConfig,
        execution: execution(`artifact/images/item:${imageInput.request.id}`),
        idempotencyKey: `image-${index}`,
        input: imageInput,
        providerEffect,
        retryFeedback: '',
        services,
        signal,
      });
      completedImages.push({
        input: imageInput,
        key: imageInput.request.id,
        output,
        status: 'completed' as const,
      });
    }
    const result = images.fanIn(completedImages, reviewed.state);

    expect(result.visual.render).toEqual({
      code: `<style></style><img src="{{PROJECT_ASSET:${FIRST_ASSET_ID}}}"><img src="{{PROJECT_ASSET:${SECOND_ASSET_ID}}}"><script></script>`,
      embeddedAssets: [assetRef(FIRST_ASSET_ID), assetRef(SECOND_ASSET_ID, 'image/webp')],
      kind: 'html',
    });
    expect(result.assetOwners).toEqual([
      { assetIds: [FIRST_ASSET_ID], nodeInstanceId: 'artifact/images/item:first' },
      { assetIds: [SECOND_ASSET_ID], nodeInstanceId: 'artifact/images/item:second' },
    ]);
    expect(JSON.stringify(result)).not.toContain('GENERATED_IMAGE');
    expect(stage).toHaveBeenCalledTimes(2);
  });

  test('preserves only source HTML assets still referenced by the replacement', () => {
    const { images } = getArtifactNodes();
    const retainedAsset = assetRef(FIRST_ASSET_ID);
    const removedAsset = assetRef(SECOND_ASSET_ID);
    const replacementState = {
      createdAt: '2026-07-29T17:00:00.000Z',
      draft: {
        code: `<style></style><img src="{{PROJECT_ASSET:${FIRST_ASSET_ID}}}"><script></script>`,
        imageRequests: [],
        kind: 'html' as const,
      },
      input: { ...input, existingEmbeddedAssets: [retainedAsset, removedAsset] },
      reviewRound: 0,
      visualId: `lesson-visual:${RUN_ID}:visual-intreccio`,
    };

    const result = images.fanIn([], replacementState);

    expect(result.visual.render).toEqual({
      code: replacementState.draft.code,
      embeddedAssets: [retainedAsset],
      kind: 'html',
    });
    expect(result.assetOwners).toEqual([]);
  });

  test('the retry wrapper adopts distributed owners and publishes the committed revision', async () => {
    const persistRetryResult = vi.fn(async () => undefined);
    const undoRetryResult = vi.fn(async () => undefined);
    const finalizeRetryResult = vi.fn(async ({ input: rendered }) => ({
      ...rendered,
      projectRevision: 8,
    }));
    const services = makeServices({
      finalizeRetryResult,
      persistRetryResult,
      undoRetryResult,
    });
    const workflows = createLessonVisualWorkflows(config);
    const rendered: LessonVisualWorkflowResult = {
      assetOwners: [{ assetIds: [FIRST_ASSET_ID], nodeInstanceId: 'artifact/images/item:first' }],
      target: {
        contextFingerprint: input.contextFingerprint,
        plan: input.plan,
        projectId: input.projectId,
        sectionId: input.sectionId,
        userId: input.userId,
      },
      visual: {
        createdAt: '2026-07-29T17:00:00.000Z',
        id: `lesson-visual:${RUN_ID}:visual-intreccio`,
        render: { code: '<svg></svg>', kind: 'svg' },
        slotId: input.plan.slotId,
      },
    };
    const persistStep = workflows.retry.root.nodes[1];
    const finalizeStep = workflows.retry.root.nodes[2];
    const publishEvent = workflows.retry.root.nodes[3];
    if (persistStep?.kind !== 'step' || finalizeStep?.kind !== 'step') {
      throw new TypeError('Expected retry persistence steps.');
    }
    if (publishEvent?.kind !== 'emit') throw new TypeError('Expected project revision event.');
    const persistExecution = execution('root/persist-retry-result');
    const output = await persistStep.run({
      attemptNumber: 1,
      config,
      execution: persistExecution,
      idempotencyKey: 'persist-key',
      input: rendered,
      retryFeedback: '',
      services,
      signal: new AbortController().signal,
    });
    await persistStep.commit?.({
      config,
      execution: persistExecution,
      input: rendered,
      output,
      services,
      transaction: {} as TransactionSql,
    });
    await persistStep.undo?.({
      config,
      execution: persistExecution,
      idempotencyKey: 'undo-key',
      input: rendered,
      output,
      services,
      signal: new AbortController().signal,
    });
    const finalized = await finalizeStep.run({
      attemptNumber: 1,
      config,
      execution: execution('root/finalize-retry-result'),
      idempotencyKey: 'finalize-key',
      input: rendered,
      retryFeedback: '',
      services,
      signal: new AbortController().signal,
    });

    expect(persistRetryResult).toHaveBeenCalledWith(
      expect.objectContaining({ input: rendered, transaction: expect.anything() })
    );
    expect(undoRetryResult).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'undo-key', input: rendered })
    );
    expect(finalized.projectRevision).toBe(8);
    expect(publishEvent.payload(finalized)).toEqual({ projectId: 'project-1', revision: 8 });
  });

  test('registers only the committing workflow as a top-level start target', () => {
    interface LessonConfig extends LessonVisualWorkflowConfig {
      lessonModel: string;
    }
    interface LessonServices extends LessonVisualWorkflowServices {
      loadLesson(): Promise<void>;
    }
    const lessonConfig: LessonConfig = { ...config, lessonModel: 'lesson' };
    const workflows = createLessonVisualWorkflows<LessonConfig, LessonServices>(lessonConfig);
    const registry = createWorkflowRegistry();

    expect(workflows.render.executionDefaults).toEqual(lessonConfig);
    expect(() => registry.register({ current: workflows.retry })).not.toThrow();
    expect(registry.current('render-lesson-visual')).toBeNull();
  });
});
