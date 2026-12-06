import { buildLessonInstructionPackBlock } from '@shared/lesson/lessonInstructionPacks';
import { buildUserGenerationNotesBlock } from '@shared/lesson/lessonWritingContract';
import type { GlobalModelConfig } from '../../config/modelConfig.js';
import {
  findProjectLessonSection,
  findResearchLesson,
  readPreviousLessonTitles,
} from '../../projects/lessons/projectLesson.js';
import type { ProjectSnapshot, ProjectStore } from '../../projects/persistence/types.js';
import type { GenerateLessonLearningAidsInput } from '../../services/lesson-generation/lessonGenerationAids.js';
import {
  isLessonStructuredOutputError,
  type LessonGenerationCorrection,
  LessonGenerationCorrectionError,
} from '../../services/lesson-generation/lessonGenerationCorrection.js';
import type { LessonCoverageDecision } from '../../services/lesson-generation/lessonGenerationCoverage.js';
import {
  buildLessonGenerationInput,
  buildLessonPedagogicalContext,
} from '../../services/lesson-generation/lessonGenerationPreparation.js';
import {
  generateLessonResearchSummary,
  normalizeResearchedWebSources,
  type ResearchYouTube,
  selectLessonSources,
} from '../../services/lesson-generation/lessonGenerationResearch.js';
import {
  LessonSourceUnavailableError,
  mergeSources,
  type ResearchSource,
  readOriginalSourceNames,
  youtubeSources,
} from '../../services/lesson-generation/lessonGenerationSources.js';
import type {
  GenerateLessonContent,
  GenerateResearch,
  LessonContentDraft,
  LessonGenerationInput,
} from '../../services/lesson-generation/lessonGenerationTypes.js';
import type {
  LessonYouTubeSearchInput,
  LessonYouTubeSearchPlan,
} from '../../services/lesson-generation/lessonYouTubePlanning.js';
import {
  type LessonEvidencePacket,
  restoreLessonEvidence,
  serializeLessonEvidence,
} from '../../services/lesson-review/lessonEvidence.js';
import {
  type ResearchSourceRouting,
  type ResearchSourceType,
  planResearchSources as selectResearchSources,
} from '../../services/sources/researchSourceRouting.js';
import { isRecord } from '../../utils/validation.js';
import { toWorkflowErrorDiagnostic } from '../diagnostics/workflowErrorDiagnostics.js';
import {
  degradeOnFinalAttempt,
  failPermanently,
  readRetryAfterMs,
  retryCorrective,
  type WorkflowDegradation,
} from '../runtime/retryPolicy.js';
import { canonicalJson } from '../shared/schemaFingerprint.js';
import {
  buildLessonGenerationSourceFingerprint,
  buildLessonGenerationTargetFingerprint,
} from './lessonGenerationAuthority.js';
import {
  type LessonGenerationStageContext,
  type LessonGenerationWorkflowServices,
  resolveLessonNodeModel,
} from './lessonGenerationWorkflow.js';
import type {
  LessonContextState,
  LessonGenerationPreparationOutcome,
  LessonResearchState,
  LessonSourcesState,
} from './lessonGenerationWorkflowContract.js';
import {
  LessonContentDraftSchema,
  LessonDocumentAssetsSchema,
  LessonGenerationWarningSchema,
  LessonLearningAidSchema,
  LessonPdfImageReferenceSchema,
  LessonQuizSchema,
  LessonResearchDossierSchema,
  LessonResultBlockSchema,
  LessonVisualPlanningDecisionSchema,
  normalizeStoredLessonDocumentAssets,
  ProjectLessonVisualSchema,
  projectLessonResultImages,
} from './lessonGenerationWorkflowSchemas.js';
import { readLessonReviewRetry, serializeLessonReviewRetry } from './lessonReviewCheckpoint.js';

interface LessonStageLogger {
  warn(message: string, context: Record<string, unknown>): void;
}

export interface LessonGenerationStageDependencies {
  readonly availableResearchChannels: readonly ResearchSourceType[];
  readonly generateAids: (input: GenerateLessonLearningAidsInput) => Promise<readonly unknown[]>;
  readonly generateContent: GenerateLessonContent;
  readonly generateResearch: GenerateResearch;
  readonly selectEvidence: (input: LessonGenerationInput) => Promise<LessonEvidencePacket>;
  readonly loadProject: ProjectStore['loadProject'];
  readonly loadProjectWithRevision: ProjectStore['loadProjectWithRevision'];
  readonly logger?: LessonStageLogger;
  readonly planResearchSources?: typeof selectResearchSources;
  readonly planYouTube: (input: LessonYouTubeSearchInput) => Promise<LessonYouTubeSearchPlan>;
  readonly researchYouTube: ResearchYouTube;
  readonly resolveSourceMaterials: (input: {
    config?: GlobalModelConfig;
    project: ProjectSnapshot;
    projectId: string;
    section: Record<string, unknown>;
    sectionId: string;
    signal: AbortSignal;
    store: ProjectStore;
    userId: string;
  }) => Promise<{
    existingDossier: Record<string, unknown> | null;
    existingSources: ResearchSource[];
    sourceContext: string;
  }>;
  readonly reviewContent: (input: {
    draft: LessonContentDraft;
    generationInput: LessonGenerationInput;
    checkpointReview?: (
      operation: () => Promise<LessonContentDraft>
    ) => Promise<LessonContentDraft>;
  }) => Promise<LessonContentDraft>;
  readonly selectCoverage: (input: {
    config: GlobalModelConfig;
    description: string;
    learningContext?: string;
    retryFeedback?: string;
    signal: AbortSignal;
    sourceContext: string;
    title: string;
  }) => Promise<LessonCoverageDecision>;
  readonly store?: ProjectStore;
}

const defaultLogger: LessonStageLogger = {
  warn: (message, context) => console.warn(`[Workflow] ${message}`, context),
};

const parseJsonRecord = (value: string | null): Record<string, unknown> | null => {
  if (value === null) return null;
  const parsed: unknown = JSON.parse(value);
  if (!isRecord(parsed)) throw new Error('Durable lesson dossier is invalid.');
  return parsed;
};

type LessonGenerationInputState = Pick<
  LessonContextState,
  'existingSources' | 'lessonInputData' | 'request'
> & { readonly researchRouting?: ResearchSourceRouting };

const buildGenerationInput = (
  state: LessonGenerationInputState,
  config: GlobalModelConfig,
  signal: AbortSignal,
  sources: ResearchSource[] = state.existingSources,
  retryFeedback?: string
): LessonGenerationInput => {
  const correction = retryFeedback?.trim();
  return {
    ...state.lessonInputData,
    ...(state.researchRouting ? { researchRouting: state.researchRouting } : {}),
    config,
    refreshResearch: state.request.forceRegenerate,
    researchContext: '',
    ...(correction ? { retryFeedback: correction } : {}),
    signal,
    sources,
  };
};

const runCorrectableLessonOperation = async <Output>(
  operation: () => Promise<Output>,
  invalidOutput: LessonGenerationCorrection,
  formatFeedback: (correction: LessonGenerationCorrection) => string = correction =>
    correction.feedback
): Promise<Output> => {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof LessonGenerationCorrectionError) {
      throw retryCorrective({
        code: error.code,
        details: { diagnostic: toWorkflowErrorDiagnostic(error) },
        feedback: formatFeedback(error),
        message: error.message,
      });
    }
    if (isLessonStructuredOutputError(error)) {
      throw retryCorrective({
        ...invalidOutput,
        details: { diagnostic: toWorkflowErrorDiagnostic(error) },
        feedback: formatFeedback(invalidOutput),
      });
    }
    throw error;
  }
};

const modelConfig = (context: { config: { readonly models: unknown } }): GlobalModelConfig =>
  context.config.models as GlobalModelConfig;

const readDocumentSourceHash = (project: ProjectSnapshot): string | null => {
  if (!isRecord(project.source) || !isRecord(project.source.ref)) return null;
  return typeof project.source.ref.hash === 'string' &&
    /^[a-f0-9]{64}$/u.test(project.source.ref.hash)
    ? project.source.ref.hash
    : null;
};

const readResearchKeyConcepts = (project: ProjectSnapshot, sectionId: string): string[] => {
  const lesson = findResearchLesson(project, sectionId);
  return Array.isArray(lesson?.keyConcepts)
    ? lesson.keyConcepts.filter((value): value is string => typeof value === 'string')
    : [];
};

export const readCompletedResult = (
  project: ProjectSnapshot,
  sectionId: string,
  projectRevision: number
): Extract<LessonGenerationPreparationOutcome, { kind: 'already-completed' }> | null => {
  const section = findProjectLessonSection(project, sectionId);
  if (!section || typeof section.content !== 'string' || !section.content.trim()) return null;
  const contentBlocks = Array.isArray(section.contentBlocks)
    ? section.contentBlocks.flatMap(block => {
        const parsed = LessonResultBlockSchema.safeParse(block);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  const generatedVisuals = Array.isArray(section.generatedVisuals)
    ? section.generatedVisuals.flatMap(visual => {
        const parsed = ProjectLessonVisualSchema.safeParse(visual);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  const learningAids = Array.isArray(section.learningAids)
    ? section.learningAids.flatMap(aid => {
        const parsed = LessonLearningAidSchema.safeParse(aid);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  const generationWarnings = Array.isArray(section.generationWarnings)
    ? section.generationWarnings.flatMap(warning => {
        const parsed = LessonGenerationWarningSchema.safeParse(warning);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  const visualPlanning = LessonVisualPlanningDecisionSchema.safeParse(
    section.visualPlanningDecision
  );
  const documentAssets = LessonDocumentAssetsSchema.safeParse(
    normalizeStoredLessonDocumentAssets(project.documentAssets)
  ).data;
  const imageRefs = Array.isArray(section.imageRefs)
    ? section.imageRefs.flatMap(reference => {
        const parsed = LessonPdfImageReferenceSchema.safeParse(reference);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  const researchDossier = LessonResearchDossierSchema.safeParse(
    project.researchDossiersBySectionId?.[sectionId]
  );
  return {
    kind: 'already-completed',
    result: {
      alreadyCompleted: true,
      ...projectLessonResultImages(
        { content: section.content, contentBlocks, imageRefs },
        documentAssets,
        typeof section.title === 'string' && section.title.trim() ? section.title : sectionId
      ),
      ...(documentAssets ? { documentAssets } : {}),
      generatedVisuals,
      learningAids,
      projectId: project.id,
      projectRevision,
      quiz: Array.isArray(section.quiz)
        ? section.quiz.flatMap(question => {
            const parsed = LessonQuizSchema.safeParse(question);
            return parsed.success ? [parsed.data] : [];
          })
        : [],
      ...(researchDossier.success ? { researchDossier: researchDossier.data } : {}),
      sectionId,
      ...(visualPlanning.success ? { visualPlanningDecision: visualPlanning.data } : {}),
      warnings: generationWarnings,
    },
  };
};

const shouldReadCompletedLesson = ({
  forceRegenerate,
  lastGenerationRunId,
  runId,
}: {
  forceRegenerate: boolean;
  lastGenerationRunId: unknown;
  runId: string;
}) => !forceRegenerate || lastGenerationRunId === runId;

const prepareLesson =
  (
    dependencies: LessonGenerationStageDependencies
  ): LessonGenerationWorkflowServices['prepareLesson'] =>
  async context => {
    const { forceRegenerate, projectId, sectionId, userId } = context.input;
    const record = await dependencies.loadProjectWithRevision(userId, projectId);
    if (!record) throw new Error('Lesson generation project is missing.');
    const section = findProjectLessonSection(record.snapshot, sectionId);
    if (!section) throw new Error('Lesson generation target is missing.');
    const completed = shouldReadCompletedLesson({
      forceRegenerate,
      lastGenerationRunId: section.lastGenerationRunId,
      runId: context.execution.runId,
    })
      ? readCompletedResult(record.snapshot, sectionId, record.revision)
      : null;
    if (completed) return completed;
    if (!dependencies.store) {
      throw new Error('Lesson source store is unavailable.');
    }
    let sourceMaterials: Awaited<
      ReturnType<LessonGenerationStageDependencies['resolveSourceMaterials']>
    >;
    try {
      sourceMaterials = await dependencies.resolveSourceMaterials({
        config: modelConfig(context),
        project: record.snapshot,
        projectId,
        section,
        sectionId,
        signal: context.signal,
        store: dependencies.store,
        userId,
      });
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof LessonSourceUnavailableError) {
        throw failPermanently({
          code: 'lesson_source_unavailable',
          message: 'The lesson source is unavailable.',
        });
      }
      throw error;
    }
    const originalSources = readOriginalSourceNames(record.snapshot, section);
    const { generationInput } = buildLessonGenerationInput({
      config: modelConfig(context),
      project: record.snapshot,
      refreshResearch: forceRegenerate,
      researchSources: mergeSources(originalSources, sourceMaterials.existingSources),
      section,
      sectionId,
      signal: context.signal,
      sourceContext: sourceMaterials.sourceContext,
    });
    const researchLesson = findResearchLesson(record.snapshot, sectionId);
    return {
      kind: 'generate',
      state: {
        documentSourceHash: readDocumentSourceHash(record.snapshot),
        existingDossierJson:
          !forceRegenerate && sourceMaterials.existingDossier
            ? canonicalJson(sourceMaterials.existingDossier)
            : null,
        existingSources: forceRegenerate ? [] : sourceMaterials.existingSources,
        lessonInputData: {
          coverageGaps: generationInput.coverageGaps,
          description: generationInput.description,
          generationNotes: generationInput.generationNotes,
          imageCandidates: [],
          instructionPacks: generationInput.instructionPacks,
          language: generationInput.language,
          pedagogicalContext: buildLessonPedagogicalContext(record.snapshot, section),
          previousLessonTitles: readPreviousLessonTitles(record.snapshot),
          sectionTitle: generationInput.sectionTitle,
          sourceContext: generationInput.sourceContext,
        },
        originalSources,
        request: context.input,
        requiresCoverageAssessment: forceRegenerate || sourceMaterials.existingDossier === null,
        sourceFingerprint: buildLessonGenerationSourceFingerprint(record.snapshot, sectionId),
        stage: 'context',
        targetFingerprint: buildLessonGenerationTargetFingerprint(record.snapshot, sectionId),
        youtubePlanning: {
          ...(typeof section.contextPrompt === 'string' ? { context: section.contextPrompt } : {}),
          courseTitle: record.snapshot.learningPlan?.title || '',
          keyConcepts: readResearchKeyConcepts(record.snapshot, sectionId),
          ...(isRecord(researchLesson) && typeof researchLesson.miniLab === 'string'
            ? { practicalTask: researchLesson.miniLab }
            : {}),
        },
        warnings: [],
      },
    };
  };

const assessSourceCoverage =
  (
    dependencies: LessonGenerationStageDependencies
  ): LessonGenerationWorkflowServices['assessSourceCoverage'] =>
  async context => {
    if (!context.input.requiresCoverageAssessment) {
      return { ...context.input, stage: 'coverage' };
    }
    const decision = await runCorrectableLessonOperation(
      () =>
        dependencies.selectCoverage({
          config: modelConfig(context),
          description: context.input.lessonInputData.description,
          learningContext: JSON.stringify({
            generationNotes: buildUserGenerationNotesBlock(
              context.input.lessonInputData.generationNotes
            ),
            instructionPacks: buildLessonInstructionPackBlock(
              context.input.lessonInputData.instructionPacks,
              'writing'
            ),
            pedagogicalContext: context.input.lessonInputData.pedagogicalContext,
          }),
          ...(context.retryFeedback ? { retryFeedback: context.retryFeedback } : {}),
          signal: context.signal,
          sourceContext: context.input.lessonInputData.sourceContext,
          title: context.input.lessonInputData.sectionTitle,
        }),
      {
        code: 'lesson_coverage_output_invalid',
        feedback:
          'Return a valid coverage decision matching the required schema. Keep sufficient as a boolean and missingTopics as an array of concise topic strings with no extra fields.',
        message: 'The lesson coverage model returned invalid structured output.',
      }
    );
    return {
      ...context.input,
      lessonInputData: {
        ...context.input.lessonInputData,
        ...(decision.needsResearch ? { coverageGaps: decision.missingTopics } : {}),
      },
      stage: 'coverage',
    };
  };

const optionalYouTubeFailureWarnings = (
  context: {
    readonly attemptNumber: number;
    readonly config: { readonly maxAttempts: number };
    readonly input: Pick<
      LessonSourcesState,
      'request' | 'warnings' | 'researchRouting' | 'degradationDiagnostics'
    >;
    readonly signal: AbortSignal;
  },
  error: unknown,
  logger: LessonStageLogger,
  stage: string
) => {
  const providerError = error instanceof CourseModelProviderError ? error.cause : error;
  const terminal = isTerminalYouTubeProviderFailure(providerError);
  const eligible =
    !context.input.researchRouting ||
    (context.input.researchRouting.suppliedSourcesSufficient &&
      (terminal || isResearchProviderUnavailable(providerError)));
  const failure = terminal
    ? failPermanently({
        code: providerError.code,
        message: 'YouTube research is unavailable.',
        details: {
          diagnostic: toWorkflowErrorDiagnostic(providerError),
          providerUnavailable: true,
        },
      })
    : error;

  return degradeOnFinalAttempt({
    ...context,
    // Historical definitions treated YouTube as optional immediately.
    maxAttempts:
      context.input.researchRouting && !terminal
        ? context.config.maxAttempts
        : context.attemptNumber,
    error: failure,
    stage,
    eligible,
    fallback: failure => {
      const retryAfterMs = readRetryAfterMs(error);
      logger.warn('Optional lesson YouTube research failed.', {
        diagnostic: failure.diagnostic,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        projectId: context.input.request.projectId,
        sectionId: context.input.request.sectionId,
      });
      return {
        warnings: [
          ...context.input.warnings,
          { code: 'lesson_youtube_research_unavailable' as const, stage: 'youtube' as const },
        ],
        degradationDiagnostics: [...(context.input.degradationDiagnostics ?? []), failure],
      };
    },
  });
};

const planYouTubeResearch =
  (
    dependencies: LessonGenerationStageDependencies,
    logger: LessonStageLogger
  ): LessonGenerationWorkflowServices['planYouTubeResearch'] =>
  async context => {
    try {
      return {
        ...context.input,
        stage: 'youtube-plan',
        youtubeSearchPlan: await dependencies.planYouTube({
          config: modelConfig(context),
          context: context.input.youtubePlanning.context,
          courseTitle: context.input.youtubePlanning.courseTitle,
          ...(context.input.lessonInputData.coverageGaps?.length
            ? { coverageGaps: context.input.lessonInputData.coverageGaps }
            : {}),
          ...(context.input.youtubePlanning.keyConcepts.length > 0
            ? { keyConcepts: context.input.youtubePlanning.keyConcepts }
            : {}),
          language: context.input.lessonInputData.language,
          lessonDescription: context.input.lessonInputData.description,
          lessonTitle: context.input.lessonInputData.sectionTitle,
          practicalTask: context.input.youtubePlanning.practicalTask,
          signal: context.signal,
        }),
      };
    } catch (error) {
      return {
        ...context.input,
        stage: 'youtube-plan',
        ...optionalYouTubeFailureWarnings(context, error, logger, 'plan-youtube-research'),
        youtubeSearchPlan: null,
      };
    }
  };

const researchSpecificYouTube =
  (
    dependencies: LessonGenerationStageDependencies,
    logger: LessonStageLogger
  ): LessonGenerationWorkflowServices['researchSpecificYouTube'] =>
  async context => {
    if (context.input.youtubeSearchPlan === null) {
      return { ...context.input, stage: 'youtube-search', youtubeSearchOutcome: null };
    }
    try {
      return {
        ...context.input,
        stage: 'youtube-search',
        youtubeSearchOutcome: await dependencies.researchYouTube(
          context.input.youtubeSearchPlan.specificQuery,
          context.input.lessonInputData.language,
          context.signal
        ),
      };
    } catch (error) {
      return {
        ...context.input,
        stage: 'youtube-search',
        ...optionalYouTubeFailureWarnings(context, error, logger, 'research-specific-youtube'),
        youtubeSearchOutcome: null,
      };
    }
  };

const researchFallbackYouTube =
  (
    dependencies: LessonGenerationStageDependencies,
    logger: LessonStageLogger
  ): LessonGenerationWorkflowServices['researchFallbackYouTube'] =>
  async context => {
    if (context.input.youtubeSearchPlan === null) {
      throw new Error('The YouTube fallback route requires a search plan.');
    }
    try {
      return {
        ...context.input,
        youtubeSearchOutcome: await dependencies.researchYouTube(
          context.input.youtubeSearchPlan.fallbackQuery,
          context.input.lessonInputData.language,
          context.signal
        ),
      };
    } catch (error) {
      return {
        ...context.input,
        ...optionalYouTubeFailureWarnings(context, error, logger, 'research-fallback-youtube'),
        youtubeSearchOutcome: null,
      };
    }
  };

const finalizeYouTubeResearch =
  (logger: LessonStageLogger): LessonGenerationWorkflowServices['finalizeYouTubeResearch'] =>
  async context => {
    const {
      youtubeSearchOutcome,
      youtubeSearchPlan: _youtubeSearchPlan,
      ...sources
    } = context.input;
    try {
      return {
        ...sources,
        discoveredYoutubeSources:
          youtubeSearchOutcome === null ? [] : youtubeSources(youtubeSearchOutcome),
        research: {
          context: youtubeSearchOutcome?.context ?? '',
          youtube: youtubeSearchOutcome,
        },
        stage: 'youtube',
      };
    } catch (error) {
      return {
        ...sources,
        discoveredYoutubeSources: [],
        research: { context: '', youtube: null },
        stage: 'youtube',
        ...optionalYouTubeFailureWarnings(context, error, logger, 'finalize-youtube-research'),
      };
    }
  };

const researchLesson =
  (
    dependencies: LessonGenerationStageDependencies
  ): LessonGenerationWorkflowServices['researchLesson'] =>
  async context => {
    const existingDossier = parseJsonRecord(context.input.existingDossierJson);
    const generationInput = buildGenerationInput(
      context.input,
      modelConfig(context),
      context.signal,
      mergeSources(
        context.input.originalSources,
        context.input.existingSources,
        context.input.discoveredYoutubeSources
      ),
      context.retryFeedback
    );
    let optionalFailure: WorkflowDegradation | undefined;
    const onOptionalFailure = (error: unknown) =>
      degradeOnFinalAttempt({
        ...context,
        maxAttempts: context.config.maxAttempts,
        error,
        eligible: true,
        stage: 'research-lesson',
        fallback: (failure: WorkflowDegradation) => {
          optionalFailure = failure;
          return null;
        },
      });
    const summary = await runCorrectableLessonOperation(
      () =>
        generateLessonResearchSummary({
          allowOptionalFailure: true,
          onOptionalFailure,
          existingDossier,
          generationInput,
          research: dependencies.generateResearch,
          youtubeOutcome: context.input.research.youtube,
        }),
      {
        code: 'lesson_research_output_invalid',
        feedback:
          'Return a valid research dossier matching the requested schema exactly, including every required array and field and one decision for each supplied YouTube candidate.',
        message: 'The lesson research model returned invalid structured output.',
      }
    );
    const selectedSources = selectLessonSources({
      discoveredYoutubeSources:
        context.input.researchRouting && summary === null
          ? []
          : context.input.discoveredYoutubeSources,
      existingSources: context.input.existingSources,
      originalSources: context.input.originalSources,
      researchSummary: summary,
    });
    const lessonSources = context.selectEvidence
      ? mergeSources(selectedSources, normalizeResearchedWebSources(summary))
      : selectedSources;
    const researchContext = canonicalJson(existingDossier ?? summary ?? {});
    const researchState = {
      ...context.input,
      ...(optionalFailure
        ? {
            degradationDiagnostics: [
              ...(context.input.degradationDiagnostics ?? []),
              optionalFailure,
            ],
          }
        : {}),
      lessonSources,
      research: { context: researchContext, summary, youtube: context.input.research.youtube },
      stage: 'research' as const,
    };
    return researchState;
  };

const selectLessonEvidence =
  (
    dependencies: LessonGenerationStageDependencies
  ): LessonGenerationWorkflowServices['selectLessonEvidence'] =>
  async context => {
    const evidenceInput = buildEvidenceGenerationInput(context);
    const evidence = await runCorrectableLessonOperation(
      () => dependencies.selectEvidence(evidenceInput),
      {
        code: 'lesson_evidence_selection_invalid',
        feedback:
          'Return valid evidence selections with existing material IDs and complete inclusive unit ranges. Preserve qualifications and required factual support.',
        message: 'The lesson evidence selector returned invalid structured output.',
      }
    );
    return {
      ...context.input,
      evidencePacketJson: serializeLessonEvidence(evidenceInput, evidence),
    };
  };

// Keep the persisted draft shape stable for existing workflow definition hashes.
// PDF placement comes only from model-authored placeholders, not this legacy field.
const toDurableLessonDraft = (draft: LessonContentDraft) => ({
  ...draft,
  imageRefs: draft.imageRefs.map(reference => ({ ...reference, anchorHeading: '' })),
});

const buildEvidenceGenerationInput = (
  context: LessonGenerationStageContext<Omit<LessonResearchState, 'stage'>>,
  node?: 'draftLesson' | 'reviewLesson'
): LessonGenerationInput => {
  const input = {
    ...buildGenerationInput(
      context.input,
      node ? resolveLessonNodeModel(context.config, node) : modelConfig(context),
      context.signal,
      context.input.lessonSources,
      context.retryFeedback
    ),
    researchContext: context.input.research.context,
    ...(node === 'reviewLesson' && context.config.lessonModels
      ? { reviewReasoningEffort: context.config.lessonModels.reviewLesson.reasoningEffort }
      : {}),
  };
  return context.input.evidencePacketJson
    ? { ...input, evidencePacket: restoreLessonEvidence(input, context.input.evidencePacketJson) }
    : input;
};

const draftLesson =
  (
    dependencies: LessonGenerationStageDependencies
  ): LessonGenerationWorkflowServices['draftLesson'] =>
  async context => {
    const draft = await runCorrectableLessonOperation(
      async () =>
        LessonContentDraftSchema.parse(
          toDurableLessonDraft(
            await dependencies.generateContent(buildEvidenceGenerationInput(context, 'draftLesson'))
          )
        ),
      {
        code: 'lesson_draft_output_invalid',
        feedback:
          'Return only valid lesson JSON matching the required schema. Preserve all required contentBlocks, generatedVisuals, and imageRefs fields and do not add unsupported fields.',
        message: 'The lesson writer returned invalid structured output.',
      }
    );
    return { ...context.input, draft: toDurableLessonDraft(draft), stage: 'draft' };
  };

const reviewLesson =
  (
    dependencies: LessonGenerationStageDependencies
  ): LessonGenerationWorkflowServices['reviewLesson'] =>
  async context => {
    const retry = readLessonReviewRetry(context.retryFeedback);
    const providerEffect = context.providerEffect;
    const checkpointReview = providerEffect
      ? (operation: () => Promise<LessonContentDraft>) =>
          providerEffect.run({
            key: `pedagogical-review:${retry.pedagogicalRevision}`,
            operation: async () => toDurableLessonDraft(await operation()),
            outputSchema: LessonContentDraftSchema,
          })
      : undefined;
    const draft = await runCorrectableLessonOperation(
      async () => {
        const generationInput = buildEvidenceGenerationInput(
          {
            ...context,
            retryFeedback: retry.feedback,
          },
          'reviewLesson'
        );
        let draft = context.input.draft;
        if (providerEffect && retry.pedagogicalRevision > 0) {
          draft = await providerEffect.run({
            key: `pedagogical-review:${retry.pedagogicalRevision - 1}`,
            outputSchema: LessonContentDraftSchema,
            operation: async () => {
              throw new Error('The preceding pedagogical review checkpoint is missing.');
            },
          });
        }
        return dependencies.reviewContent({
          draft,
          generationInput,
          ...(checkpointReview ? { checkpointReview } : {}),
        });
      },
      {
        code: 'lesson_review_output_invalid',
        feedback:
          'Return only valid lesson verification JSON matching the required schema, including the complete evidence-bearing verificationReport.',
        message: 'The lesson verifier returned invalid structured output.',
      },
      correction =>
        providerEffect ? serializeLessonReviewRetry(retry, correction) : correction.feedback
    );
    return {
      ...(context.input.evidencePacketJson
        ? { evidencePacketJson: context.input.evidencePacketJson }
        : {}),
      documentAssetOwners: context.input.documentAssetOwners,
      documentSourceHash: context.input.documentSourceHash,
      draft: toDurableLessonDraft(draft),
      existingDossierJson: context.input.existingDossierJson,
      lessonInputData: {
        description: context.input.lessonInputData.description,
        imageCandidates: context.input.lessonInputData.imageCandidates,
        language: context.input.lessonInputData.language,
        sectionTitle: context.input.lessonInputData.sectionTitle,
      },
      lessonSources: context.input.lessonSources,
      pdfImages: context.input.pdfImages,
      request: context.input.request,
      research: {
        summary: context.input.research.summary,
        youtube: context.input.research.youtube,
      },
      sourceFingerprint: context.input.sourceFingerprint,
      stage: 'review',
      targetFingerprint: context.input.targetFingerprint,
      warnings: context.input.warnings,
    };
  };

const generateLearningAids =
  (
    dependencies: LessonGenerationStageDependencies,
    logger: LessonStageLogger
  ): LessonGenerationWorkflowServices['generateLearningAids'] =>
  async context => {
    try {
      const learningAids = (
        await dependencies.generateAids({
          config: resolveLessonNodeModel(context.config, 'learningAids'),
          contentMarkdown: context.input.draft.contentBlocks
            .flatMap(block => (block.type === 'markdown' ? [block.markdown] : []))
            .join('\n\n'),
          sectionDescription: context.input.lessonInputData.description,
          sectionTitle: context.input.lessonInputData.sectionTitle,
          signal: context.signal,
        })
      ).flatMap(aid => {
        const parsed = LessonLearningAidSchema.safeParse(aid);
        return parsed.success ? [parsed.data] : [];
      });
      return { ...context.input, learningAids, stage: 'aids' };
    } catch (error) {
      context.signal.throwIfAborted();
      logger.warn('Optional lesson learning-aid generation failed.', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
        projectId: context.input.request.projectId,
        sectionId: context.input.request.sectionId,
      });
      return {
        ...context.input,
        learningAids: [],
        stage: 'aids',
        warnings: [
          ...context.input.warnings,
          { code: 'lesson_learning_aids_unavailable' as const, stage: 'aids' as const },
        ],
      };
    }
  };

export const createLessonGenerationStageServices = (
  dependencies: LessonGenerationStageDependencies
): Pick<
  LessonGenerationWorkflowServices,
  | 'assessSourceCoverage'
  | 'draftLesson'
  | 'generateLearningAids'
  | 'finalizeYouTubeResearch'
  | 'planYouTubeResearch'
  | 'planResearchSources'
  | 'prepareLesson'
  | 'researchFallbackYouTube'
  | 'researchLesson'
  | 'selectLessonEvidence'
  | 'researchSpecificYouTube'
  | 'reviewLesson'
> => {
  const logger = dependencies.logger ?? defaultLogger;
  return {
    assessSourceCoverage: assessSourceCoverage(dependencies),
    draftLesson: draftLesson(dependencies),
    finalizeYouTubeResearch: finalizeYouTubeResearch(logger),
    generateLearningAids: generateLearningAids(dependencies, logger),
    planResearchSources: async context => {
      if (context.input.existingDossierJson !== null && !context.input.request.forceRegenerate)
        return context.input;
      const researchRouting = await (dependencies.planResearchSources ?? selectResearchSources)({
        config: modelConfig(context),
        level: 'lesson',
        topic: context.input.lessonInputData.sectionTitle,
        coverageGaps: context.input.lessonInputData.coverageGaps,
        retryFeedback: context.retryFeedback,
        learningContext: [
          context.input.lessonInputData.description,
          context.input.youtubePlanning.context,
          context.input.lessonInputData.pedagogicalContext,
        ]
          .filter(Boolean)
          .join('\n'),
        sourceContext: context.input.lessonInputData.sourceContext,
        availableChannels: dependencies.availableResearchChannels,
        signal: context.signal,
      });
      return { ...context.input, researchRouting };
    },
    planYouTubeResearch: planYouTubeResearch(dependencies, logger),
    prepareLesson: prepareLesson(dependencies),
    researchFallbackYouTube: researchFallbackYouTube(dependencies, logger),
    researchLesson: researchLesson(dependencies),
    selectLessonEvidence: selectLessonEvidence(dependencies),
    researchSpecificYouTube: researchSpecificYouTube(dependencies, logger),
    reviewLesson: reviewLesson(dependencies),
  };
};

import { isResearchProviderUnavailable } from '../../services/sources/researchProviderAvailability.js';
import { isTerminalYouTubeProviderFailure } from '../../services/sources/youtubeResearch.js';
import { CourseModelProviderError } from '../course/generation/courseGenerationModel.js';
