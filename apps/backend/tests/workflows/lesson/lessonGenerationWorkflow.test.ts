import { MAX_VISUAL_LESSON_CHARS } from '@shared/lesson/lessonGenerationPolicy';
import { APICallError } from 'ai';
import type { TransactionSql } from 'postgres';
import { describe, expect, test, vi } from 'vitest';

import { getGlobalModelConfig } from '../../../src/config/modelConfig.js';
import { resolveLessonVisualModelConfig } from '../../../src/services/visuals/lessonVisualModelConfig.js';
import { createWorkflowModelDiagnostic } from '../../../src/workflows/diagnostics/workflowErrorDiagnostics.js';
import {
  createLessonGenerationWorkflow,
  type LessonGenerationWorkflowConfig,
  type LessonGenerationWorkflowServices,
} from '../../../src/workflows/lesson/lessonGenerationWorkflow.js';
import {
  type LessonAidsState,
  LessonAidsStateSchema,
  type LessonDraftState,
  LessonDraftStateSchema,
  type LessonPersistenceState,
  LessonPersistenceStateSchema,
  type LessonResearchState,
  LessonResearchStateSchema,
  type LessonSourcesState,
  type LessonVisualsState,
  LessonVisualsStateSchema,
  type LessonYouTubeSearchState,
  type LessonYouTubeState,
  LessonYouTubeStateSchema,
  type SublessonPlanState,
  SublessonPlanStateSchema,
  type SublessonReadyState,
  SublessonReadyStateSchema,
} from '../../../src/workflows/lesson/lessonGenerationWorkflowContract.js';
import { createWorkflowRegistry } from '../../../src/workflows/shared/definition.js';
import type {
  EmitDefinition,
  FanOutDefinition,
  FanOutResult,
  RouteByDefinition,
  StepDefinition,
  WorkflowNode,
} from '../../../src/workflows/shared/types.js';
import { indexWorkflowNodes } from '../../../src/workflows/shared/workflowNodeIndex.js';
import { buildLessonVisualContextFingerprint } from '../../../src/workflows/visuals/lessonVisualContext.js';
import type {
  LessonVisualWorkflowInput,
  LessonVisualWorkflowResult,
} from '../../../src/workflows/visuals/lessonVisualWorkflow.js';

const modelConfig = getGlobalModelConfig();
const config: LessonGenerationWorkflowConfig = {
  maxAttempts: 3,
  models: modelConfig,
  timeoutMs: 90_000,
  visual: resolveLessonVisualModelConfig(modelConfig),
};

const visualPlan = {
  altText: 'Tre processi collegati da frecce temporali',
  anchorHeading: 'Relazione happens-before',
  complexity: 'moderate' as const,
  concept: 'Ordine causale degli eventi',
  coverage: 'complete_synthesis' as const,
  coverageRationale: 'Riunisce processi, eventi e messaggi.',
  factualRequirements: ['Le frecce seguono la direzione dei messaggi.'],
  interactionLevel: 'none' as const,
  pedagogicalGoal: 'Rendere visibile l’ordine parziale.',
  reason: 'Il diagramma riduce l’ambiguità del testo.',
  requiresDepiction: false,
  slotId: 'causal-order',
  title: 'Ordine causale',
  visualDirection: 'Diagramma essenziale con tre linee temporali.',
  visualType: 'structural_svg' as const,
};

const aidsState: LessonAidsState = LessonAidsStateSchema.parse({
  discoveredYoutubeSources: [],
  draft: {
    contentBlocks: [
      {
        markdown: '## Relazione happens-before\nLa causalità induce un ordine parziale.',
        type: 'markdown',
      },
      { slotId: visualPlan.slotId, type: 'generated-visual' },
    ],
    generatedVisuals: [visualPlan],
    imageRefs: [],
  },
  documentAssetOwners: [],
  documentSourceHash: null,
  existingDossierJson: null,
  existingSources: [],
  learningAids: [],
  lessonInputData: {
    description: 'Comunicazione a messaggi senza orologio globale.',
    imageCandidates: [],
    instructionPacks: [],
    language: 'Italiano',
    pedagogicalContext: '',
    previousLessonTitles: ['Unità di calcolo'],
    sectionTitle: 'Comunicazioni a messaggi e assenza di orologio globale',
    sourceContext: 'Estratti originali già selezionati per la lezione.',
  },
  lessonSources: [],
  originalSources: [],
  pdfImages: [],
  request: {
    forceRegenerate: true,
    projectId: 'project-1',
    sectionId: 'section-1',
    userId: 'user-1',
  },
  requiresCoverageAssessment: false,
  research: { context: '', summary: null, youtube: null },
  sourceFingerprint: 'd'.repeat(64),
  stage: 'aids',
  targetFingerprint: 'e'.repeat(64),
  warnings: [],
  youtubePlanning: {
    courseTitle: 'Fondamenti dei sistemi distribuiti',
    keyConcepts: ['happens-before'],
  },
});

const planningDecision = {
  initial: { outcome: 'none' as const, plans: [], rationale: 'Nessuna visuale aggiuntiva.' },
  reviewed: { outcome: 'none' as const, plans: [], rationale: 'Nessuna visuale aggiuntiva.' },
  reviewedAt: '2026-07-29T20:00:00.000Z',
};

const visualsState: LessonVisualsState = LessonVisualsStateSchema.parse({
  ...aidsState,
  content: '## Relazione happens-before\nLa causalità induce un ordine parziale.',
  contentBlocks: aidsState.draft.contentBlocks.filter(block => block.type !== 'generated-visual'),
  documentAssets: null,
  generatedVisuals: [],
  imageRefs: [],
  quiz: [],
  stage: 'visuals',
  visualAssetOwners: [],
  visualPlanningDecision: planningDecision,
});

const persistenceState: LessonPersistenceState = LessonPersistenceStateSchema.parse({
  committedTargetFingerprint: 'f'.repeat(64),
  persistedAt: '2026-07-29T20:00:00.000Z',
  previous: {
    documentAssetsJson: null,
    researchDossierJson: null,
    sectionJson: '{}',
  },
  result: {
    content: visualsState.content,
    contentBlocks: visualsState.contentBlocks,
    documentAssets: null,
    generatedVisuals: [],
    imageRefs: [],
    learningAids: [],
    projectId: 'project-1',
    quiz: [],
    researchDossier: {
      sectionId: 'section-1',
      sources: [],
      title: 'Comunicazioni a messaggi e assenza di orologio globale',
    },
    sectionId: 'section-1',
    visualPlanningDecision: planningDecision,
    warnings: [],
  },
  stage: 'persistence',
  userId: 'user-1',
});

const sublessonPlanState: SublessonPlanState = SublessonPlanStateSchema.parse({
  parentSectionId: 'section-1',
  previousActiveSectionId: 'section-1',
  projectRevision: 4,
  request: {
    forceRegenerate: false,
    projectId: 'project-1',
    sectionId: 'sublesson-1',
    userId: 'user-1',
  },
  section: {
    contextPrompt: 'Approfondisci l’assenza di un orologio globale.',
    description: 'Relazioni causali senza tempo globale.',
    id: 'sublesson-1',
    instructionPacks: ['technical-sources'],
    isCompleted: false,
    kind: 'lesson',
    parentId: 'section-1',
    title: 'Ordine causale senza orologio globale',
    type: 'deep-dive',
  },
  stage: 'sublesson-plan',
});

const sublessonReadyState: SublessonReadyState = SublessonReadyStateSchema.parse({
  ...sublessonPlanState,
  createdDocumentIndex: null,
  stage: 'sublesson-ready',
});

const makeServices = (
  overrides: Partial<LessonGenerationWorkflowServices> = {}
): LessonGenerationWorkflowServices => ({
  assessSourceCoverage: vi.fn(async ({ input }) => ({ ...input, stage: 'coverage' })),
  assets: { stage: vi.fn(async () => Promise.reject(new Error('not used'))) },
  buildLessonPersistence: vi.fn(async () => persistenceState),
  draftLesson: vi.fn(async () => Promise.reject(new Error('not used'))),
  finalizeLesson: vi.fn(async ({ input }) => input.result),
  generateLearningAids: vi.fn(async ({ input }) => ({
    ...input,
    learningAids: [],
    stage: 'aids',
  })),
  generateArtifact: vi.fn(async () => ({
    code: '<svg></svg>',
    imageRequests: [],
    kind: 'svg' as const,
  })),
  generateEmbeddedImage: vi.fn(async () => Promise.reject(new Error('not used'))),
  generateRaster: vi.fn(async () => Promise.reject(new Error('not used'))),
  normalizeLesson: vi.fn(async () => visualsState),
  now: () => '2026-07-29T20:00:00.000Z',
  persistLesson: vi.fn(async () => undefined),
  persistSublesson: vi.fn(async () => undefined),
  planSublesson: vi.fn(async () => sublessonPlanState),
  persistRetryResult: vi.fn(async () => undefined),
  prepareLesson: vi.fn(async () => Promise.reject(new Error('not used'))),
  reviseArtifact: vi.fn(async ({ visual }) => visual),
  researchLesson: vi.fn(async () => Promise.reject(new Error('not used'))),
  finalizeYouTubeResearch: vi.fn(async () => Promise.reject(new Error('not used'))),
  planYouTubeResearch: vi.fn(async () => Promise.reject(new Error('not used'))),
  researchFallbackYouTube: vi.fn(async () => Promise.reject(new Error('not used'))),
  researchSpecificYouTube: vi.fn(async () => Promise.reject(new Error('not used'))),
  reviewLesson: vi.fn(async () => Promise.reject(new Error('not used'))),
  stageDocumentSources: vi.fn(async () => Promise.reject(new Error('not used'))),
  finalizeSublesson: vi.fn(async () => sublessonReadyState),
  undoLesson: vi.fn(async () => undefined),
  undoSublesson: vi.fn(async () => undefined),
  undoRetryResult: vi.fn(async () => undefined),
  ...overrides,
});

const findNode = (id: string): WorkflowNode => {
  const definition = createLessonGenerationWorkflow(config);
  const node = [...indexWorkflowNodes(definition).values()].find(
    entry => entry.node.id === id
  )?.node;
  if (!node) throw new Error(`Missing test workflow node ${id}.`);
  return node;
};

describe('lesson generation workflow', () => {
  test('registers the real resumable lesson stages and nested visual renderer', () => {
    const definition = createLessonGenerationWorkflow(config);
    const registered = createWorkflowRegistry().register({ current: definition }).current;
    const nodeIds = [...indexWorkflowNodes(definition).values()].map(entry => entry.node.id);

    expect(registered.id).toBe('lesson-generation');
    expect(nodeIds).toEqual(
      expect.arrayContaining([
        'prepare-lesson',
        'plan-sublesson',
        'finalize-sublesson',
        'compact-sublesson-request',
        'assess-source-coverage',
        'stage-document-sources',
        'route-youtube-research',
        'bypass-youtube-research',
        'plan-youtube-research',
        'research-specific-youtube',
        'route-youtube-fallback',
        'research-fallback-youtube',
        'finalize-youtube-research',
        'research-lesson',
        'select-lesson-evidence',
        'draft-lesson',
        'review-lesson',
        'generate-learning-aids',
        'render-visuals',
        'render-lesson-visual',
        'normalize-lesson',
        'persist-lesson',
        'publish-project-revision',
      ])
    );
  });

  test('commits reviewed text before starting the optional visual worker', async () => {
    const definition = createLessonGenerationWorkflow(config, undefined, undefined, true);
    const generation = [...indexWorkflowNodes(definition).values()].find(
      entry => entry.node.id === 'generate-lesson'
    )?.node;
    if (generation?.kind !== 'sequence') throw new Error('Expected the lesson sequence.');
    const persistLesson = vi.fn<LessonGenerationWorkflowServices['persistLesson']>();
    const normalizeLesson = vi.fn<LessonGenerationWorkflowServices['normalizeLesson']>(
      async () => visualsState
    );
    const services = makeServices({
      buildLessonPersistence: async () => ({
        ...persistenceState,
        committedSourceFingerprint: 'f'.repeat(64),
      }),
      normalizeLesson,
      persistLesson,
    });
    const from = generation.nodes.findIndex(node => node.id === 'generate-learning-aids') + 1;
    let input: unknown = aidsState;
    const execution = { runId: 'run-1', nodeInstanceId: 'root/persist-reviewed-lesson' };
    for (const node of generation.nodes.slice(from)) {
      if (node.kind === 'fanOut') break;
      if (node.kind !== 'step') throw new Error('Expected a text checkpoint before rendering.');
      const parsed = node.inputSchema.parse(input);
      const output = await node.run({
        input: parsed,
        services,
        config,
        execution,
        idempotencyKey: 'reviewed',
        attemptNumber: 1,
        retryFeedback: '',
        signal: new AbortController().signal,
      });
      input = node.outputSchema.parse(output);
      await node.commit?.({
        services,
        config,
        input: parsed,
        output: input,
        execution,
        transaction: {} as TransactionSql,
        idempotencyKey: 'reviewed',
      });
    }
    expect(normalizeLesson).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          lesson: expect.objectContaining({
            draft: expect.objectContaining({ contentBlocks: visualsState.contentBlocks }),
          }),
          visualResults: [],
        }),
      })
    );
    expect(persistLesson).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: visualsState,
        output: expect.objectContaining({
          result: expect.objectContaining({
            content: visualsState.content,
            contentBlocks: visualsState.contentBlocks,
            generatedVisuals: [],
          }),
        }),
        publishRevision: true,
      })
    );
  });

  test('routes YouTube bypass and fallback from durable state only', () => {
    const researchRoute = findNode('route-youtube-research') as RouteByDefinition<
      LessonSourcesState,
      unknown,
      LessonGenerationWorkflowConfig,
      LessonGenerationWorkflowServices
    >;
    const fallbackRoute = findNode('route-youtube-fallback') as RouteByDefinition<
      LessonYouTubeSearchState,
      unknown,
      LessonGenerationWorkflowConfig,
      LessonGenerationWorkflowServices
    >;
    const searchState = {
      youtubeSearchOutcome: { discoveredVideoCount: 0 },
      youtubeSearchPlan: { fallbackQuery: 'generale', specificQuery: 'specifica' },
    } as LessonYouTubeSearchState;

    expect(
      researchRoute.select({
        existingDossierJson: '{"factualSummary":"saved"}',
        request: { forceRegenerate: false },
      } as LessonSourcesState)
    ).toBe('bypass');
    expect(
      researchRoute.select({
        existingDossierJson: null,
        request: { forceRegenerate: false },
      } as LessonSourcesState)
    ).toBe('research');
    expect(
      researchRoute.select({
        existingDossierJson: '{"factualSummary":"saved"}',
        request: { forceRegenerate: true },
      } as LessonSourcesState)
    ).toBe('research');
    expect(fallbackRoute.select(searchState)).toBe('fallback');
    expect(
      fallbackRoute.select({
        ...searchState,
        youtubeSearchPlan: { fallbackQuery: 'specifica', specificQuery: 'specifica' },
      })
    ).toBe('finalize');
    expect(
      fallbackRoute.select({
        ...searchState,
        youtubeSearchOutcome: { discoveredVideoCount: 1 },
      })
    ).toBe('finalize');
  });

  test('advances a valid research result from research-lesson to draft-lesson', async () => {
    const youtubeState: LessonYouTubeState = LessonYouTubeStateSchema.parse({
      discoveredYoutubeSources: [],
      documentAssetOwners: [],
      documentSourceHash: null,
      existingDossierJson: null,
      existingSources: [],
      lessonInputData: {
        description: 'Comunicazione a messaggi senza orologio globale.',
        imageCandidates: [],
        instructionPacks: [],
        language: 'Italiano',
        pedagogicalContext: '',
        previousLessonTitles: ['Unita di calcolo'],
        sectionTitle: 'Relazione happens-before',
        sourceContext: 'Estratti originali selezionati.',
      },
      originalSources: [],
      pdfImages: [],
      request: aidsState.request,
      requiresCoverageAssessment: false,
      research: { context: '', youtube: null },
      sourceFingerprint: aidsState.sourceFingerprint,
      stage: 'youtube',
      targetFingerprint: aidsState.targetFingerprint,
      warnings: [],
      youtubePlanning: {
        courseTitle: 'Fondamenti dei sistemi distribuiti',
        keyConcepts: ['happens-before'],
      },
    });
    const validSummary = {
      avoidOversimplifying: [],
      controversies: [],
      difficultSteps: [],
      factualSummary: 'La relazione happens-before descrive un ordine causale parziale.',
      keyExamples: [],
      recentDevelopments: [],
      sources: [
        {
          note: 'Definizione di riferimento',
          title: 'Distributed Systems Reference',
          url: 'https://example.com/distributed-systems',
        },
      ],
      youtubeCandidateDecisions: [],
    };
    const researchLesson = vi.fn(async ({ input }) =>
      LessonResearchStateSchema.parse({
        ...input,
        lessonSources: [],
        research: { context: '{}', summary: validSummary, youtube: null },
        stage: 'research',
      })
    );
    const draftLesson = vi.fn(async ({ input }) =>
      LessonDraftStateSchema.parse({
        ...input,
        draft: {
          contentBlocks: [{ markdown: '## Relazione happens-before', type: 'markdown' }],
          generatedVisuals: [],
          imageRefs: [],
        },
        stage: 'draft',
      })
    );
    const services = makeServices({ draftLesson, researchLesson });
    const researchStep = findNode('research-lesson') as StepDefinition<
      LessonYouTubeState,
      LessonResearchState,
      LessonGenerationWorkflowConfig,
      LessonGenerationWorkflowServices
    >;
    const draftStep = findNode('draft-lesson') as StepDefinition<
      LessonResearchState,
      LessonDraftState,
      LessonGenerationWorkflowConfig,
      LessonGenerationWorkflowServices
    >;

    const researchOutput = await researchStep.run({
      attemptNumber: 1,
      config,
      execution: { nodeInstanceId: 'research-lesson', runId: 'run-1' },
      idempotencyKey: 'research-key',
      input: youtubeState,
      retryFeedback: '',
      services,
      signal: new AbortController().signal,
    });
    const draftOutput = await draftStep.run({
      attemptNumber: 1,
      config,
      execution: { nodeInstanceId: 'draft-lesson', runId: 'run-1' },
      idempotencyKey: 'draft-key',
      input: researchOutput,
      retryFeedback: '',
      services,
      signal: new AbortController().signal,
    });

    expect(researchOutput).toMatchObject({
      research: { summary: validSummary },
      stage: 'research',
    });
    expect(draftOutput).toMatchObject({ stage: 'draft' });
    expect(researchLesson).toHaveBeenCalledOnce();
    expect(draftLesson).toHaveBeenCalledOnce();
  });

  test('commits a planned sublesson before compacting into the unchanged lesson pipeline', async () => {
    const persistSublesson = vi.fn(async () => undefined);
    const undoSublesson = vi.fn(async () => undefined);
    const services = makeServices({ persistSublesson, undoSublesson });
    const finalize = findNode('finalize-sublesson') as StepDefinition<
      SublessonPlanState,
      SublessonReadyState,
      LessonGenerationWorkflowConfig,
      LessonGenerationWorkflowServices
    >;
    const compact = findNode('compact-sublesson-request') as StepDefinition<
      SublessonReadyState,
      unknown,
      LessonGenerationWorkflowConfig,
      LessonGenerationWorkflowServices
    >;
    const execution = { nodeInstanceId: 'finalize-sublesson', runId: 'run-1' };
    const transaction = {} as TransactionSql;

    const output = await finalize.run({
      attemptNumber: 1,
      config,
      execution,
      idempotencyKey: 'sublesson-key',
      input: sublessonPlanState,
      retryFeedback: '',
      services,
      signal: new AbortController().signal,
    });
    await finalize.commit?.({
      config,
      execution,
      input: sublessonPlanState,
      output,
      services,
      transaction,
    });
    await finalize.undo?.({
      config,
      execution,
      idempotencyKey: 'undo-sublesson-key',
      input: sublessonPlanState,
      output,
      services,
      signal: new AbortController().signal,
    });
    const request = await compact.run({
      attemptNumber: 1,
      config,
      execution: { nodeInstanceId: 'compact-sublesson-request', runId: 'run-1' },
      idempotencyKey: 'compact-key',
      input: output,
      retryFeedback: '',
      services,
      signal: new AbortController().signal,
    });

    expect(output).toEqual(sublessonReadyState);
    expect(persistSublesson).toHaveBeenCalledWith({
      input: sublessonPlanState,
      output: sublessonReadyState,
      transaction,
    });
    expect(undoSublesson).toHaveBeenCalledWith({
      execution,
      input: sublessonPlanState,
      output: sublessonReadyState,
      signal: expect.any(AbortSignal),
    });
    expect(request).toEqual(sublessonReadyState.request);
  });

  test('maps an unexpected provider error to a stable stage failure with redacted provider details', async () => {
    const draftStep = findNode('draft-lesson') as StepDefinition<
      LessonResearchState,
      unknown,
      LessonGenerationWorkflowConfig,
      LessonGenerationWorkflowServices
    >;
    const researchState = LessonResearchStateSchema.parse({
      discoveredYoutubeSources: [],
      documentAssetOwners: [],
      documentSourceHash: null,
      existingDossierJson: null,
      existingSources: [],
      lessonInputData: {
        description: aidsState.lessonInputData.description,
        imageCandidates: [],
        instructionPacks: [],
        language: 'Italiano',
        pedagogicalContext: '',
        previousLessonTitles: ['Unità di calcolo'],
        sectionTitle: aidsState.lessonInputData.sectionTitle,
        sourceContext: 'Estratti originali già selezionati per la lezione.',
      },
      lessonSources: [],
      originalSources: [],
      pdfImages: [],
      request: aidsState.request,
      requiresCoverageAssessment: false,
      research: { context: '', summary: null, youtube: null },
      sourceFingerprint: aidsState.sourceFingerprint,
      stage: 'research',
      targetFingerprint: aidsState.targetFingerprint,
      warnings: [],
      youtubePlanning: {
        courseTitle: 'Fondamenti dei sistemi distribuiti',
        keyConcepts: ['happens-before'],
      },
    });
    const services = makeServices({
      draftLesson: vi.fn(async () => {
        const providerError = new APICallError({
          data: {
            error: {
              code: 400,
              message: 'provider rejected schema',
              metadata: {
                error_type: 'invalid_request',
                provider_code: 'reasoning_required',
              },
              param: 'reasoning',
            },
          },
          message: 'provider rejected schema api_key=provider-secret',
          requestBodyValues: { prompt: 'private-request-marker' },
          responseBody: 'upstream timeout authorization=Bearer provider-token',
          responseHeaders: { 'retry-after': '17' },
          statusCode: 400,
          url: 'https://openrouter.ai/api/v1/chat/completions',
        });
        throw Object.assign(new Error('token=must-not-be-checkpointed', { cause: providerError }), {
          code: 'lesson_provider_failed',
          name: 'ProviderTransientError',
        });
      }),
    });

    const failure = await draftStep
      .run({
        attemptNumber: 1,
        config,
        execution: { nodeInstanceId: 'draft-lesson', runId: 'run-1' },
        idempotencyKey: 'draft-key',
        input: researchState,
        retryFeedback: '',
        services,
        signal: new AbortController().signal,
      })
      .catch(error => error);

    expect(failure.failure).toEqual({
      code: 'lesson_draft_failed',
      details: {
        diagnostic: {
          cause: {
            code: 400,
            message: 'Provider error: invalid_request.',
            originalMessage: 'provider rejected schema api_key=[REDACTED]',
            parameter: 'reasoning',
            providerCode: 'reasoning_required',
            providerErrorType: 'invalid_request',
            providerResponse: 'upstream timeout authorization=[REDACTED]',
            status: 400,
            type: 'AI_APICallError',
          },
          code: 'lesson_provider_failed',
          message: 'The lesson draft could not be generated.',
          originalMessage: 'token=[REDACTED]',
          type: 'ProviderTransientError',
        },
        model: createWorkflowModelDiagnostic(modelConfig, 'lesson'),
      },
      kind: 'operational',
      message: 'The lesson draft could not be generated.',
      retryAfterMs: 17_000,
    });
    expect(JSON.stringify(failure)).toContain('provider rejected schema');
    expect(JSON.stringify(failure)).toContain('upstream timeout');
    expect(JSON.stringify(failure)).not.toContain('private-request-marker');
    expect(JSON.stringify(failure)).not.toContain('provider-secret');
    expect(JSON.stringify(failure)).not.toContain('provider-token');
  });

  test('fans out minimal visual inputs and returns failures beside the unchanged lesson state', () => {
    const visualFanOut = findNode('render-visuals') as FanOutDefinition<
      LessonAidsState,
      LessonVisualWorkflowInput,
      LessonVisualWorkflowResult,
      unknown,
      LessonGenerationWorkflowConfig,
      LessonGenerationWorkflowServices
    >;
    const visualInputs = visualFanOut.inputs(aidsState);
    const failure = {
      code: 'lesson_visual_generation_incomplete',
      kind: 'operational' as const,
      message: 'The lesson visual could not be completed.',
    };
    const visualInput = visualInputs[0];
    if (!visualInput) throw new Error('The visual fan-out did not produce its declared input.');
    const results: readonly FanOutResult<(typeof visualInputs)[number], unknown>[] = [
      { failure, input: visualInput, key: visualPlan.slotId, status: 'failed' },
    ];
    const combined = visualFanOut.fanIn(results, aidsState);

    expect(visualInputs).toHaveLength(1);
    expect(visualInputs[0]).toMatchObject({
      contextFingerprint: buildLessonVisualContextFingerprint({
        lessonMarkdown: '## Relazione happens-before\nLa causalità induce un ordine parziale.',
        sectionDescription: aidsState.lessonInputData.description,
        sectionTitle: aidsState.lessonInputData.sectionTitle,
      }),
      plan: visualPlan,
      projectId: 'project-1',
      sectionId: 'section-1',
      userId: 'user-1',
    });
    expect(visualInputs[0]).not.toHaveProperty('lessonSources');
    expect(combined).toEqual({
      lesson: aidsState,
      stage: 'visual-results',
      visualResults: [{ failure, slotId: visualPlan.slotId, status: 'failed' }],
    });

    const fullMarkdown = 'contenuto esteso '.repeat(MAX_VISUAL_LESSON_CHARS);
    const longLessonState = LessonAidsStateSchema.parse({
      ...aidsState,
      draft: {
        ...aidsState.draft,
        contentBlocks: [
          { markdown: fullMarkdown, type: 'markdown' },
          { slotId: visualPlan.slotId, type: 'generated-visual' },
        ],
      },
    });
    const [boundedInput] = visualFanOut.inputs(longLessonState);

    expect(boundedInput?.lessonMarkdown).toHaveLength(MAX_VISUAL_LESSON_CHARS);
    expect(boundedInput?.contextFingerprint).toBe(
      buildLessonVisualContextFingerprint({
        lessonMarkdown: fullMarkdown.trim(),
        sectionDescription: longLessonState.lessonInputData.description,
        sectionTitle: longLessonState.lessonInputData.sectionTitle,
      })
    );

    const filteredState = LessonAidsStateSchema.parse({
      ...aidsState,
      draft: {
        ...aidsState.draft,
        contentBlocks: [
          { markdown: 'Testo', type: 'markdown' },
          { slotId: visualPlan.slotId, type: 'generated-visual' },
          { slotId: 'repeated-block', type: 'generated-visual' },
          { slotId: 'repeated-block', type: 'generated-visual' },
        ],
        generatedVisuals: [
          visualPlan,
          { ...visualPlan, title: 'Duplicato ignorato' },
          { ...visualPlan, slotId: 'orphan-plan' },
          { ...visualPlan, slotId: 'repeated-block' },
        ],
      },
    });

    expect(visualFanOut.inputs(filteredState).map(input => input.plan.slotId)).toEqual([
      visualPlan.slotId,
    ]);
  });

  test.each([
    ['missing-image', false],
    ['registered-image', true],
  ] as const)('uses source images in visual routing only when %s is available', (assetId, available) => {
    const visualFanOut = findNode('render-visuals') as FanOutDefinition<
      LessonAidsState,
      LessonVisualWorkflowInput,
      LessonVisualWorkflowResult,
      unknown,
      LessonGenerationWorkflowConfig,
      LessonGenerationWorkflowServices
    >;
    const state = LessonAidsStateSchema.parse({
      ...aidsState,
      draft: {
        ...aidsState.draft,
        imageRefs: [{ assetId, alt: 'Printed diagram', caption: '', anchorHeading: '' }],
      },
      lessonInputData: {
        ...aidsState.lessonInputData,
        imageCandidates: [{ id: 'registered-image', sourceOrder: 0, visibleLabel: 'Diagram' }],
      },
      pdfImages: [
        {
          id: 'registered-image',
          asset: { id: 'a'.repeat(64), hash: 'b'.repeat(64), byteSize: 64, mediaType: 'image/png' },
          sourceOrder: 0,
          textBefore: '',
          textAfter: '',
        },
      ],
    });
    expect(visualFanOut.inputs(state)[0]?.hasSourceImage).toBe(available);
  });

  test('takes studio narration from the structured slot even with a later inline reference', () => {
    const visualFanOut = findNode('render-visuals') as FanOutDefinition<
      LessonAidsState,
      LessonVisualWorkflowInput,
      LessonVisualWorkflowResult,
      unknown,
      LessonGenerationWorkflowConfig,
      LessonGenerationWorkflowServices
    >;
    const narration = 'Compare the first two values before swapping them.';
    const state = LessonAidsStateSchema.parse({
      ...aidsState,
      draft: {
        ...aidsState.draft,
        contentBlocks: [
          { type: 'markdown', markdown: narration },
          { type: 'generated-visual', slotId: visualPlan.slotId },
          {
            type: 'markdown',
            markdown: `A later summary recalls the example. {{VISUAL_EXAMPLE:${visualPlan.slotId}}}`,
          },
        ],
      },
    });

    expect(visualFanOut.inputs(state)[0]?.studioNarration).toBe(narration);
    expect(visualFanOut.inputs(state)[0]?.studioLanguage).toBe(state.lessonInputData.language);
  });

  test('routes depiction plans to the raster renderer before fan-out', () => {
    const visualFanOut = findNode('render-visuals') as FanOutDefinition<
      LessonAidsState,
      LessonVisualWorkflowInput,
      LessonVisualWorkflowResult,
      unknown,
      LessonGenerationWorkflowConfig,
      LessonGenerationWorkflowServices
    >;
    const depictionState = LessonAidsStateSchema.parse({
      ...aidsState,
      draft: {
        ...aidsState.draft,
        generatedVisuals: [
          { ...visualPlan, requiresDepiction: true, visualType: 'structural_svg' },
        ],
      },
    });

    expect(visualFanOut.inputs(depictionState)[0]?.plan).toMatchObject({
      requiresDepiction: true,
      visualType: 'illustrative_image',
    });
  });

  test('delegates the atomic lesson commit and its idempotent undo', async () => {
    const persistLesson = vi.fn(async () => undefined);
    const undoLesson = vi.fn(async () => undefined);
    const services = makeServices({ persistLesson, undoLesson });
    const persistStep = findNode('persist-lesson') as StepDefinition<
      LessonVisualsState,
      LessonPersistenceState,
      LessonGenerationWorkflowConfig,
      LessonGenerationWorkflowServices
    >;
    const execution = { nodeInstanceId: 'persist-lesson', runId: 'run-1' };
    const transaction = {} as TransactionSql;

    const output = await persistStep.run({
      attemptNumber: 1,
      config,
      execution,
      idempotencyKey: 'persist-key',
      input: visualsState,
      retryFeedback: '',
      services,
      signal: new AbortController().signal,
    });
    await persistStep.commit?.({
      config,
      execution,
      input: visualsState,
      output,
      services,
      transaction,
    });
    await persistStep.undo?.({
      config,
      execution,
      idempotencyKey: 'undo-key',
      input: visualsState,
      output,
      services,
      signal: new AbortController().signal,
    });

    expect(output).toEqual(persistenceState);
    expect(persistLesson).toHaveBeenCalledWith({
      execution,
      input: visualsState,
      output: persistenceState,
      transaction,
    });
    expect(undoLesson).toHaveBeenCalledWith({
      execution,
      idempotencyKey: 'undo-key',
      input: visualsState,
      output: persistenceState,
      signal: expect.any(AbortSignal),
    });
  });

  test('finalizes the public result and publishes its revision', async () => {
    const finalResult = { ...persistenceState.result, projectRevision: 4 };
    const finalizeLesson = vi.fn(async () => finalResult);
    const services = makeServices({ finalizeLesson });
    const returnStep = findNode('return-generated-lesson') as StepDefinition<
      LessonPersistenceState,
      typeof finalResult,
      LessonGenerationWorkflowConfig,
      LessonGenerationWorkflowServices
    >;
    const execution = { nodeInstanceId: 'return-generated-lesson', runId: 'run-1' };

    const output = await returnStep.run({
      attemptNumber: 1,
      config,
      execution,
      idempotencyKey: 'finalize-key',
      input: persistenceState,
      retryFeedback: '',
      services,
      signal: new AbortController().signal,
    });
    expect(output).toEqual(finalResult);
    expect(finalizeLesson).toHaveBeenCalledWith(
      expect.objectContaining({ execution, input: persistenceState })
    );
    const publishRevision = findNode('publish-project-revision') as EmitDefinition<
      typeof finalResult
    >;
    expect(publishRevision.payload(output)).toEqual({
      projectId: 'project-1',
      revision: 4,
    });
  });
});
