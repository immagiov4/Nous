import type { LessonNodeModels } from '@shared/account/modelProfiles';
import { MAX_VISUAL_LESSON_CHARS } from '@shared/lesson/lessonGenerationPolicy';
import { segmentLessonPlayback } from '@shared/playback/lessonPlayback';
import { playbackVisualSections } from '@shared/playback/playbackVisualSections';
import type { TransactionSql } from 'postgres';
import * as z from 'zod';
import {
  type GlobalModelConfig,
  type TextModelSlot,
  withTextModelTarget,
} from '../../config/modelConfig.js';
import { resolveLessonResearchRequest } from '../../services/lesson-generation/lessonGenerationModel.js';
import {
  collectLessonVisualPlans,
  toLessonContent,
} from '../../services/lesson-generation/lessonGenerationNormalization.js';
import { isResearchSourceSelected } from '../../services/sources/researchSourceRouting.js';
import {
  type LessonVisualModelConfig,
  LessonVisualModelConfigSchema,
} from '../../services/visuals/lessonVisualModelConfig.js';
import { createWorkflowModelDiagnostic } from '../diagnostics/workflowErrorDiagnostics.js';
import {
  LESSON_PROJECT_REVISION_EVENT,
  PROJECT_REVISION_EVENT_SCHEMA_VERSION,
  ProjectRevisionEventSchema,
} from '../runtime/projectRevisionNotifications.js';
import { runWorkflowStage } from '../runtime/retryPolicy.js';
import { WorkflowExecutionDefaultsSchema } from '../shared/config.js';
import { emit, fanOut, routeBy, sequence, step, workflow } from '../shared/definition.js';
import { GlobalModelConfigSchema } from '../shared/modelConfigSchema.js';
import {
  DurableProfileTextTargetSchema,
  type ProfiledLiveModels,
  ProfiledLiveModelsSchema,
} from '../shared/profiledWorkflowModels.js';
import type {
  DeepReadonly,
  StepExecutionContext,
  StepFailure,
  WorkflowExecutionDefaults,
  WorkflowProviderEffectExecutor,
  WorkflowStepExecutionIdentity,
} from '../shared/types.js';
import { buildLessonVisualContextFingerprint } from '../visuals/lessonVisualContext.js';
import {
  createLessonVisualWorkflows,
  type LessonVisualWorkflowServices,
} from '../visuals/lessonVisualWorkflow.js';
import {
  CurrentLessonGenerationDurableSchemaSet,
  type LessonAidsState,
  type LessonAidsStateSchema,
  type LessonContextState,
  LessonContextStateSchema,
  type LessonCoverageState,
  LessonCoverageStateSchema,
  type LessonDraftState,
  type LessonDraftStateSchema,
  type LessonGenerationDurableSchemaSet,
  type LessonGenerationPreparationOutcome,
  type LessonGenerationPreparationOutcomeSchema,
  type LessonGenerationRequest,
  LessonGenerationRequestSchema,
  type LessonGenerationWorkflowInput,
  LessonGenerationWorkflowInputSchema,
  type LessonGenerationWorkflowResult,
  type LessonGenerationWorkflowResultSchema,
  type LessonPersistenceState,
  type LessonPersistenceStateSchema,
  type LessonResearchState,
  type LessonResearchStateSchema,
  type LessonReviewedState,
  type LessonReviewedStateSchema,
  type LessonSourcesState,
  type LessonSourcesStateSchema,
  type LessonVisualFanOutState,
  type LessonVisualFanOutStateSchema,
  type LessonVisualsState,
  type LessonVisualsStateSchema,
  type LessonYouTubePlanState,
  type LessonYouTubePlanStateSchema,
  type LessonYouTubeSearchState,
  type LessonYouTubeSearchStateSchema,
  type LessonYouTubeState,
  type LessonYouTubeStateSchema,
  PreviousEvidenceLessonGenerationDurableSchemaSet,
  PreviousLessonGenerationDurableSchemaSet,
  PreviousPreSceneLessonGenerationDurableSchemaSet,
  PreviousQuizExplanationLessonGenerationDurableSchemaSet,
  PreviousResearchContractLessonGenerationDurableSchemaSet,
  PreviousRoutingLessonGenerationDurableSchemaSet,
  type SublessonPlanState,
  SublessonPlanStateSchema,
  type SublessonReadyState,
  type SublessonReadyStateSchema,
} from './lessonGenerationWorkflowContract.js';
import {
  LegacyLessonVisualContractSchemas,
  toLegacyLessonVisualTypes,
} from './lessonGenerationWorkflowSchemas.js';

const LESSON_DOCUMENT_SOURCE_TIMEOUT_MS = 90_000;

export const LessonGenerationWorkflowConfigSchema = WorkflowExecutionDefaultsSchema.extend({
  models: GlobalModelConfigSchema,
  visual: LessonVisualModelConfigSchema,
});

export const ProfiledLessonGenerationWorkflowConfigSchema =
  LessonGenerationWorkflowConfigSchema.extend({
    lessonModels: z
      .object({
        draftLesson: DurableProfileTextTargetSchema,
        reviewLesson: DurableProfileTextTargetSchema,
        learningAids: DurableProfileTextTargetSchema,
      })
      .optional(),
    liveModels: ProfiledLiveModelsSchema.optional(),
  });

export type LessonGenerationWorkflowConfig = WorkflowExecutionDefaults & {
  readonly models: GlobalModelConfig;
  readonly lessonModels?: LessonNodeModels;
  readonly liveModels?: ProfiledLiveModels;
  readonly visual: LessonVisualModelConfig;
};

export function resolveLessonNodeModel(
  config: DeepReadonly<LessonGenerationWorkflowConfig>,
  node: keyof LessonNodeModels
): GlobalModelConfig {
  const models = config.models as GlobalModelConfig;
  const target = config.lessonModels?.[node];
  return target ? withTextModelTarget(models, 'lesson', target) : models;
}

export interface LessonGenerationStageContext<Input> {
  readonly diagnostics?: import('../diagnostics/workflowSubstageDiagnostics.js').WorkflowSubstageDiagnostics;
  readonly attemptNumber: number;
  readonly config: DeepReadonly<LessonGenerationWorkflowConfig>;
  readonly execution: WorkflowStepExecutionIdentity;
  readonly idempotencyKey: string;
  readonly input: Input;
  readonly previousAttemptFailure?: StepFailure;
  readonly providerEffect?: WorkflowProviderEffectExecutor;
  readonly retryFeedback: string;
  readonly signal: AbortSignal;
}

type LessonGenerationStage<Input, Output> = (
  context: LessonGenerationStageContext<Input>
) => Promise<Output>;

export interface LessonGenerationWorkflowServices extends LessonVisualWorkflowServices {
  readonly assessSourceCoverage: LessonGenerationStage<LessonContextState, LessonCoverageState>;
  readonly buildLessonPersistence: (
    context: LessonGenerationStageContext<LessonVisualsState>,
    captureCommittedAuthority?: boolean
  ) => Promise<LessonPersistenceState & { committedSourceFingerprint?: string }>;
  readonly draftLesson: LessonGenerationStage<LessonResearchState, LessonDraftState>;
  readonly selectLessonEvidence: LessonGenerationStage<LessonResearchState, LessonResearchState>;
  readonly finalizeLesson: LessonGenerationStage<
    LessonPersistenceState,
    LessonGenerationWorkflowResult
  >;
  readonly generateLearningAids: LessonGenerationStage<LessonReviewedState, LessonAidsState>;
  readonly normalizeLesson: LessonGenerationStage<LessonVisualFanOutState, LessonVisualsState>;
  readonly finalizeSublesson: LessonGenerationStage<SublessonPlanState, SublessonReadyState>;
  readonly persistLesson: (input: {
    execution: WorkflowStepExecutionIdentity;
    input: LessonVisualsState;
    output: LessonPersistenceState;
    transaction: TransactionSql;
    publishRevision?: boolean;
  }) => Promise<void>;
  readonly persistLessonVisuals?: (input: {
    execution: WorkflowStepExecutionIdentity;
    input: LessonVisualsState;
    transaction: TransactionSql;
  }) => Promise<void>;
  readonly finalizeSavedLesson?: LessonGenerationStage<
    LessonGenerationRequest,
    LessonGenerationWorkflowResult
  >;
  readonly persistSublesson: (input: {
    input: SublessonPlanState;
    output: SublessonReadyState;
    transaction: TransactionSql;
  }) => Promise<void>;
  readonly planSublesson: LessonGenerationStage<LessonGenerationWorkflowInput, SublessonPlanState>;
  readonly prepareLesson: LessonGenerationStage<
    LessonGenerationRequest,
    LessonGenerationPreparationOutcome
  >;
  readonly finalizeYouTubeResearch: LessonGenerationStage<
    LessonYouTubeSearchState,
    LessonYouTubeState
  >;
  readonly planResearchSources: LessonGenerationStage<LessonSourcesState, LessonSourcesState>;
  readonly planYouTubeResearch: LessonGenerationStage<LessonSourcesState, LessonYouTubePlanState>;
  readonly researchFallbackYouTube: LessonGenerationStage<
    LessonYouTubeSearchState,
    LessonYouTubeSearchState
  >;
  readonly researchLesson: (
    context: LessonGenerationStageContext<LessonYouTubeState> & { readonly selectEvidence: boolean }
  ) => Promise<LessonResearchState>;
  readonly researchSpecificYouTube: LessonGenerationStage<
    LessonYouTubePlanState,
    LessonYouTubeSearchState
  >;
  readonly reviewLesson: LessonGenerationStage<LessonDraftState, LessonReviewedState>;
  readonly stageDocumentSources: LessonGenerationStage<LessonCoverageState, LessonSourcesState>;
  readonly undoLesson: (input: {
    execution: WorkflowStepExecutionIdentity;
    idempotencyKey: string;
    input: LessonVisualsState;
    output: LessonPersistenceState;
    signal: AbortSignal;
  }) => Promise<void>;
  readonly undoSublesson: (input: {
    execution: WorkflowStepExecutionIdentity;
    input: SublessonPlanState;
    output: SublessonReadyState;
    signal: AbortSignal;
  }) => Promise<void>;
}

interface StageFailure<Input> {
  readonly code: string;
  readonly lessonNode?: keyof LessonNodeModels;
  readonly message: string;
  readonly modelSlot?: TextModelSlot | ((input: Input, config: GlobalModelConfig) => TextModelSlot);
}

const runLessonStage = async <Input, Output, Services extends LessonGenerationWorkflowServices>(
  context: StepExecutionContext<Input, LessonGenerationWorkflowConfig, Services>,
  failure: StageFailure<Input>,
  operation: (stage: LessonGenerationStageContext<Input>) => Promise<Output>
): Promise<Output> => {
  const models = failure.lessonNode
    ? resolveLessonNodeModel(context.config, failure.lessonNode)
    : (context.config.models as GlobalModelConfig);
  const modelSlot =
    typeof failure.modelSlot === 'function'
      ? failure.modelSlot(context.input, models)
      : failure.modelSlot;
  return runWorkflowStage({
    failure: {
      code: failure.code,
      message: failure.message,
      ...(modelSlot
        ? { details: { model: createWorkflowModelDiagnostic(models, modelSlot) } }
        : {}),
    },
    operation: () => operation(context),
    signal: context.signal,
  });
};

const researchModelSlot = (input: LessonYouTubeState, config: GlobalModelConfig): TextModelSlot =>
  resolveLessonResearchRequest({
    config,
    coverageGaps: input.lessonInputData.coverageGaps,
    researchRouting: input.researchRouting,
    refreshResearch: input.request.forceRegenerate,
    sourceContext: input.lessonInputData.sourceContext,
  }).slot;

const lessonMarkdown = (state: LessonAidsState): string =>
  toLessonContent(state.draft.contentBlocks);

// Braces cannot occur in legacy inline reference IDs.
const structuredPlaybackVisualId = (slotId: string) => `{${slotId}}`;

const visualInputs = (
  state: LessonAidsState,
  supportsStudios: boolean,
  enginePlansBeats: boolean,
  useVisualBank: boolean
) => {
  const markdown = lessonMarkdown(state);
  const narrationBySlot = new Map<string, string>();
  if (supportsStudios) {
    const sources = state.draft.contentBlocks.map(block =>
      block.type === 'generated-visual'
        ? { type: 'generated-visual' as const, visualId: structuredPlaybackVisualId(block.slotId) }
        : block
    );
    for (const block of segmentLessonPlayback(sources)) {
      const { speech, visuals } = block;
      if (!useVisualBank && enginePlansBeats && playbackVisualSections(block, sources).length)
        continue;
      for (const visual of visuals) {
        if (visual.kind === 'generated-visual') narrationBySlot.set(visual.visualId, speech);
      }
    }
  }
  const contextFingerprint = buildLessonVisualContextFingerprint({
    lessonMarkdown: markdown,
    sectionDescription: state.lessonInputData.description,
    sectionTitle: state.lessonInputData.sectionTitle,
  });
  const pdfImageIds = new Set(state.pdfImages.map(image => image.id));
  const candidateIds = new Set(state.lessonInputData.imageCandidates.map(image => image.id));
  const hasSourceImage = state.draft.imageRefs.some(
    reference => pdfImageIds.has(reference.assetId) && candidateIds.has(reference.assetId)
  );
  return [...collectLessonVisualPlans(state.draft).values()].map(plan => {
    const studioNarration = narrationBySlot.get(structuredPlaybackVisualId(plan.slotId));
    return {
      contextFingerprint,
      ...(useVisualBank
        ? {
            hasSourceImage,
            studioLanguage: state.lessonInputData.language,
          }
        : {}),
      lessonMarkdown: markdown.slice(0, MAX_VISUAL_LESSON_CHARS),
      plan,
      projectId: state.request.projectId,
      sectionDescription: state.lessonInputData.description,
      sectionId: state.request.sectionId,
      sectionTitle: state.lessonInputData.sectionTitle,
      ...(studioNarration
        ? { studioNarration, studioLanguage: state.lessonInputData.language }
        : {}),
      userId: state.request.userId,
    };
  });
};

const createLessonGenerationWorkflowDefinition = <
  Config extends LessonGenerationWorkflowConfig = LessonGenerationWorkflowConfig,
  Services extends LessonGenerationWorkflowServices = LessonGenerationWorkflowServices,
>(
  executionDefaults: Config,
  configSchema: z.ZodType<Config>,
  durableSchemas: LessonGenerationDurableSchemaSet,
  persistTextFirst = false
) => {
  const visualWorkflow = createLessonVisualWorkflows<Config, Services>(
    executionDefaults,
    configSchema,
    durableSchemas.visualContract
  ).render;
  const runStage: typeof runLessonStage =
    durableSchemas.visualContract === LegacyLessonVisualContractSchemas
      ? async (context, failure, operation) =>
          toLegacyLessonVisualTypes(await runLessonStage(context, failure, operation))
      : runLessonStage;

  const useExistingLessonTarget = step<
    typeof LessonGenerationWorkflowInputSchema,
    typeof LessonGenerationRequestSchema,
    Config,
    Services
  >({
    id: 'use-existing-lesson-target',
    inputSchema: LessonGenerationWorkflowInputSchema,
    outputSchema: LessonGenerationRequestSchema,
    run: async ({ input }) => {
      if (input.kind !== 'existing') {
        throw new Error('The existing target route received a sublesson request.');
      }
      return input;
    },
  });

  const planSublesson = step<
    typeof LessonGenerationWorkflowInputSchema,
    typeof SublessonPlanStateSchema,
    Config,
    Services
  >({
    externalEffect: 'provider',
    id: 'plan-sublesson',
    inputSchema: LessonGenerationWorkflowInputSchema,
    outputSchema: SublessonPlanStateSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'sublesson_planning_failed',
          message: 'The sublesson metadata could not be planned.',
          modelSlot: 'lesson',
        },
        stage => context.services.planSublesson(stage)
      ),
  });

  const finalizeSublesson = step<
    typeof SublessonPlanStateSchema,
    typeof SublessonReadyStateSchema,
    Config,
    Services
  >({
    commit: ({ input, output, services, transaction }) =>
      services.persistSublesson({ input, output, transaction }),
    externalEffect: 'provider',
    id: 'finalize-sublesson',
    inputSchema: SublessonPlanStateSchema,
    outputSchema: durableSchemas.SublessonReadyStateSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'sublesson_source_mapping_failed',
          message: 'The sublesson source associations could not be finalized.',
          modelSlot: 'course',
        },
        stage => context.services.finalizeSublesson(stage)
      ),
    undo: ({ execution, input, output, services, signal }) =>
      services.undoSublesson({ execution, input, output, signal }),
  });

  const compactSublessonRequest = step<
    typeof SublessonReadyStateSchema,
    typeof LessonGenerationRequestSchema,
    Config,
    Services
  >({
    id: 'compact-sublesson-request',
    inputSchema: durableSchemas.SublessonReadyStateSchema,
    outputSchema: LessonGenerationRequestSchema,
    run: async ({ input }) => input.request,
  });

  const createSublessonTarget = sequence({
    id: 'create-sublesson-target',
    nodes: [planSublesson, finalizeSublesson, compactSublessonRequest] as const,
  });

  const routeLessonTarget = routeBy({
    cases: { existing: useExistingLessonTarget, sublesson: createSublessonTarget },
    id: 'route-lesson-target',
    inputSchema: LessonGenerationWorkflowInputSchema,
    outputSchema: LessonGenerationRequestSchema,
    select: input => input.kind,
  });

  const prepareLesson = step<
    typeof LessonGenerationRequestSchema,
    typeof LessonGenerationPreparationOutcomeSchema,
    Config,
    Services
  >({
    id: 'prepare-lesson',
    inputSchema: LessonGenerationRequestSchema,
    outputSchema: durableSchemas.LessonGenerationPreparationOutcomeSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'lesson_preparation_failed',
          message: 'The lesson generation context could not be prepared.',
        },
        stage => context.services.prepareLesson(stage)
      ),
  });

  const returnExistingLesson = step<
    typeof LessonGenerationPreparationOutcomeSchema,
    typeof LessonGenerationWorkflowResultSchema,
    Config,
    Services
  >({
    id: 'return-existing-lesson',
    inputSchema: durableSchemas.LessonGenerationPreparationOutcomeSchema,
    outputSchema: durableSchemas.LessonGenerationWorkflowResultSchema,
    run: async ({ input }) => {
      if (input.kind !== 'already-completed') {
        throw new Error('The existing-lesson route received a generation context.');
      }
      return input.result;
    },
  });

  const unwrapGenerationContext = step<
    typeof LessonGenerationPreparationOutcomeSchema,
    typeof LessonContextStateSchema,
    Config,
    Services
  >({
    id: 'unwrap-generation-context',
    inputSchema: durableSchemas.LessonGenerationPreparationOutcomeSchema,
    outputSchema: LessonContextStateSchema,
    run: async ({ input }) => {
      if (input.kind !== 'generate') {
        throw new Error('The generation route received an existing lesson.');
      }
      return input.state;
    },
  });

  const assessSourceCoverage = step<
    typeof LessonContextStateSchema,
    typeof LessonCoverageStateSchema,
    Config,
    Services
  >({
    externalEffect: 'provider',
    id: 'assess-source-coverage',
    inputSchema: LessonContextStateSchema,
    outputSchema: LessonCoverageStateSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'lesson_source_coverage_failed',
          message: 'The lesson source coverage could not be assessed.',
          modelSlot: 'research',
        },
        stage => context.services.assessSourceCoverage(stage)
      ),
  });

  const stageDocumentSources = step<
    typeof LessonCoverageStateSchema,
    typeof LessonSourcesStateSchema,
    Config,
    Services
  >({
    externalEffect: 'provider-with-postprocessing',
    id: 'stage-document-sources',
    inputSchema: LessonCoverageStateSchema,
    outputSchema: durableSchemas.LessonSourcesStateSchema,
    timeoutMs: LESSON_DOCUMENT_SOURCE_TIMEOUT_MS,
    run: context =>
      runStage(
        context,
        {
          code: 'lesson_document_sources_failed',
          message: 'The lesson document sources could not be prepared.',
        },
        stage => context.services.stageDocumentSources(stage)
      ),
  });

  const bypassYouTubeResearch = step<
    typeof LessonSourcesStateSchema,
    typeof LessonYouTubeStateSchema,
    Config,
    Services
  >({
    id: 'bypass-youtube-research',
    inputSchema: durableSchemas.LessonSourcesStateSchema,
    outputSchema: durableSchemas.LessonYouTubeStateSchema,
    run: async ({ input }) => ({
      ...input,
      discoveredYoutubeSources: [],
      research: { context: '', youtube: null },
      stage: 'youtube',
    }),
  });

  const planYouTubeResearch = step<
    typeof LessonSourcesStateSchema,
    typeof LessonYouTubePlanStateSchema,
    Config,
    Services
  >({
    externalEffect: 'provider',
    id: 'plan-youtube-research',
    inputSchema: durableSchemas.LessonSourcesStateSchema,
    outputSchema: durableSchemas.LessonYouTubePlanStateSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'lesson_youtube_research_failed',
          message: 'The optional lesson video research could not be completed.',
        },
        stage => context.services.planYouTubeResearch(stage)
      ),
  });

  const researchSpecificYouTube = step<
    typeof LessonYouTubePlanStateSchema,
    typeof LessonYouTubeSearchStateSchema,
    Config,
    Services
  >({
    externalEffect: 'provider',
    id: 'research-specific-youtube',
    inputSchema: durableSchemas.LessonYouTubePlanStateSchema,
    outputSchema: durableSchemas.LessonYouTubeSearchStateSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'lesson_youtube_research_failed',
          message: 'The optional lesson video research could not be completed.',
        },
        stage => context.services.researchSpecificYouTube(stage)
      ),
  });

  const researchFallbackYouTube = step<
    typeof LessonYouTubeSearchStateSchema,
    typeof LessonYouTubeSearchStateSchema,
    Config,
    Services
  >({
    externalEffect: 'provider',
    id: 'research-fallback-youtube',
    inputSchema: durableSchemas.LessonYouTubeSearchStateSchema,
    outputSchema: durableSchemas.LessonYouTubeSearchStateSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'lesson_youtube_research_failed',
          message: 'The optional lesson video research could not be completed.',
        },
        stage => context.services.researchFallbackYouTube(stage)
      ),
  });

  const finalizeYouTubeResearch = step<
    typeof LessonYouTubeSearchStateSchema,
    typeof LessonYouTubeStateSchema,
    Config,
    Services
  >({
    id: 'finalize-youtube-research',
    inputSchema: durableSchemas.LessonYouTubeSearchStateSchema,
    outputSchema: durableSchemas.LessonYouTubeStateSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'lesson_youtube_research_failed',
          message: 'The optional lesson video research could not be completed.',
        },
        stage => context.services.finalizeYouTubeResearch(stage)
      ),
  });

  const keepYouTubeSearchResult = step<
    typeof LessonYouTubeSearchStateSchema,
    typeof LessonYouTubeSearchStateSchema,
    Config,
    Services
  >({
    id: 'keep-youtube-search-result',
    inputSchema: durableSchemas.LessonYouTubeSearchStateSchema,
    outputSchema: durableSchemas.LessonYouTubeSearchStateSchema,
    run: async ({ input }) => input,
  });

  const routeYouTubeFallback = routeBy({
    cases: { fallback: researchFallbackYouTube, finalize: keepYouTubeSearchResult },
    id: 'route-youtube-fallback',
    inputSchema: durableSchemas.LessonYouTubeSearchStateSchema,
    outputSchema: durableSchemas.LessonYouTubeSearchStateSchema,
    select: input =>
      input.youtubeSearchPlan !== null &&
      input.youtubeSearchOutcome?.discoveredVideoCount === 0 &&
      input.youtubeSearchPlan.fallbackQuery !== input.youtubeSearchPlan.specificQuery
        ? 'fallback'
        : 'finalize',
  });

  const researchYouTube = sequence({
    id: 'research-youtube',
    nodes: [
      planYouTubeResearch,
      researchSpecificYouTube,
      routeYouTubeFallback,
      finalizeYouTubeResearch,
    ] as const,
  });

  const planSourceResearch = step<
    typeof LessonSourcesStateSchema,
    typeof LessonSourcesStateSchema,
    Config,
    Services
  >({
    id: 'plan-lesson-research-sources',
    externalEffect: 'provider',
    inputSchema: durableSchemas.LessonSourcesStateSchema,
    outputSchema: durableSchemas.LessonSourcesStateSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'lesson_research_routing_failed',
          message: 'The lesson research sources could not be selected.',
          modelSlot: 'context',
        },
        stage => context.services.planResearchSources(stage)
      ),
  });
  const routeYouTubeResearch = routeBy({
    cases: { bypass: bypassYouTubeResearch, research: researchYouTube },
    id: 'route-youtube-research',
    inputSchema: durableSchemas.LessonSourcesStateSchema,
    outputSchema: durableSchemas.LessonYouTubeStateSchema,
    select: input => {
      if (input.researchRouting) {
        return isResearchSourceSelected(input.researchRouting, 'youtube') ? 'research' : 'bypass';
      }
      return input.request.forceRegenerate || input.existingDossierJson === null
        ? 'research'
        : 'bypass';
    },
  });

  const researchLesson = step<
    typeof LessonYouTubeStateSchema,
    typeof LessonResearchStateSchema,
    Config,
    Services
  >({
    externalEffect: 'provider',
    id: 'research-lesson',
    inputSchema: durableSchemas.LessonYouTubeStateSchema,
    outputSchema: durableSchemas.LessonResearchStateSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'lesson_research_failed',
          message: 'The lesson research could not be completed.',
          modelSlot: researchModelSlot,
        },
        stage =>
          context.services.researchLesson({
            ...stage,
            selectEvidence: durableSchemas.evidence,
          })
      ),
  });

  const selectLessonEvidence = step<
    typeof LessonResearchStateSchema,
    typeof LessonResearchStateSchema,
    Config,
    Services
  >({
    externalEffect: 'provider',
    id: 'select-lesson-evidence',
    inputSchema: durableSchemas.LessonResearchStateSchema,
    outputSchema: durableSchemas.LessonResearchStateSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'lesson_evidence_selection_failed',
          message: 'The lesson evidence could not be selected.',
          modelSlot: 'lesson',
        },
        stage => context.services.selectLessonEvidence(stage)
      ),
  });

  const draftLesson = step<
    typeof LessonResearchStateSchema,
    typeof LessonDraftStateSchema,
    Config,
    Services
  >({
    externalEffect: 'provider',
    id: 'draft-lesson',
    inputSchema: durableSchemas.LessonResearchStateSchema,
    outputSchema: durableSchemas.LessonDraftStateSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'lesson_draft_failed',
          lessonNode: 'draftLesson',
          message: 'The lesson draft could not be generated.',
          modelSlot: 'lesson',
        },
        stage => context.services.draftLesson(stage)
      ),
  });

  const reviewLesson = step<
    typeof LessonDraftStateSchema,
    typeof LessonReviewedStateSchema,
    Config,
    Services
  >({
    externalEffect: durableSchemas.evidence ? 'provider-with-postprocessing' : 'provider',
    id: 'review-lesson',
    inputSchema: durableSchemas.LessonDraftStateSchema,
    outputSchema: durableSchemas.LessonReviewedStateSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'lesson_review_failed',
          lessonNode: 'reviewLesson',
          message: 'The lesson draft could not be verified.',
          modelSlot: 'lesson',
        },
        stage => context.services.reviewLesson(stage)
      ),
  });

  const generateLearningAids = step<
    typeof LessonReviewedStateSchema,
    typeof LessonAidsStateSchema,
    Config,
    Services
  >({
    externalEffect: 'provider',
    id: 'generate-learning-aids',
    inputSchema: durableSchemas.LessonReviewedStateSchema,
    outputSchema: durableSchemas.LessonAidsStateSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'lesson_learning_aids_failed',
          message: 'The optional lesson learning aids could not be generated.',
          lessonNode: 'learningAids',
          modelSlot: 'lesson',
        },
        stage => context.services.generateLearningAids(stage)
      ),
  });

  const renderVisuals = fanOut({
    failureMode: 'collect',
    fanIn: (results, parentInput): LessonVisualFanOutState => ({
      lesson: parentInput,
      stage: 'visual-results',
      visualResults: results.map(result =>
        result.status === 'completed' && result.output.visual
          ? {
              assetOwners: result.output.assetOwners,
              slotId: result.input.plan.slotId,
              status: 'completed',
              visual: result.output.visual,
            }
          : {
              failure:
                result.status === 'failed'
                  ? result.failure
                  : {
                      kind: 'permanent',
                      code: 'lesson_visual_bank_text_fallback',
                      message: 'This passage does not need an additional illustration.',
                    },
              slotId: result.input.plan.slotId,
              status: 'failed',
            }
      ),
    }),
    id: 'render-visuals',
    inputSchema: durableSchemas.LessonAidsStateSchema,
    inputs: state =>
      visualInputs(
        state,
        durableSchemas.visualContract.supportsStudioGeneration,
        durableSchemas.visualContract.enginePlansStudioBeats,
        durableSchemas.visualContract.useVisualBank
      ),
    itemSchema: visualWorkflow.inputSchema,
    keyBy: input => input.plan.slotId,
    outputSchema: durableSchemas.LessonVisualFanOutStateSchema,
    worker: visualWorkflow,
  });

  const normalizeLesson = step<
    typeof LessonVisualFanOutStateSchema,
    typeof LessonVisualsStateSchema,
    Config,
    Services
  >({
    id: 'normalize-lesson',
    inputSchema: durableSchemas.LessonVisualFanOutStateSchema,
    outputSchema: durableSchemas.LessonVisualsStateSchema,
    run: context =>
      runStage(
        context,
        { code: 'lesson_normalization_failed', message: 'The lesson could not be normalized.' },
        stage => context.services.normalizeLesson(stage)
      ),
  });

  const persistLesson = step<
    typeof LessonVisualsStateSchema,
    typeof LessonPersistenceStateSchema,
    Config,
    Services
  >({
    commit: ({ execution, input, output, services, transaction }) =>
      services.persistLesson({ execution, input, output, transaction }),
    id: 'persist-lesson',
    inputSchema: durableSchemas.LessonVisualsStateSchema,
    outputSchema: durableSchemas.LessonPersistenceStateSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'lesson_persistence_failed',
          message: 'The lesson could not be prepared for saving.',
        },
        stage => context.services.buildLessonPersistence(stage)
      ),
    undo: ({ execution, idempotencyKey, input, output, services, signal }) =>
      services.undoLesson({ execution, idempotencyKey, input, output, signal }),
  });

  const returnGeneratedLesson = step<
    typeof LessonPersistenceStateSchema,
    typeof LessonGenerationWorkflowResultSchema,
    Config,
    Services
  >({
    id: 'return-generated-lesson',
    inputSchema: durableSchemas.LessonPersistenceStateSchema,
    outputSchema: durableSchemas.LessonGenerationWorkflowResultSchema,
    run: context =>
      runStage(
        context,
        {
          code: 'lesson_finalization_failed',
          message: 'The saved lesson could not be finalized.',
        },
        stage => context.services.finalizeLesson(stage)
      ),
  });

  const publishProjectRevision = emit({
    event: LESSON_PROJECT_REVISION_EVENT,
    id: 'publish-project-revision',
    inputSchema: durableSchemas.LessonGenerationWorkflowResultSchema,
    payload: result =>
      ProjectRevisionEventSchema.parse({
        projectId: result.projectId,
        revision: result.projectRevision,
      }),
  });

  const ReviewedCommitSchema = z.object({
    lesson: durableSchemas.LessonAidsStateSchema,
    normalized: durableSchemas.LessonVisualsStateSchema,
    persistence: durableSchemas.LessonPersistenceStateSchema,
  });
  const persistReviewedLesson = step({
    id: 'persist-reviewed-lesson',
    inputSchema: durableSchemas.LessonAidsStateSchema,
    outputSchema: ReviewedCommitSchema,
    run: (context: StepExecutionContext<LessonAidsState, Config, Services>) =>
      runStage(
        context,
        { code: 'lesson_persistence_failed', message: 'The reviewed lesson could not be saved.' },
        async stage => {
          const lesson = stage.input;
          const normalized = await context.services.normalizeLesson({
            ...stage,
            input: {
              lesson: {
                ...lesson,
                draft: {
                  ...lesson.draft,
                  contentBlocks: lesson.draft.contentBlocks.filter(
                    block => block.type !== 'generated-visual'
                  ),
                },
              },
              stage: 'visual-results',
              visualResults: [],
            },
          });
          const persistence = await context.services.buildLessonPersistence(
            { ...stage, input: normalized },
            true
          );
          if (!persistence.committedSourceFingerprint) {
            throw new Error('The saved lesson source fingerprint is required.');
          }
          return {
            lesson: { ...lesson, sourceFingerprint: persistence.committedSourceFingerprint },
            normalized,
            persistence,
          };
        }
      ),
    commit: ({ execution, output, services, transaction }) =>
      services.persistLesson({
        execution,
        input: output.normalized,
        output: output.persistence,
        transaction,
        publishRevision: true,
      }),
  });
  const startOptionalVisuals = step<
    typeof ReviewedCommitSchema,
    typeof LessonAidsStateSchema,
    Config,
    Services
  >({
    id: 'start-optional-visuals',
    inputSchema: ReviewedCommitSchema,
    outputSchema: durableSchemas.LessonAidsStateSchema,
    run: async ({ input }) => input.lesson,
  });
  const attachOptionalVisuals = step<
    typeof LessonVisualsStateSchema,
    typeof LessonGenerationRequestSchema,
    Config,
    Services
  >({
    id: 'attach-optional-visuals',
    inputSchema: durableSchemas.LessonVisualsStateSchema,
    outputSchema: LessonGenerationRequestSchema,
    run: async ({ input }) => input.request,
    commit: ({ execution, input, services, transaction }) => {
      if (!services.persistLessonVisuals) throw new Error('Lesson visual persistence is required.');
      return services.persistLessonVisuals({ execution, input, transaction });
    },
  });
  const returnSavedLesson = step({
    id: 'return-saved-lesson',
    inputSchema: LessonGenerationRequestSchema,
    outputSchema: durableSchemas.LessonGenerationWorkflowResultSchema,
    run: (context: StepExecutionContext<LessonGenerationRequest, Config, Services>) => {
      const finalize = context.services.finalizeSavedLesson;
      if (!finalize) throw new Error('Saved lesson finalization is required.');
      return runStage(
        context,
        {
          code: 'lesson_finalization_failed',
          message: 'The saved lesson could not be finalized.',
        },
        finalize
      );
    },
  });
  const reviewedLessonNodes = [
    unwrapGenerationContext,
    assessSourceCoverage,
    stageDocumentSources,
    ...(durableSchemas.routing ? ([planSourceResearch] as const) : []),
    routeYouTubeResearch,
    researchLesson,
    ...(durableSchemas.evidence ? ([selectLessonEvidence] as const) : []),
    draftLesson,
    reviewLesson,
    generateLearningAids,
  ] as const;
  const generateLesson = persistTextFirst
    ? sequence({
        id: 'generate-lesson',
        nodes: [
          ...reviewedLessonNodes,
          persistReviewedLesson,
          startOptionalVisuals,
          renderVisuals,
          normalizeLesson,
          attachOptionalVisuals,
          returnSavedLesson,
        ] as const,
      })
    : sequence({
        id: 'generate-lesson',
        nodes: [
          ...reviewedLessonNodes,
          renderVisuals,
          normalizeLesson,
          persistLesson,
          returnGeneratedLesson,
          publishProjectRevision,
        ] as const,
      });

  const routePreparedLesson = routeBy({
    cases: { 'already-completed': returnExistingLesson, generate: generateLesson },
    id: 'route-prepared-lesson',
    inputSchema: durableSchemas.LessonGenerationPreparationOutcomeSchema,
    outputSchema: durableSchemas.LessonGenerationWorkflowResultSchema,
    select: outcome => outcome.kind,
  });

  return workflow({
    compatibilityId: 'lesson-generation-v1',
    configSchema,
    executionDefaults,
    events: {
      [LESSON_PROJECT_REVISION_EVENT]: {
        durability: 'durable',
        schema: ProjectRevisionEventSchema,
        schemaVersion: PROJECT_REVISION_EVENT_SCHEMA_VERSION,
      },
    },
    id: 'lesson-generation',
    inputSchema: LessonGenerationWorkflowInputSchema,
    outputSchema: durableSchemas.LessonGenerationWorkflowResultSchema,
    root: sequence({
      id: 'lesson-generation',
      nodes: [routeLessonTarget, prepareLesson, routePreparedLesson] as const,
    }),
  });
};

export const createLessonGenerationWorkflow = <
  Config extends LessonGenerationWorkflowConfig = LessonGenerationWorkflowConfig,
  Services extends LessonGenerationWorkflowServices = LessonGenerationWorkflowServices,
>(
  executionDefaults: Config,
  configSchema: z.ZodType<Config> = LessonGenerationWorkflowConfigSchema as z.ZodType<Config>,
  durableSchemas: LessonGenerationDurableSchemaSet = CurrentLessonGenerationDurableSchemaSet,
  persistTextFirst = false
) =>
  createLessonGenerationWorkflowDefinition<Config, Services>(
    executionDefaults,
    configSchema,
    durableSchemas,
    persistTextFirst
  );

export const createPreviousLessonGenerationWorkflow = <
  Config extends LessonGenerationWorkflowConfig = LessonGenerationWorkflowConfig,
  Services extends LessonGenerationWorkflowServices = LessonGenerationWorkflowServices,
>(
  executionDefaults: Config,
  configSchema: z.ZodType<Config> = LessonGenerationWorkflowConfigSchema as z.ZodType<Config>
) =>
  createLessonGenerationWorkflowDefinition<Config, Services>(
    executionDefaults,
    configSchema,
    PreviousLessonGenerationDurableSchemaSet
  );

export const createPreviousPreSceneLessonGenerationWorkflow = (
  executionDefaults: LessonGenerationWorkflowConfig,
  configSchema: z.ZodType<LessonGenerationWorkflowConfig> = LessonGenerationWorkflowConfigSchema
) =>
  createLessonGenerationWorkflowDefinition(
    executionDefaults,
    configSchema,
    PreviousPreSceneLessonGenerationDurableSchemaSet
  );

export const createPreviousResearchContractLessonGenerationWorkflow = <
  Config extends LessonGenerationWorkflowConfig = LessonGenerationWorkflowConfig,
  Services extends LessonGenerationWorkflowServices = LessonGenerationWorkflowServices,
>(
  executionDefaults: Config,
  configSchema: z.ZodType<Config> = LessonGenerationWorkflowConfigSchema as z.ZodType<Config>
) =>
  createLessonGenerationWorkflowDefinition<Config, Services>(
    executionDefaults,
    configSchema,
    PreviousResearchContractLessonGenerationDurableSchemaSet
  );

export const createPreviousQuizExplanationLessonGenerationWorkflow = <
  Config extends LessonGenerationWorkflowConfig = LessonGenerationWorkflowConfig,
  Services extends LessonGenerationWorkflowServices = LessonGenerationWorkflowServices,
>(
  executionDefaults: Config,
  configSchema: z.ZodType<Config> = LessonGenerationWorkflowConfigSchema as z.ZodType<Config>
) =>
  createLessonGenerationWorkflowDefinition<Config, Services>(
    executionDefaults,
    configSchema,
    PreviousQuizExplanationLessonGenerationDurableSchemaSet
  );

export const createPreviousRoutingLessonGenerationWorkflow = (
  executionDefaults: LessonGenerationWorkflowConfig,
  configSchema: z.ZodType<LessonGenerationWorkflowConfig> = LessonGenerationWorkflowConfigSchema
) =>
  createLessonGenerationWorkflowDefinition(
    executionDefaults,
    configSchema,
    PreviousRoutingLessonGenerationDurableSchemaSet
  );

export const createPreviousEvidenceLessonGenerationWorkflow = (
  executionDefaults: LessonGenerationWorkflowConfig,
  configSchema: z.ZodType<LessonGenerationWorkflowConfig> = LessonGenerationWorkflowConfigSchema
) =>
  createLessonGenerationWorkflowDefinition(
    executionDefaults,
    configSchema,
    PreviousEvidenceLessonGenerationDurableSchemaSet
  );
