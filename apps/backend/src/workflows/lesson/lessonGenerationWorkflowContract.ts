import * as z from 'zod';
import { ResearchSourceRoutingSchema } from '../../services/sources/researchSourceRouting.js';
import {
  CourseDocumentIndexSchema,
  CourseLessonSchema,
} from '../course/generation/courseGenerationWorkflowContract.js';
import {
  WorkflowDegradationSchema,
  WorkflowObservedDegradationSchema,
} from '../runtime/retryPolicy.js';
import {
  CurrentLessonVisualContractSchemas,
  LegacyLessonVisualContractSchemas,
  LessonDocumentAssetsSchema,
  LessonGenerationInputDataSchema,
  LessonGenerationWarningSchema,
  LessonIdentifierSchema,
  LessonLearningAidSchema,
  LessonPdfImageMetadataSchema,
  LessonPdfImageReferenceSchema,
  LessonQuizSchema,
  LessonResearchDossierSchema,
  LessonResearchSummarySchema,
  type LessonVisualContractSchemas,
  LessonYouTubePlanningSchema,
  PreviousEvidenceLessonResearchDossierSchema,
  PreviousLessonPdfImageMetadataSchema,
  PreviousLessonQuizSchema,
  PreviousLessonResearchDossierSchema,
  PreviousLessonResearchSummarySchema,
  ResearchSourceSchema,
  YouTubeResearchOutcomeSchema,
} from './lessonGenerationWorkflowSchemas.js';
export const LessonGenerationRequestSchema = z.object({
  forceRegenerate: z.boolean(),
  projectId: LessonIdentifierSchema,
  sectionId: LessonIdentifierSchema,
  userId: LessonIdentifierSchema,
});

export const SublessonFocusSchema = z.object({
  annotationNote: z.string().optional(),
  contextAfter: z.string().optional(),
  contextBefore: z.string().optional(),
  instructions: z.string(),
  selectedText: z.string().min(1),
});

const ExistingLessonGenerationInputSchema = LessonGenerationRequestSchema.extend({
  kind: z.literal('existing'),
});

export const SublessonGenerationInputSchema = LessonGenerationRequestSchema.extend({
  focus: SublessonFocusSchema,
  forceRegenerate: z.literal(false),
  kind: z.literal('sublesson'),
  parentSectionId: LessonIdentifierSchema,
});

export const LessonGenerationWorkflowInputSchema = z.discriminatedUnion('kind', [
  ExistingLessonGenerationInputSchema,
  SublessonGenerationInputSchema,
]);

export const SublessonPlanStateSchema = z.object({
  parentSectionId: LessonIdentifierSchema,
  previousActiveSectionId: LessonIdentifierSchema.nullable(),
  projectRevision: z.number().int().nonnegative(),
  request: LessonGenerationRequestSchema,
  section: CourseLessonSchema,
  stage: z.literal('sublesson-plan'),
});

const PreviousSublessonReadyStateSchema = SublessonPlanStateSchema.extend({
  createdDocumentIndex: CourseDocumentIndexSchema.nullable(),
  stage: z.literal('sublesson-ready'),
});

const PreModelCallSublessonReadyStateSchema = PreviousSublessonReadyStateSchema.extend({
  mappingFailure: WorkflowDegradationSchema.optional(),
});

export const SublessonReadyStateSchema = PreviousSublessonReadyStateSchema.extend({
  mappingFailure: WorkflowObservedDegradationSchema.optional(),
});

export const LessonContextStateSchema = z.object({
  documentSourceHash: z.string().length(64).nullable(),
  existingDossierJson: z.string().nullable(),
  existingSources: z.array(ResearchSourceSchema),
  lessonInputData: LessonGenerationInputDataSchema,
  originalSources: z.array(ResearchSourceSchema),
  request: LessonGenerationRequestSchema,
  requiresCoverageAssessment: z.boolean(),
  sourceFingerprint: z.string().length(64),
  stage: z.literal('context'),
  targetFingerprint: z.string().length(64),
  youtubePlanning: LessonYouTubePlanningSchema,
  warnings: z.array(LessonGenerationWarningSchema),
});

export const LessonCoverageStateSchema = LessonContextStateSchema.extend({
  stage: z.literal('coverage'),
});

const LessonAssetOwnerSchema = z.object({
  assetIds: z.array(z.string().length(64)),
  nodeInstanceId: LessonIdentifierSchema,
});

const StepFailureBaseShape = {
  code: LessonIdentifierSchema,
  message: LessonIdentifierSchema,
};
const createLessonVisualFanOutResultSchema = (visualContract: LessonVisualContractSchemas) =>
  z.discriminatedUnion('status', [
    z.object({
      assetOwners: z.array(LessonAssetOwnerSchema),
      slotId: LessonIdentifierSchema,
      status: z.literal('completed'),
      visual: visualContract.ProjectLessonVisualSchema,
    }),
    z.object({
      failure: z.discriminatedUnion('kind', [
        z.object({
          ...StepFailureBaseShape,
          feedback: LessonIdentifierSchema,
          kind: z.literal('corrective'),
        }),
        z.object({
          ...StepFailureBaseShape,
          kind: z.literal('operational'),
          retryAfterMs: z.number().int().nonnegative().optional(),
        }),
        z.object({ ...StepFailureBaseShape, kind: z.literal('permanent') }),
      ]),
      slotId: LessonIdentifierSchema,
      status: z.literal('failed'),
    }),
  ]);

const createLessonGenerationDurableSchemaSet = ({
  failureDiagnostics = false,
  modelCallDiagnostics = false,
  evidence = false,
  routing = false,
  pdfImageMetadataSchema,
  documentAssetsSchema,
  lessonResearchSummarySchema,
  lessonResearchDossierSchema,
  lessonContentDraftSchema,
  lessonQuizSchema,
  lessonResultBlockSchema,
  visualContract,
}: {
  failureDiagnostics?: boolean;
  modelCallDiagnostics?: boolean;
  evidence?: boolean;
  routing?: boolean;
  visualContract: LessonVisualContractSchemas;
  pdfImageMetadataSchema: typeof LessonPdfImageMetadataSchema;
  documentAssetsSchema: typeof LessonDocumentAssetsSchema;
  lessonResearchSummarySchema: typeof LessonResearchSummarySchema;
  lessonResearchDossierSchema: z.ZodType<z.infer<typeof LessonResearchDossierSchema>>;
  lessonContentDraftSchema: z.ZodType<
    z.infer<typeof CurrentLessonVisualContractSchemas.LessonContentDraftSchema>
  >;
  lessonQuizSchema: z.ZodType<z.infer<typeof LessonQuizSchema>>;
  lessonResultBlockSchema: z.ZodType<
    z.infer<typeof CurrentLessonVisualContractSchemas.LessonResultBlockSchema>
  >;
}) => {
  const routingShape = { researchRouting: ResearchSourceRoutingSchema.optional() };
  const sourceSchema = routing
    ? LessonCoverageStateSchema.extend(routingShape)
    : (LessonCoverageStateSchema as ReturnType<
        typeof LessonCoverageStateSchema.extend<typeof routingShape>
      >);
  const diagnosticShape = {
    degradationDiagnostics: z
      .array(modelCallDiagnostics ? WorkflowObservedDegradationSchema : WorkflowDegradationSchema)
      .optional(),
  };
  const diagnosticSourceSchema = failureDiagnostics
    ? sourceSchema.extend(diagnosticShape)
    : (sourceSchema as ReturnType<typeof sourceSchema.extend<typeof diagnosticShape>>);
  const LessonSourcesStateSchema = diagnosticSourceSchema.extend({
    documentAssetOwners: z.array(LessonAssetOwnerSchema),
    pdfImages: z.array(pdfImageMetadataSchema),
    stage: z.literal('sources'),
  });
  const LessonYouTubePlanStateSchema = LessonSourcesStateSchema.extend({
    stage: z.literal('youtube-plan'),
    youtubeSearchPlan: z
      .object({
        fallbackQuery: z.string(),
        focusConcept: z.string(),
        specificQuery: z.string(),
      })
      .nullable(),
  });
  const LessonYouTubeSearchStateSchema = LessonYouTubePlanStateSchema.extend({
    stage: z.literal('youtube-search'),
    youtubeSearchOutcome: YouTubeResearchOutcomeSchema.nullable(),
  });
  const LessonYouTubeStateSchema = LessonSourcesStateSchema.extend({
    discoveredYoutubeSources: z.array(ResearchSourceSchema),
    research: z.object({
      context: z.string(),
      youtube: YouTubeResearchOutcomeSchema.nullable(),
    }),
    stage: z.literal('youtube'),
  });
  const evidenceShape = { evidencePacketJson: z.string().optional() };
  const evidenceSourceSchema = evidence
    ? LessonYouTubeStateSchema.extend(evidenceShape)
    : (LessonYouTubeStateSchema as ReturnType<
        typeof LessonYouTubeStateSchema.extend<typeof evidenceShape>
      >);
  const LessonResearchStateSchema = evidenceSourceSchema.extend({
    lessonSources: z.array(ResearchSourceSchema),
    research: z.object({
      context: z.string(),
      summary: lessonResearchSummarySchema.nullable(),
      youtube: YouTubeResearchOutcomeSchema.nullable(),
    }),
    stage: z.literal('research'),
  });
  const LessonDraftStateSchema = LessonResearchStateSchema.extend({
    draft: lessonContentDraftSchema,
    stage: z.literal('draft'),
  });
  const reviewedLessonInput = LessonGenerationInputDataSchema.pick({
    description: true,
    imageCandidates: true,
    sectionTitle: true,
  });
  const studioLanguageShape = {
    language: LessonGenerationInputDataSchema.shape.language.optional(),
  };
  const reviewedSchema = z.object({
    documentAssetOwners: z.array(LessonAssetOwnerSchema),
    documentSourceHash: z.string().length(64).nullable(),
    draft: lessonContentDraftSchema,
    existingDossierJson: z.string().nullable(),
    lessonInputData: visualContract.supportsStudioGeneration
      ? reviewedLessonInput.extend(studioLanguageShape)
      : (reviewedLessonInput as ReturnType<
          typeof reviewedLessonInput.extend<typeof studioLanguageShape>
        >),
    lessonSources: z.array(ResearchSourceSchema),
    pdfImages: z.array(pdfImageMetadataSchema),
    request: LessonGenerationRequestSchema,
    research: z.object({
      summary: lessonResearchSummarySchema.nullable(),
      youtube: YouTubeResearchOutcomeSchema.nullable(),
    }),
    sourceFingerprint: z.string().length(64),
    stage: z.literal('review'),
    targetFingerprint: z.string().length(64),
    warnings: z.array(LessonGenerationWarningSchema),
  });
  const LessonReviewedStateSchema = evidence
    ? reviewedSchema.extend(evidenceShape)
    : (reviewedSchema as ReturnType<typeof reviewedSchema.extend<typeof evidenceShape>>);
  const LessonAidsStateSchema = LessonReviewedStateSchema.extend({
    learningAids: z.array(LessonLearningAidSchema),
    stage: z.literal('aids'),
  });
  const LessonVisualFanOutStateSchema = z.object({
    lesson: LessonAidsStateSchema,
    stage: z.literal('visual-results'),
    visualResults: z.array(createLessonVisualFanOutResultSchema(visualContract)),
  });
  const LessonVisualsStateSchema = LessonAidsStateSchema.extend({
    content: LessonIdentifierSchema,
    contentBlocks: z.array(lessonResultBlockSchema),
    documentAssets: documentAssetsSchema.nullable(),
    generatedVisuals: z.array(visualContract.ProjectLessonVisualSchema),
    imageRefs: z.array(LessonPdfImageReferenceSchema),
    quiz: z.array(lessonQuizSchema),
    stage: z.literal('visuals'),
    visualAssetOwners: z.array(LessonAssetOwnerSchema),
    visualPlanningDecision: visualContract.LessonVisualPlanningDecisionSchema,
  });
  const LessonGenerationWorkflowResultSchema = z.object({
    alreadyCompleted: z.boolean().optional(),
    content: LessonIdentifierSchema,
    contentBlocks: z.array(lessonResultBlockSchema),
    documentAssets: documentAssetsSchema.nullable().optional(),
    generatedVisuals: z.array(visualContract.ProjectLessonVisualSchema),
    imageRefs: z.array(LessonPdfImageReferenceSchema),
    learningAids: z.array(LessonLearningAidSchema),
    projectId: LessonIdentifierSchema,
    projectRevision: z.number().int().nonnegative().optional(),
    quiz: z.array(lessonQuizSchema),
    researchDossier: lessonResearchDossierSchema.optional(),
    sectionId: LessonIdentifierSchema,
    visualPlanningDecision: visualContract.LessonVisualPlanningDecisionSchema.optional(),
    warnings: z.array(LessonGenerationWarningSchema),
  });
  const LessonGenerationPreparationOutcomeSchema = z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('already-completed'),
      result: LessonGenerationWorkflowResultSchema,
    }),
    z.object({
      kind: z.literal('generate'),
      state: LessonContextStateSchema,
    }),
  ]);
  const PersistedLessonGenerationResultSchema = LessonGenerationWorkflowResultSchema.extend({
    researchDossier: lessonResearchDossierSchema,
  });
  const LessonPersistenceStateSchema = z.object({
    committedTargetFingerprint: z.string().length(64),
    persistedAt: z.string().min(1),
    previous: z.object({
      documentAssetsJson: z.string().nullable(),
      researchDossierJson: z.string().nullable(),
      sectionJson: z.string(),
    }),
    result: PersistedLessonGenerationResultSchema,
    stage: z.literal('persistence'),
    userId: LessonIdentifierSchema,
  });

  const diagnosticSublessonReadySchema = modelCallDiagnostics
    ? SublessonReadyStateSchema
    : PreModelCallSublessonReadyStateSchema;
  return {
    SublessonReadyStateSchema: failureDiagnostics
      ? diagnosticSublessonReadySchema
      : (PreviousSublessonReadyStateSchema as typeof SublessonReadyStateSchema),
    evidence,
    LessonAidsStateSchema,
    LessonDraftStateSchema,
    LessonGenerationPreparationOutcomeSchema,
    LessonGenerationWorkflowResultSchema,
    LessonPersistenceStateSchema,
    LessonResearchStateSchema,
    LessonReviewedStateSchema,
    LessonSourcesStateSchema,
    LessonVisualFanOutStateSchema,
    LessonVisualsStateSchema,
    LessonYouTubePlanStateSchema,
    LessonYouTubeSearchStateSchema,
    LessonYouTubeStateSchema,
    routing,
    visualContract,
  };
};

// Pre-scene definitions keep the legacy visual contract.
const legacyVisualLessonSchemas = {
  documentAssetsSchema: LessonDocumentAssetsSchema,
  lessonContentDraftSchema: LegacyLessonVisualContractSchemas.LessonContentDraftSchema,
  lessonQuizSchema: LessonQuizSchema,
  lessonResearchDossierSchema: PreviousEvidenceLessonResearchDossierSchema,
  lessonResearchSummarySchema: LessonResearchSummarySchema,
  lessonResultBlockSchema: LegacyLessonVisualContractSchemas.LessonResultBlockSchema,
  pdfImageMetadataSchema: LessonPdfImageMetadataSchema,
  visualContract: LegacyLessonVisualContractSchemas,
};

export const createSceneLessonGenerationDurableSchemaSet = (
  visualContract: LessonVisualContractSchemas,
  failureDiagnostics = true,
  modelCallDiagnostics = true
) =>
  createLessonGenerationDurableSchemaSet({
    ...legacyVisualLessonSchemas,
    failureDiagnostics,
    modelCallDiagnostics,
    evidence: true,
    lessonContentDraftSchema: visualContract.LessonContentDraftSchema,
    lessonResearchDossierSchema: LessonResearchDossierSchema,
    lessonResultBlockSchema: visualContract.LessonResultBlockSchema,
    routing: true,
    visualContract,
  });

export const CurrentLessonGenerationDurableSchemaSet = createSceneLessonGenerationDurableSchemaSet(
  CurrentLessonVisualContractSchemas
);

export const PreviousPreSceneLessonGenerationDurableSchemaSet =
  createLessonGenerationDurableSchemaSet({
    ...legacyVisualLessonSchemas,
    evidence: true,
    lessonResearchDossierSchema: LessonResearchDossierSchema,
    routing: true,
  });
export const PreviousEvidenceLessonGenerationDurableSchemaSet =
  createLessonGenerationDurableSchemaSet({
    ...legacyVisualLessonSchemas,
    routing: true,
  });
export const PreviousRoutingLessonGenerationDurableSchemaSet =
  createLessonGenerationDurableSchemaSet(legacyVisualLessonSchemas);

const previousQuizLessonSchemas = {
  ...legacyVisualLessonSchemas,
  lessonContentDraftSchema: LegacyLessonVisualContractSchemas.PreviousLessonContentDraftSchema,
  lessonQuizSchema: PreviousLessonQuizSchema,
  lessonResultBlockSchema: LegacyLessonVisualContractSchemas.PreviousLessonResultBlockSchema,
};

export const PreviousQuizExplanationLessonGenerationDurableSchemaSet =
  createLessonGenerationDurableSchemaSet(previousQuizLessonSchemas);

export const {
  LessonAidsStateSchema,
  LessonDraftStateSchema,
  LessonGenerationPreparationOutcomeSchema,
  LessonGenerationWorkflowResultSchema,
  LessonPersistenceStateSchema,
  LessonResearchStateSchema,
  LessonReviewedStateSchema,
  LessonSourcesStateSchema,
  LessonVisualFanOutStateSchema,
  LessonVisualsStateSchema,
  LessonYouTubePlanStateSchema,
  LessonYouTubeSearchStateSchema,
  LessonYouTubeStateSchema,
} = CurrentLessonGenerationDurableSchemaSet;

const PreviousLessonDocumentAssetsSchema = LessonDocumentAssetsSchema.extend({
  usedImages: z.array(
    PreviousLessonPdfImageMetadataSchema as unknown as typeof LessonPdfImageMetadataSchema
  ),
});

export const PreviousResearchContractLessonGenerationDurableSchemaSet =
  createLessonGenerationDurableSchemaSet({
    ...previousQuizLessonSchemas,
    lessonResearchSummarySchema: PreviousLessonResearchSummarySchema,
    lessonResearchDossierSchema: PreviousLessonResearchDossierSchema,
  });

export const PreviousLessonGenerationDurableSchemaSet = createLessonGenerationDurableSchemaSet({
  ...previousQuizLessonSchemas,
  pdfImageMetadataSchema:
    PreviousLessonPdfImageMetadataSchema as unknown as typeof LessonPdfImageMetadataSchema,
  documentAssetsSchema: PreviousLessonDocumentAssetsSchema,
  lessonResearchSummarySchema: PreviousLessonResearchSummarySchema,
  lessonResearchDossierSchema: PreviousLessonResearchDossierSchema,
});

export type LessonGenerationDurableSchemaSet = typeof CurrentLessonGenerationDurableSchemaSet;

export type LessonDraftState = z.infer<typeof LessonDraftStateSchema>;
export type LessonAidsState = z.infer<typeof LessonAidsStateSchema>;
export type LessonContextState = z.infer<typeof LessonContextStateSchema>;
export type LessonCoverageState = z.infer<typeof LessonCoverageStateSchema>;
export type LessonGenerationWorkflowInput = z.infer<typeof LessonGenerationWorkflowInputSchema>;
export type LessonGenerationRequest = z.infer<typeof LessonGenerationRequestSchema>;
export type SublessonGenerationInput = z.infer<typeof SublessonGenerationInputSchema>;
export type SublessonPlanState = z.infer<typeof SublessonPlanStateSchema>;
export type SublessonReadyState = z.infer<typeof SublessonReadyStateSchema>;
export type LessonGenerationPreparationOutcome = z.infer<
  typeof LessonGenerationPreparationOutcomeSchema
>;
export type LessonGenerationWorkflowResult = z.infer<typeof LessonGenerationWorkflowResultSchema>;
export type LessonPersistenceState = z.infer<typeof LessonPersistenceStateSchema>;
export type LessonResearchState = z.infer<typeof LessonResearchStateSchema>;
export type LessonReviewedState = z.infer<typeof LessonReviewedStateSchema>;
export type LessonSourcesState = z.infer<typeof LessonSourcesStateSchema>;
export type LessonYouTubePlanState = z.infer<typeof LessonYouTubePlanStateSchema>;
export type LessonYouTubeSearchState = z.infer<typeof LessonYouTubeSearchStateSchema>;
export type LessonVisualsState = z.infer<typeof LessonVisualsStateSchema>;
export type LessonVisualFanOutState = z.infer<typeof LessonVisualFanOutStateSchema>;
export type LessonYouTubeState = z.infer<typeof LessonYouTubeStateSchema>;
