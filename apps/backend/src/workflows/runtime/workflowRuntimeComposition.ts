import { randomUUID } from 'node:crypto';
import { COURSE_INTERVIEW_EVENT_SCHEMA_VERSION } from '@shared/course/courseInterviewContract.js';
import {
  createLessonPlaybackBlockSchema,
  HistoricalLessonSceneSchemas,
} from '@shared/playback/lessonPlaybackSchema';
import {
  FrozenCommonsLessonSceneSchema,
  FrozenComparisonIntegrationSceneSchema,
  FrozenConceptLayoutSceneSchema,
  FrozenNonemptyAnnotationLessonSceneSchema,
  FrozenPreDiagramStudioSceneSchema,
  FrozenUnlinkedFormulaSceneSchema,
  LessonSceneSchema,
  STACK_SCENE_MAX_STAGES_V29,
  supportsComparisonRelations,
} from '@shared/playback/lessonScene';
import { readCurrentAccountPreferences } from '../../account/accountStore.js';
import {
  getGlobalModelConfig,
  getResolvedGlobalModelConfig,
  getResolvedModelConfigForUser,
  resolveImageModelConfig,
} from '../../config/modelConfig.js';
import type { ProjectAssetObjectStorage } from '../../projects/assets/projectAsset.js';
import {
  type ProjectAssetReader,
  unavailableProjectAssetReader,
} from '../../projects/assets/projectAssetReader.js';
import { getProjectStore } from '../../projects/persistence/projectStore.js';
import {
  DirectImageLessonVisualModelConfigSchema,
  type LessonVisualModelConfig,
  LessonVisualModelConfigSchema,
  resolveLessonVisualModelConfig,
} from '../../services/visuals/lessonVisualModelConfig.js';
import {
  type ArtifactDraftApi,
  createArtifactDraftApi,
  unavailableArtifactDraftApi,
} from '../artifacts/artifactDraftApi.js';
import {
  createArtifactDraftWorkflow,
  createPreviousArtifactDraftWorkflow,
  ProfiledArtifactDraftWorkflowConfigSchema,
} from '../artifacts/artifactDraftWorkflow.js';
import {
  type CourseGenerationApi,
  createCourseGenerationApi,
  unavailableCourseGenerationApi,
} from '../course/generation/courseGenerationApi.js';
import { createProductionCourseGenerationServices } from '../course/generation/courseGenerationProduction.js';
import { createCourseGenerationStarter } from '../course/generation/courseGenerationStart.js';
import {
  COURSE_GENERATION_WORKFLOW_ID,
  createCourseGenerationWorkflow,
  createPreviousControlsCourseGenerationWorkflow,
  createPreviousCourseGenerationWorkflow,
  createPreviousDiagnosticCourseGenerationWorkflow,
  createPreviousFailureDiagnosticsCourseGenerationWorkflow,
  createPreviousModelCallCourseGenerationWorkflow,
  createPreviousPreferencesCourseGenerationWorkflow,
  createPreviousRoutingCourseGenerationWorkflow,
  createPreviousSourceMappingDiagnosticsCourseGenerationWorkflow,
  createPreviousVerificationCriteriaCourseGenerationWorkflow,
} from '../course/generation/courseGenerationWorkflow.js';
import {
  courseGenerationStateSchemas,
  preControlsCourseGenerationStateSchemas,
  preDiagnosticCourseGenerationStateSchemas,
  preModelCallCourseGenerationStateSchemas,
  previousCourseGenerationStateSchemas,
} from '../course/generation/courseGenerationWorkflowContract.js';
import {
  type CourseInterviewApi,
  courseInterviewPublishedEventSchemas,
  createCourseInterviewApi,
  projectCourseInterviewEvents,
  unavailableCourseInterviewApi,
} from '../course/interview/courseInterviewApi.js';
import { createProductionCourseInterviewServices } from '../course/interview/courseInterviewProduction.js';
import { createCourseInterviewStarter } from '../course/interview/courseInterviewStart.js';
import {
  COURSE_INTERVIEW_WORKFLOW_ID,
  CourseInterviewWorkflowConfigSchema,
  createCourseInterviewWorkflow,
} from '../course/interview/courseInterviewWorkflow.js';
import {
  publishWorkflowTransientEvent,
  type WorkflowTransientEventPublisher,
} from '../diagnostics/workflowObservability.js';
import {
  createLessonGenerationApi,
  type LessonGenerationApi,
  unavailableLessonGenerationApi,
} from '../lesson/lessonGenerationApi.js';
import { createProductionLessonGenerationServices } from '../lesson/lessonGenerationProduction.js';
import {
  createLessonGenerationStarter,
  LESSON_GENERATION_WORKFLOW_ID,
} from '../lesson/lessonGenerationStart.js';
import {
  createLessonGenerationWorkflow,
  createPreviousEvidenceLessonGenerationWorkflow,
  createPreviousLessonGenerationWorkflow,
  createPreviousPreSceneLessonGenerationWorkflow,
  createPreviousQuizExplanationLessonGenerationWorkflow,
  createPreviousResearchContractLessonGenerationWorkflow,
  createPreviousRoutingLessonGenerationWorkflow,
  ProfiledLessonGenerationWorkflowConfigSchema,
} from '../lesson/lessonGenerationWorkflow.js';
import { createSceneLessonGenerationDurableSchemaSet } from '../lesson/lessonGenerationWorkflowContract.js';
import {
  createSceneLessonVisualContractSchemas,
  LegacyLessonVisualContractSchemas,
} from '../lesson/lessonGenerationWorkflowSchemas.js';
import {
  createPdfMappingRepairApi,
  createPdfMappingRepairStarter,
  type PdfMappingRepairApi,
  unavailablePdfMappingRepairApi,
} from '../pdf/pdfMappingRepairApi.js';
import {
  createPdfMappingRepairWorkflow,
  createProductionPdfMappingRepairServices,
  PDF_MAPPING_REPAIR_WORKFLOW_ID,
  PREVIOUS_PDF_MAPPING_REPAIR_COMPATIBILITY_ID,
} from '../pdf/pdfMappingRepairWorkflow.js';
import type { PostgresWorkflowOutboxStore } from '../persistence/postgresWorkflowOutboxStore.js';
import { PostgresWorkflowStore } from '../persistence/postgresWorkflowStore.js';
import {
  createLessonPlaybackApi,
  createLessonPlaybackVisualStarter,
  type LessonPlaybackApi,
  unavailableLessonPlaybackApi,
} from '../playback/lessonPlaybackApi.js';
import { LESSON_PLAYBACK_WORKFLOW_ID } from '../playback/lessonPlaybackObservationContract.js';
import { createProductionLessonPlaybackServices } from '../playback/lessonPlaybackProduction.js';
import {
  createLessonPlaybackWorkflow,
  ProfiledLessonPlaybackConfigSchema,
} from '../playback/lessonPlaybackWorkflow.js';
import {
  createProductionRecordingAlignmentServices,
  createRecordingAlignmentStarter,
  createRecordingAlignmentWorkflow,
  RECORDING_ALIGNMENT_WORKFLOW_ID,
} from '../playback/recordingAlignment.js';
import { DEFAULT_WORKFLOW_STEP_CONCURRENCY } from '../shared/boundedWorkflowMap.js';
import { WorkflowExecutionDefaultsSchema } from '../shared/config.js';
import {
  createWorkflowRegistry,
  preCompatibilityIdAndExternalEffectPrevious,
  preExternalEffectPrevious,
  preProviderPostprocessingPrevious,
  type WorkflowRegistry,
} from '../shared/definition.js';
import {
  createPreOpenAiRemovalModelConfig,
  PreOpenAiRemovalGlobalModelConfigSchema,
  PreOpenAiRemovalLessonVisualModelConfigSchema,
} from '../shared/historicalModelConfigSchema.js';
import { snapshotProfiledLiveModels } from '../shared/profiledWorkflowModels.js';
import { schemasMatch } from '../shared/schemaFingerprint.js';
import { reconcileUnavailableWorkflowDefinitions } from '../shared/workflowDefinitionReconciler.js';
import { createCourseVisualBankApi } from '../visuals/courseVisualBank/api.js';
import { createCourseBankConsumers } from '../visuals/courseVisualBank/consumers.js';
import { projectVisualBankInput } from '../visuals/courseVisualBank/projectPlan.js';
import { courseVisualBankProviders } from '../visuals/courseVisualBank/providers.js';
import type { BankDiagnostic } from '../visuals/courseVisualBank/services.js';
import {
  createCourseVisualBankWorkflow,
  DEFAULT_ATLAS_IMAGE_MODEL,
} from '../visuals/courseVisualBank/workflow.js';
import {
  createLessonVisualRetryStarter,
  type LessonVisualRetryStarter,
  unavailableLessonVisualRetryStarter,
} from '../visuals/lessonVisualRetryStart.js';
import {
  createLessonVisualWorkflows,
  LESSON_VISUAL_RETRY_WORKFLOW_ID,
  ProfiledLessonVisualWorkflowConfigSchema,
} from '../visuals/lessonVisualWorkflow.js';
import {
  COURSE_PROJECT_REVISION_EVENT,
  courseProjectRevisionEventProjector,
  createProjectRevisionNotificationDelivery,
  LESSON_PROJECT_REVISION_EVENT,
  lessonProjectRevisionEventProjector,
  type ProjectRevisionNotificationReceiver,
} from './projectRevisionNotifications.js';
import {
  createWorkflowRuntimeApi,
  type WorkflowPublishedEventProjector,
  type WorkflowRuntimeApi,
  type WorkflowRuntimeApiStore,
} from './workflowRuntimeApi.js';
import { createWorkflowRuntimeWorker } from './workflowRuntimeWorker.js';

const VISUAL_WORKFLOW_MAX_ATTEMPTS = 3;
const VISUAL_WORKFLOW_TIMEOUT_MS = 10 * 60_000;
const GENERATION_WORKFLOW_MAX_ATTEMPTS = 3;
const GENERATION_WORKFLOW_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_WORKFLOW_POLL_INTERVAL_MS = 1_000;
// Safety fuse, not a product target. Tune from real interview traces.
const COURSE_INTERVIEW_MAX_ITERATIONS = 12;
// Increment whenever a current registered contract changes; freeze its manifest in tests.
export const WORKFLOW_SET_VERSION = 39;

const createPublishedEventProjectors = (
  overrides?: ReadonlyMap<string, WorkflowPublishedEventProjector>
): ReadonlyMap<string, WorkflowPublishedEventProjector> =>
  new Map([
    [COURSE_INTERVIEW_WORKFLOW_ID, projectCourseInterviewEvents],
    [COURSE_GENERATION_WORKFLOW_ID, courseProjectRevisionEventProjector],
    [PDF_MAPPING_REPAIR_WORKFLOW_ID, courseProjectRevisionEventProjector],
    [LESSON_GENERATION_WORKFLOW_ID, lessonProjectRevisionEventProjector],
    [LESSON_VISUAL_RETRY_WORKFLOW_ID, lessonProjectRevisionEventProjector],
    [LESSON_PLAYBACK_WORKFLOW_ID, lessonProjectRevisionEventProjector],
    [RECORDING_ALIGNMENT_WORKFLOW_ID, lessonProjectRevisionEventProjector],
    ...(overrides ?? []),
  ]);

export const createRuntimeProjectRevisionNotificationDelivery = (
  receiveNotification: ProjectRevisionNotificationReceiver
) =>
  createProjectRevisionNotificationDelivery({
    eventTypes: new Set([COURSE_PROJECT_REVISION_EVENT, LESSON_PROJECT_REVISION_EVENT]),
    polledEvents: {
      schemaVersion: COURSE_INTERVIEW_EVENT_SCHEMA_VERSION,
      schemas: new Map(Object.entries(courseInterviewPublishedEventSchemas)),
    },
    receiveNotification,
  });

export interface WorkflowRuntimeCompositionStore extends WorkflowRuntimeApiStore {
  readonly outbox: Pick<PostgresWorkflowOutboxStore, 'listDeadLetters' | 'retryDeadLetter'>;
  readonly projectAssets?: ProjectAssetReader;
  close(): Promise<void>;
}

export interface WorkflowRuntimeLifecycle {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface WorkflowRuntimeComposition {
  readonly api: WorkflowRuntimeApi;
  readonly artifactDraftApi: ArtifactDraftApi;
  readonly courseGenerationApi: CourseGenerationApi;
  readonly courseVisualBank?: ReturnType<typeof createCourseVisualBankApi>;
  readonly courseInterviewApi: CourseInterviewApi;
  readonly lessonGenerationApi: LessonGenerationApi;
  readonly lessonPlaybackApi: LessonPlaybackApi;
  readonly lessonVisualRetryStarter: LessonVisualRetryStarter;
  readonly pdfMappingRepairApi: PdfMappingRepairApi;
  readonly projectAssetReader: ProjectAssetReader;
  readonly workflowOutboxAdmin: Pick<
    PostgresWorkflowOutboxStore,
    'listDeadLetters' | 'retryDeadLetter'
  >;
  checkRelease(): Promise<void>;
  close(): Promise<void>;
  start(): Promise<void>;
}

export interface CreateWorkflowRuntimeCompositionOptions {
  readonly artifactDraftApi?: ArtifactDraftApi;
  readonly courseGenerationApi?: CourseGenerationApi;
  readonly courseInterviewApi?: CourseInterviewApi;
  readonly lessonGenerationApi?: LessonGenerationApi;
  readonly resolveLessonModels?: Parameters<
    typeof createLessonGenerationStarter
  >[0]['resolveModels'];
  readonly lessonPlaybackApi?: LessonPlaybackApi;
  readonly lessonVisualRetryStarter?: LessonVisualRetryStarter;
  readonly pdfMappingRepairApi?: PdfMappingRepairApi;
  readonly projectAssetReader?: ProjectAssetReader;
  readonly publishedEventProjectors?: ReadonlyMap<string, WorkflowPublishedEventProjector>;
  readonly publishTransientEvent?: WorkflowTransientEventPublisher;
  readonly projectAssetStorage?: ProjectAssetObjectStorage;
  readonly registry?: WorkflowRegistry;
  readonly store?: WorkflowRuntimeCompositionStore;
  readonly worker?: WorkflowRuntimeLifecycle;
}

export const createProductionRegistry = (sceneSchema = LessonSceneSchema): WorkflowRegistry => {
  const registry = createWorkflowRegistry();
  const models = getGlobalModelConfig();
  const visual = resolveLessonVisualModelConfig(models);
  const visualExecutionDefaults = {
    maxAttempts: VISUAL_WORKFLOW_MAX_ATTEMPTS,
    timeoutMs: VISUAL_WORKFLOW_TIMEOUT_MS,
    visual,
  };
  // Frozen definitions can only parse the flat image providers that they shipped with.
  const legacyVisual =
    visual.image.provider === 'openai'
      ? { ...visual, image: resolveImageModelConfig({ ...models, modelProfile: undefined }) }
      : visual;
  const legacyVisualExecutionDefaults = { ...visualExecutionDefaults, visual: legacyVisual };
  const historicalModels = createPreOpenAiRemovalModelConfig(models);
  const historicalModelConfigSchema = WorkflowExecutionDefaultsSchema.extend({
    models: PreOpenAiRemovalGlobalModelConfigSchema,
  });
  const historicalVisualConfigSchema = WorkflowExecutionDefaultsSchema.extend({
    visual: PreOpenAiRemovalLessonVisualModelConfigSchema,
  });
  const historicalLessonConfigSchema = historicalModelConfigSchema.extend({
    visual: PreOpenAiRemovalLessonVisualModelConfigSchema,
  });
  const historicalGenerationDefaults = {
    maxAttempts: GENERATION_WORKFLOW_MAX_ATTEMPTS,
    models: historicalModels,
    timeoutMs: GENERATION_WORKFLOW_TIMEOUT_MS,
    visual: legacyVisual,
  };
  // Each catalog is rebuilt with both current and frozen provider contracts.
  const playbackExecutionDefaults = {
    maxAttempts: VISUAL_WORKFLOW_MAX_ATTEMPTS,
    timeoutMs: VISUAL_WORKFLOW_TIMEOUT_MS,
  };
  // Diagram shipped only with profiled workflows. The earlier policies keep their
  // original latest catalog and every catalog they previously supported.
  const sceneSchemas = [
    FrozenPreDiagramStudioSceneSchema,
    ...HistoricalLessonSceneSchemas.filter(
      schema => !schemasMatch(schema, FrozenPreDiagramStudioSceneSchema)
    ),
  ];
  // Pre-studio policies were never published with studio fields. Rebuild them only from the
  // catalogs that were available when those definitions were current.
  const preStudioSceneSchemas = [
    FrozenComparisonIntegrationSceneSchema,
    ...sceneSchemas.filter(
      schema =>
        !schema.shape.type.options.includes('algorithm') &&
        !schemasMatch(schema, FrozenComparisonIntegrationSceneSchema)
    ),
  ];
  const lessonExecutionDefaults = {
    maxAttempts: GENERATION_WORKFLOW_MAX_ATTEMPTS,
    models,
    timeoutMs: GENERATION_WORKFLOW_TIMEOUT_MS,
    visual,
  };
  const legacyLessonExecutionDefaults = { ...lessonExecutionDefaults, visual: legacyVisual };
  const frozenBankSceneSchema = FrozenNonemptyAnnotationLessonSceneSchema;
  const defaultBankSceneFallback = schemasMatch(sceneSchema, LessonSceneSchema)
    ? []
    : [LessonSceneSchema];
  // Whiteboard definitions predate generated Image Annotate provenance.
  const whiteboardSceneSchema = sceneSchema.extend({
    geometryStudio: FrozenCommonsLessonSceneSchema.shape.geometryStudio,
  });
  const stackSceneSchemas = [
    whiteboardSceneSchema,
    ...[FrozenCommonsLessonSceneSchema].filter(
      schema => !schemasMatch(schema, whiteboardSceneSchema)
    ),
  ];
  const profiledSceneSchemas = [
    ...stackSceneSchemas,
    ...[FrozenPreDiagramStudioSceneSchema].filter(schema => !schemasMatch(schema, sceneSchema)),
  ];
  const createProfiledSceneWorkflows = (
    schema: typeof LessonSceneSchema,
    stackStageLimit?: number,
    requireWhiteboardValue = false,
    visualSchema:
      | typeof LessonVisualModelConfigSchema
      | typeof DirectImageLessonVisualModelConfigSchema = LessonVisualModelConfigSchema
  ) => {
    const contract = createSceneLessonVisualContractSchemas(
      schema,
      true,
      true,
      stackStageLimit,
      requireWhiteboardValue
    );
    const legacy = visualSchema === LessonVisualModelConfigSchema;
    const visualDefaults = legacy ? legacyVisualExecutionDefaults : visualExecutionDefaults;
    return {
      artifact: createArtifactDraftWorkflow(
        visualDefaults,
        contract,
        ProfiledArtifactDraftWorkflowConfigSchema.extend({ visual: visualSchema })
      ),
      retry: createLessonVisualWorkflows(
        visualDefaults,
        ProfiledLessonVisualWorkflowConfigSchema.extend({ visual: visualSchema }),
        contract
      ).retry,
      lesson: createLessonGenerationWorkflow(
        legacy ? legacyLessonExecutionDefaults : lessonExecutionDefaults,
        ProfiledLessonGenerationWorkflowConfigSchema.extend({ visual: visualSchema }),
        createSceneLessonGenerationDurableSchemaSet(contract)
      ),
    };
  };
  const createStackSceneWorkflows = (
    schema: typeof LessonSceneSchema,
    requireWhiteboardValue = false,
    visualSchema?: typeof DirectImageLessonVisualModelConfigSchema
  ) => {
    const { artifact, lesson, retry } = createProfiledSceneWorkflows(
      schema,
      STACK_SCENE_MAX_STAGES_V29,
      requireWhiteboardValue,
      visualSchema
    );
    return {
      artifact: {
        ...artifact,
        compatibilityId: requireWhiteboardValue
          ? 'lesson-artifact-draft-v4'
          : 'lesson-artifact-draft-v3',
      },
      lesson: {
        ...lesson,
        compatibilityId: requireWhiteboardValue ? 'lesson-generation-v3' : 'lesson-generation-v2',
      },
      retry: {
        ...retry,
        compatibilityId: requireWhiteboardValue
          ? 'retry-lesson-visual-v3'
          : 'retry-lesson-visual-v2',
      },
    };
  };
  const [profiledScenes, ...frozenProfiledScenes] = stackSceneSchemas.map(schema =>
    createStackSceneWorkflows(schema, true, DirectImageLessonVisualModelConfigSchema)
  );
  const createHybridScenes = (
    schema: typeof LessonSceneSchema,
    {
      persistTextFirst = false,
      preservePlaybackPassage = false,
      protectTextFallbackUndo = false,
    } = {}
  ) => {
    const contract = createSceneLessonVisualContractSchemas(
      schema,
      true,
      true,
      STACK_SCENE_MAX_STAGES_V29,
      false,
      { useVisualBank: true, preservePlaybackPassage }
    );
    return {
      lesson: {
        ...createLessonGenerationWorkflow(
          lessonExecutionDefaults,
          ProfiledLessonGenerationWorkflowConfigSchema.extend({
            visual: DirectImageLessonVisualModelConfigSchema,
          }),
          createSceneLessonGenerationDurableSchemaSet(contract),
          persistTextFirst
        ),
        compatibilityId: persistTextFirst ? 'lesson-generation-v5' : 'lesson-generation-v4',
      },
      retry: {
        ...createLessonVisualWorkflows(
          visualExecutionDefaults,
          ProfiledLessonVisualWorkflowConfigSchema.extend({
            visual: DirectImageLessonVisualModelConfigSchema,
          }),
          contract,
          false,
          protectTextFallbackUndo
        ).retry,
        compatibilityId: protectTextFallbackUndo
          ? 'retry-lesson-visual-v5'
          : 'retry-lesson-visual-v4',
      },
    };
  };
  const currentHybridOptions = {
    persistTextFirst: true,
    preservePlaybackPassage: true,
    protectTextFallbackUndo: true,
  };
  const hybridScenes = createHybridScenes(sceneSchema, currentHybridOptions);
  const v38HybridScenes = createHybridScenes(LessonSceneSchema, { persistTextFirst: true });
  const defaultHybridSceneFallbacks = defaultBankSceneFallback.map(schema =>
    createHybridScenes(schema, currentHybridOptions)
  );
  const previousHybridScenes = createHybridScenes(frozenBankSceneSchema, {
    persistTextFirst: true,
  });
  const frozenHybridScenes = createHybridScenes(frozenBankSceneSchema);
  const previousWhiteboardProfiles = stackSceneSchemas.map(schema =>
    createStackSceneWorkflows(schema, true)
  );
  const previousStackProfiles = stackSceneSchemas.map(schema => createStackSceneWorkflows(schema));
  const historicalProfiledScenes = profiledSceneSchemas.map(schema =>
    createProfiledSceneWorkflows(schema)
  );
  // These policies change generation while keeping the saved scene shape.
  const createOrderedSceneWorkflows = (
    schema: typeof LessonSceneSchema,
    useClosedLoopSelection = false
  ) => {
    const contract = createSceneLessonVisualContractSchemas(schema, true, useClosedLoopSelection);
    return {
      artifact: createArtifactDraftWorkflow(legacyVisualExecutionDefaults, contract),
      retry: createLessonVisualWorkflows(legacyVisualExecutionDefaults, undefined, contract).retry,
      lesson: createLessonGenerationWorkflow(
        legacyLessonExecutionDefaults,
        undefined,
        createSceneLessonGenerationDurableSchemaSet(contract)
      ),
      playback: createLessonPlaybackWorkflow(
        playbackExecutionDefaults,
        createLessonPlaybackBlockSchema(schema, true, true, true, false, true),
        true,
        true,
        true,
        true,
        useClosedLoopSelection
      ),
    };
  };
  const orderedSceneSchemas = sceneSchemas.filter(
    (schema, index) =>
      index === 0 ||
      ('conceptLayout' in schema.shape &&
        supportsComparisonRelations(schema.shape.relation.unwrap().shape.kind.options))
  );
  // Runs keep the policy and catalog they started with when a later catalog adds forms.
  const [cycleScenes, ...historicalCycleScenes] = orderedSceneSchemas.map(schema =>
    createOrderedSceneWorkflows(schema, true)
  );
  const [orderedScenes, ...historicalOrderedScenes] = orderedSceneSchemas
    .filter(schema => !schema.shape.type.options.includes('algorithm'))
    .map(schema => createOrderedSceneWorkflows(schema));
  const [currentScenes, ...historicalScenes] = preStudioSceneSchemas.map(schema => {
    const contract = createSceneLessonVisualContractSchemas(schema);
    return {
      artifact: createArtifactDraftWorkflow(legacyVisualExecutionDefaults, contract),
      previousArtifact: createPreviousArtifactDraftWorkflow(
        legacyVisualExecutionDefaults,
        contract
      ),
      retry: createLessonVisualWorkflows(legacyVisualExecutionDefaults, undefined, contract).retry,
      lesson: createLessonGenerationWorkflow(
        legacyLessonExecutionDefaults,
        undefined,
        createSceneLessonGenerationDurableSchemaSet(contract, false)
      ),
      diagnosticLesson: createLessonGenerationWorkflow(
        legacyLessonExecutionDefaults,
        undefined,
        createSceneLessonGenerationDurableSchemaSet(contract)
      ),
      previousDiagnosticLesson: createLessonGenerationWorkflow(
        legacyLessonExecutionDefaults,
        undefined,
        createSceneLessonGenerationDurableSchemaSet(contract, true, false)
      ),
      visualSectionsPlayback: createLessonPlaybackWorkflow(
        playbackExecutionDefaults,
        createLessonPlaybackBlockSchema(schema, true, true, true, false, true),
        true,
        true,
        true
      ),
      legacySectionsPlayback: createLessonPlaybackWorkflow(
        playbackExecutionDefaults,
        createLessonPlaybackBlockSchema(schema, true, true, true, false, true),
        true,
        true
      ),
      visualPlayback: createLessonPlaybackWorkflow(
        playbackExecutionDefaults,
        createLessonPlaybackBlockSchema(schema, true, true, true),
        true,
        true,
        true
      ),
      synchronizedPlayback: createLessonPlaybackWorkflow(
        playbackExecutionDefaults,
        createLessonPlaybackBlockSchema(schema, true, true, true),
        true,
        true
      ),
      alignedPlayback: createLessonPlaybackWorkflow(
        playbackExecutionDefaults,
        createLessonPlaybackBlockSchema(schema, true, true, true),
        true
      ),
      legacyVisualPlayback: createLessonPlaybackWorkflow(
        playbackExecutionDefaults,
        createLessonPlaybackBlockSchema(schema, true, true, true)
      ),
      legacyVisualSpokenMathPlayback: createLessonPlaybackWorkflow(
        playbackExecutionDefaults,
        createLessonPlaybackBlockSchema(schema, true, false, true)
      ),
      fencedCodePlayback: createLessonPlaybackWorkflow(
        playbackExecutionDefaults,
        createLessonPlaybackBlockSchema(schema, true, true)
      ),
      spokenMathPlayback: createLessonPlaybackWorkflow(
        playbackExecutionDefaults,
        createLessonPlaybackBlockSchema(schema, true)
      ),
      playback: createLessonPlaybackWorkflow(
        playbackExecutionDefaults,
        createLessonPlaybackBlockSchema(schema)
      ),
    };
  });
  const preOpenAiRemovalScenes = preStudioSceneSchemas.map(schema => {
    const contract = createSceneLessonVisualContractSchemas(schema);
    return {
      artifact: createPreviousArtifactDraftWorkflow(
        legacyVisualExecutionDefaults,
        contract,
        historicalVisualConfigSchema
      ),
      retry: createLessonVisualWorkflows(
        legacyVisualExecutionDefaults,
        historicalVisualConfigSchema,
        contract
      ).retry,
      lesson: createLessonGenerationWorkflow(
        historicalGenerationDefaults,
        historicalLessonConfigSchema,
        createSceneLessonGenerationDurableSchemaSet(contract, false)
      ),
    };
  });
  // Definitions deployed before lesson scenes keep the legacy visual contract.
  const preSceneRetryWorkflow = createLessonVisualWorkflows(
    legacyVisualExecutionDefaults,
    historicalVisualConfigSchema,
    LegacyLessonVisualContractSchemas
  ).retry;
  const preSceneArtifactDraftWorkflow = createPreviousArtifactDraftWorkflow(
    legacyVisualExecutionDefaults,
    LegacyLessonVisualContractSchemas,
    historicalVisualConfigSchema
  );
  const courseWorkflow = createCourseGenerationWorkflow({
    maxAttempts: GENERATION_WORKFLOW_MAX_ATTEMPTS,
    models,
    timeoutMs: GENERATION_WORKFLOW_TIMEOUT_MS,
  });
  const previousRoutingCourseWorkflow = createPreviousRoutingCourseGenerationWorkflow(
    historicalGenerationDefaults,
    historicalModelConfigSchema
  );
  const previousCourseWorkflow = createPreviousCourseGenerationWorkflow(
    historicalGenerationDefaults,
    historicalModelConfigSchema
  );
  const previousControlsCourseWorkflow = createPreviousControlsCourseGenerationWorkflow(
    historicalGenerationDefaults,
    historicalModelConfigSchema
  );
  const previousDiagnosticCourseWorkflow = createPreviousDiagnosticCourseGenerationWorkflow(
    historicalGenerationDefaults,
    historicalModelConfigSchema
  );
  const previousPreferencesCourseWorkflow = createPreviousPreferencesCourseGenerationWorkflow(
    historicalGenerationDefaults,
    historicalModelConfigSchema
  );
  const courseInterviewWorkflow = createCourseInterviewWorkflow(
    {
      maxAttempts: GENERATION_WORKFLOW_MAX_ATTEMPTS,
      models,
      timeoutMs: GENERATION_WORKFLOW_TIMEOUT_MS,
    },
    COURSE_INTERVIEW_MAX_ITERATIONS,
    CourseInterviewWorkflowConfigSchema,
    'commit',
    'diagnostic'
  );
  const previousCourseInterviewWorkflow = createCourseInterviewWorkflow(
    historicalGenerationDefaults,
    COURSE_INTERVIEW_MAX_ITERATIONS,
    historicalModelConfigSchema,
    'run',
    'previous'
  );
  const previousDiagnosticInterviewWorkflow = createCourseInterviewWorkflow(
    historicalGenerationDefaults,
    COURSE_INTERVIEW_MAX_ITERATIONS,
    historicalModelConfigSchema,
    'commit',
    'current'
  );
  const previousPreferencesCourseInterviewWorkflow = createCourseInterviewWorkflow(
    historicalGenerationDefaults,
    COURSE_INTERVIEW_MAX_ITERATIONS,
    historicalModelConfigSchema,
    'commit',
    'previous'
  );
  const previousPreSceneLessonWorkflow = createPreviousPreSceneLessonGenerationWorkflow(
    historicalGenerationDefaults,
    historicalLessonConfigSchema
  );
  const previousRoutingLessonWorkflow = createPreviousRoutingLessonGenerationWorkflow(
    historicalGenerationDefaults,
    historicalLessonConfigSchema
  );
  const previousLessonWorkflow = createPreviousLessonGenerationWorkflow(
    historicalGenerationDefaults,
    historicalLessonConfigSchema
  );
  const previousResearchContractLessonWorkflow =
    createPreviousResearchContractLessonGenerationWorkflow(
      historicalGenerationDefaults,
      historicalLessonConfigSchema
    );
  const previousQuizExplanationLessonWorkflow =
    createPreviousQuizExplanationLessonGenerationWorkflow(
      historicalGenerationDefaults,
      historicalLessonConfigSchema
    );
  const previousEvidenceLessonWorkflow = createPreviousEvidenceLessonGenerationWorkflow(
    historicalGenerationDefaults,
    historicalLessonConfigSchema
  );
  const pdfMappingRepairWorkflow = createPdfMappingRepairWorkflow({
    maxAttempts: GENERATION_WORKFLOW_MAX_ATTEMPTS,
    models,
    timeoutMs: GENERATION_WORKFLOW_TIMEOUT_MS,
  });
  const previousPdfMappingRepairWorkflow = createPdfMappingRepairWorkflow(
    historicalGenerationDefaults,
    historicalModelConfigSchema,
    {
      schemas: courseGenerationStateSchemas,
      compatibilityId: PREVIOUS_PDF_MAPPING_REPAIR_COMPATIBILITY_ID,
      sourceMappingDiagnostics: false,
    }
  );
  const previousControlsPdfMappingRepairWorkflow = createPdfMappingRepairWorkflow(
    historicalGenerationDefaults,
    historicalModelConfigSchema,
    { schemas: preControlsCourseGenerationStateSchemas }
  );
  const previousDiagnosticPdfMappingRepairWorkflow = createPdfMappingRepairWorkflow(
    historicalGenerationDefaults,
    historicalModelConfigSchema,
    { schemas: preDiagnosticCourseGenerationStateSchemas }
  );
  const previousDiagnosticLegacyPdfMappingRepairWorkflow = createPdfMappingRepairWorkflow(
    historicalGenerationDefaults,
    historicalModelConfigSchema,
    {
      schemas: preDiagnosticCourseGenerationStateSchemas,
      compatibilityId: PREVIOUS_PDF_MAPPING_REPAIR_COMPATIBILITY_ID,
    }
  );
  const previousControlsLegacyPdfMappingRepairWorkflow = createPdfMappingRepairWorkflow(
    historicalGenerationDefaults,
    historicalModelConfigSchema,
    {
      schemas: preControlsCourseGenerationStateSchemas,
      compatibilityId: PREVIOUS_PDF_MAPPING_REPAIR_COMPATIBILITY_ID,
    }
  );
  const previousPreferencesPdfMappingRepairWorkflow = createPdfMappingRepairWorkflow(
    historicalGenerationDefaults,
    historicalModelConfigSchema,
    {
      schemas: previousCourseGenerationStateSchemas,
      compatibilityId: PREVIOUS_PDF_MAPPING_REPAIR_COMPATIBILITY_ID,
    }
  );
  registry.register({
    current: profiledScenes.artifact,
    previous: [
      ...frozenProfiledScenes.map(definition => definition.artifact),
      ...previousWhiteboardProfiles.map(definition => definition.artifact),
      ...previousStackProfiles.map(definition => definition.artifact),
      ...historicalProfiledScenes.map(definition => definition.artifact),
      cycleScenes.artifact,
      ...historicalCycleScenes.map(definition => definition.artifact),
      orderedScenes.artifact,
      currentScenes.artifact,
      currentScenes.previousArtifact,
      ...historicalOrderedScenes.map(definition => definition.artifact),
      ...historicalScenes.flatMap(definition => [definition.artifact, definition.previousArtifact]),
      ...preOpenAiRemovalScenes.map(definition => definition.artifact),
      preSceneArtifactDraftWorkflow,
      preProviderPostprocessingPrevious(preSceneArtifactDraftWorkflow),
      preExternalEffectPrevious(preSceneArtifactDraftWorkflow),
      preCompatibilityIdAndExternalEffectPrevious(preSceneArtifactDraftWorkflow),
    ],
  });
  registry.register({
    current: hybridScenes.retry,
    previous: [
      ...defaultHybridSceneFallbacks.map(definition => definition.retry),
      v38HybridScenes.retry,
      previousHybridScenes.retry,
      ...frozenProfiledScenes.map(definition => definition.retry),
      profiledScenes.retry,
      ...previousWhiteboardProfiles.map(definition => definition.retry),
      ...previousStackProfiles.map(definition => definition.retry),
      ...historicalProfiledScenes.map(definition => definition.retry),
      cycleScenes.retry,
      ...historicalCycleScenes.map(definition => definition.retry),
      orderedScenes.retry,
      currentScenes.retry,
      ...historicalOrderedScenes.map(definition => definition.retry),
      ...historicalScenes.map(definition => definition.retry),
      ...preOpenAiRemovalScenes.map(definition => definition.retry),
      preSceneRetryWorkflow,
      preProviderPostprocessingPrevious(preSceneRetryWorkflow),
      preExternalEffectPrevious(preSceneRetryWorkflow),
      preCompatibilityIdAndExternalEffectPrevious(preSceneRetryWorkflow),
    ],
  });
  registry.register({
    current: courseInterviewWorkflow,
    previous: [
      createCourseInterviewWorkflow(
        historicalGenerationDefaults,
        COURSE_INTERVIEW_MAX_ITERATIONS,
        historicalModelConfigSchema,
        'commit',
        'diagnostic'
      ),
      previousDiagnosticInterviewWorkflow,
      previousPreferencesCourseInterviewWorkflow,
      preExternalEffectPrevious(previousPreferencesCourseInterviewWorkflow),
      preCompatibilityIdAndExternalEffectPrevious(previousCourseInterviewWorkflow),
    ],
  });
  registry.register({
    current: courseWorkflow,
    previous: [
      createPreviousModelCallCourseGenerationWorkflow({
        maxAttempts: GENERATION_WORKFLOW_MAX_ATTEMPTS,
        models,
        timeoutMs: GENERATION_WORKFLOW_TIMEOUT_MS,
      }),
      createPreviousSourceMappingDiagnosticsCourseGenerationWorkflow({
        maxAttempts: GENERATION_WORKFLOW_MAX_ATTEMPTS,
        models,
        timeoutMs: GENERATION_WORKFLOW_TIMEOUT_MS,
      }),
      createPreviousFailureDiagnosticsCourseGenerationWorkflow({
        maxAttempts: GENERATION_WORKFLOW_MAX_ATTEMPTS,
        models,
        timeoutMs: GENERATION_WORKFLOW_TIMEOUT_MS,
      }),
      createPreviousFailureDiagnosticsCourseGenerationWorkflow(
        historicalGenerationDefaults,
        historicalModelConfigSchema
      ),
      createPreviousVerificationCriteriaCourseGenerationWorkflow({
        maxAttempts: GENERATION_WORKFLOW_MAX_ATTEMPTS,
        models,
        timeoutMs: GENERATION_WORKFLOW_TIMEOUT_MS,
      }),
      createPreviousVerificationCriteriaCourseGenerationWorkflow(
        historicalGenerationDefaults,
        historicalModelConfigSchema
      ),
      previousRoutingCourseWorkflow,
      previousDiagnosticCourseWorkflow,
      previousControlsCourseWorkflow,
      preProviderPostprocessingPrevious(previousControlsCourseWorkflow),
      preExternalEffectPrevious(previousControlsCourseWorkflow),
      previousPreferencesCourseWorkflow,
      preProviderPostprocessingPrevious(previousPreferencesCourseWorkflow),
      preExternalEffectPrevious(previousPreferencesCourseWorkflow),
      preExternalEffectPrevious(previousCourseWorkflow),
      preCompatibilityIdAndExternalEffectPrevious(previousCourseWorkflow),
    ],
  });
  registry.register({
    current: hybridScenes.lesson,
    previous: [
      ...defaultHybridSceneFallbacks.map(definition => definition.lesson),
      v38HybridScenes.lesson,
      previousHybridScenes.lesson,
      frozenHybridScenes.lesson,
      ...frozenProfiledScenes.map(definition => definition.lesson),
      profiledScenes.lesson,
      ...previousWhiteboardProfiles.map(definition => definition.lesson),
      ...previousStackProfiles.map(definition => definition.lesson),
      ...historicalProfiledScenes.map(definition => definition.lesson),
      cycleScenes.lesson,
      ...historicalCycleScenes.map(definition => definition.lesson),
      orderedScenes.lesson,
      currentScenes.diagnosticLesson,
      currentScenes.lesson,
      currentScenes.previousDiagnosticLesson,
      ...historicalOrderedScenes.map(definition => definition.lesson),
      ...historicalScenes.map(definition => definition.previousDiagnosticLesson),
      ...historicalScenes.map(definition => definition.diagnosticLesson),
      ...historicalScenes.map(definition => definition.lesson),
      ...preOpenAiRemovalScenes.map(definition => definition.lesson),
      previousPreSceneLessonWorkflow,
      previousRoutingLessonWorkflow,
      previousQuizExplanationLessonWorkflow,
      previousEvidenceLessonWorkflow,
      previousResearchContractLessonWorkflow,
      previousLessonWorkflow,
      preProviderPostprocessingPrevious(previousLessonWorkflow),
      preExternalEffectPrevious(previousLessonWorkflow),
      preCompatibilityIdAndExternalEffectPrevious(previousLessonWorkflow),
    ],
  });
  registry.register({
    current: pdfMappingRepairWorkflow,
    previous: [
      createPdfMappingRepairWorkflow(
        {
          maxAttempts: GENERATION_WORKFLOW_MAX_ATTEMPTS,
          models,
          timeoutMs: GENERATION_WORKFLOW_TIMEOUT_MS,
        },
        undefined,
        { schemas: preModelCallCourseGenerationStateSchemas, sourceMappingDiagnostics: true }
      ),
      createPdfMappingRepairWorkflow(
        {
          maxAttempts: GENERATION_WORKFLOW_MAX_ATTEMPTS,
          models,
          timeoutMs: GENERATION_WORKFLOW_TIMEOUT_MS,
        },
        undefined,
        { sourceMappingDiagnostics: false }
      ),
      createPdfMappingRepairWorkflow(historicalGenerationDefaults, historicalModelConfigSchema, {
        sourceMappingDiagnostics: false,
      }),
      previousDiagnosticPdfMappingRepairWorkflow,
      previousDiagnosticLegacyPdfMappingRepairWorkflow,
      previousControlsPdfMappingRepairWorkflow,
      previousControlsLegacyPdfMappingRepairWorkflow,
      preExternalEffectPrevious(previousControlsLegacyPdfMappingRepairWorkflow),
      preCompatibilityIdAndExternalEffectPrevious(previousControlsLegacyPdfMappingRepairWorkflow),
      previousPdfMappingRepairWorkflow,
      previousPreferencesPdfMappingRepairWorkflow,
      preExternalEffectPrevious(previousPreferencesPdfMappingRepairWorkflow),
      preCompatibilityIdAndExternalEffectPrevious(previousPreferencesPdfMappingRepairWorkflow),
      preExternalEffectPrevious(previousPdfMappingRepairWorkflow),
      preCompatibilityIdAndExternalEffectPrevious(previousPdfMappingRepairWorkflow),
    ],
  });
  const createTextOnlyPlayback = (
    catalog: typeof LessonSceneSchema,
    ordered = false,
    useClosedLoopSelection = false,
    profiled = false,
    prepareStudios = false,
    stackStageLimit?: number,
    requireWhiteboardValue = false,
    audioFirst = false,
    wordEnds = false,
    useVisualBank = false,
    bankSignature = false,
    persistBankPanels = false,
    trackUnavailableBankEvaluation = false
  ) =>
    createLessonPlaybackWorkflow(
      playbackExecutionDefaults,
      createLessonPlaybackBlockSchema(
        catalog,
        true,
        true,
        true,
        wordEnds ? 'word-ends' : false,
        true,
        true,
        bankSignature
      ),
      true,
      true,
      true,
      ordered,
      useClosedLoopSelection,
      profiled ? ProfiledLessonPlaybackConfigSchema : undefined,
      prepareStudios,
      stackStageLimit,
      requireWhiteboardValue,
      audioFirst,
      useVisualBank,
      persistBankPanels,
      trackUnavailableBankEvaluation
    );
  const createStackPlayback = (schema: typeof LessonSceneSchema) => ({
    ...createTextOnlyPlayback(schema, true, true, true, true, STACK_SCENE_MAX_STAGES_V29),
    compatibilityId: 'prepare-lesson-playback-block-v5',
  });
  const createWhiteboardPlayback = (
    schema: typeof LessonSceneSchema,
    audioFirst = false,
    wordEnds = false
  ) =>
    createTextOnlyPlayback(
      schema,
      true,
      true,
      true,
      true,
      STACK_SCENE_MAX_STAGES_V29,
      true,
      audioFirst,
      wordEnds
    );
  const createBankPlayback = (
    schema: typeof LessonSceneSchema,
    bankSignature = false,
    persistBankPanels = false,
    trackUnavailableBankEvaluation = false
  ) =>
    createTextOnlyPlayback(
      schema,
      true,
      true,
      true,
      true,
      STACK_SCENE_MAX_STAGES_V29,
      false,
      true,
      true,
      true,
      bankSignature,
      persistBankPanels,
      trackUnavailableBankEvaluation
    );
  registry.register({
    current: createBankPlayback(sceneSchema, true, true, true),
    previous: [
      ...defaultBankSceneFallback.map(schema => createBankPlayback(schema, true, true, true)),
      createBankPlayback(LessonSceneSchema, true, true),
      createBankPlayback(frozenBankSceneSchema, true, true),
      createBankPlayback(frozenBankSceneSchema, true),
      createBankPlayback(frozenBankSceneSchema),
      ...stackSceneSchemas.map(schema => createWhiteboardPlayback(schema, true, true)),
      ...stackSceneSchemas.map(schema => createWhiteboardPlayback(schema, true)),
      ...stackSceneSchemas.map(schema => createWhiteboardPlayback(schema)),
      ...stackSceneSchemas.map(createStackPlayback),
      ...profiledSceneSchemas.map(schema => createTextOnlyPlayback(schema, true, true, true, true)),
      createTextOnlyPlayback(FrozenPreDiagramStudioSceneSchema, true, true, true),
      createTextOnlyPlayback(FrozenPreDiagramStudioSceneSchema, true, true),
      // Rebuild text-only playback for the published catalogs after new scene fields are added.
      ...[
        FrozenUnlinkedFormulaSceneSchema,
        FrozenConceptLayoutSceneSchema,
        FrozenComparisonIntegrationSceneSchema,
      ].map(catalog => createTextOnlyPlayback(catalog)),
      createTextOnlyPlayback(FrozenComparisonIntegrationSceneSchema, true),
      createTextOnlyPlayback(FrozenComparisonIntegrationSceneSchema, true, true),
      ...sceneSchemas
        .slice(1)
        .filter(catalog => catalog.shape.type.options.includes('algorithm'))
        .map(catalog => createTextOnlyPlayback(catalog, true, true)),
      ...[cycleScenes, ...historicalCycleScenes].flatMap((definition, index) =>
        orderedSceneSchemas[index].shape.type.options.includes('algorithm')
          ? []
          : [definition.playback]
      ),
      orderedScenes.playback,
      ...historicalOrderedScenes.map(definition => definition.playback),
      currentScenes.visualSectionsPlayback,
      ...historicalScenes.map(definition => definition.visualSectionsPlayback),
      ...[currentScenes, ...historicalScenes].map(definition => definition.legacySectionsPlayback),
      ...[currentScenes, ...historicalScenes].map(definition => definition.visualPlayback),
      ...[currentScenes, ...historicalScenes].map(definition => definition.synchronizedPlayback),
      ...[currentScenes, ...historicalScenes].map(definition => definition.alignedPlayback),
      currentScenes.legacyVisualPlayback,
      ...[currentScenes, ...historicalScenes].map(definition => definition.playback),
      ...[currentScenes, ...historicalScenes].map(definition => definition.spokenMathPlayback),
      ...[currentScenes, ...historicalScenes].map(definition => definition.fencedCodePlayback),
      ...[currentScenes, ...historicalScenes].map(
        definition => definition.legacyVisualSpokenMathPlayback
      ),
      ...historicalScenes.map(definition => definition.legacyVisualPlayback),
    ],
  });
  registry.register({
    current: createRecordingAlignmentWorkflow(playbackExecutionDefaults),
    previous: [createRecordingAlignmentWorkflow(playbackExecutionDefaults, false)],
  });
  const bankConfig = {
    maxAttempts: VISUAL_WORKFLOW_MAX_ATTEMPTS,
    timeoutMs: VISUAL_WORKFLOW_TIMEOUT_MS,
    imageModel: DEFAULT_ATLAS_IMAGE_MODEL,
    textProvider: 'openrouter' as const,
  };
  registry.register({
    current: createCourseVisualBankWorkflow(bankConfig),
    previous: [
      createCourseVisualBankWorkflow(bankConfig, true, true, false),
      createCourseVisualBankWorkflow(bankConfig, true, false),
      createCourseVisualBankWorkflow(bankConfig, false),
    ],
  });
  return registry;
};

const resolveVisualConfig = async (input: {
  aiProvider?: unknown;
  aiProviderOverrides?: unknown;
  modelProfileId?: string;
}): Promise<
  LessonVisualModelConfig & { liveModels?: ReturnType<typeof snapshotProfiledLiveModels> }
> => {
  const models = await getResolvedModelConfigForUser(input);
  const liveModels = snapshotProfiledLiveModels(models);
  return { ...resolveLessonVisualModelConfig(models), ...(liveModels ? { liveModels } : {}) };
};

const resolveWorkflowModels = (
  aiProvider?: unknown,
  aiProviderOverrides?: unknown,
  modelProfileId?: string | null
) => getResolvedModelConfigForUser({ aiProvider, aiProviderOverrides, modelProfileId });

const readPollInterval = (): number => {
  const configured = Number(process.env.WORKFLOW_RUNTIME_POLL_INTERVAL_MS);
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : DEFAULT_WORKFLOW_POLL_INTERVAL_MS;
};

const readStepConcurrency = (): number => {
  const configured = Number(process.env.WORKFLOW_RUNTIME_STEP_CONCURRENCY);
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : DEFAULT_WORKFLOW_STEP_CONCURRENCY;
};

const createProductionWorker = (
  store: PostgresWorkflowStore,
  registry: WorkflowRegistry,
  bankConsumers: ReturnType<typeof createCourseBankConsumers>,
  publishTransientEvent?: WorkflowTransientEventPublisher
): WorkflowRuntimeLifecycle => {
  const projectStore = getProjectStore();
  const services = {
    ...createProductionCourseInterviewServices({
      projectStore: getProjectStore(),
      publishTransientEvent,
      registry,
      runStore: store,
    }),
    ...createProductionCourseGenerationServices(store),
    ...courseVisualBankProviders,
    ...store.courseVisualBankPersistence,
    stageCrop: store.projectAssets.stage.bind(store.projectAssets),
    observe: (event: BankDiagnostic) => console.info('[course-visual-bank]', event),
    ...createProductionLessonGenerationServices(store),
    ...createProductionLessonPlaybackServices(store.projectAssets, projectStore, bankConsumers),
    annotateBankPanel: bankConsumers.annotateBankPanel,
    readReaderLessonBank: bankConsumers.readReaderLessonBank,
    queueVisualPreparation: createLessonPlaybackVisualStarter({
      registry,
      store,
      publishTransientEvent,
    }),
    ...createProductionRecordingAlignmentServices(store.projectAssets),
    queueRecordingAlignment: async (
      result: import('../playback/lessonPlaybackWorkflow.js').LessonPlaybackResult
    ) => {
      await createRecordingAlignmentStarter({ registry, store })(result.target, result.block);
    },
    ...createProductionPdfMappingRepairServices(),
  };
  const worker = createWorkflowRuntimeWorker({
    assetCleanup: {
      claimNextCleanup: input => store.projectAssets.claimNextCleanup(input),
      claimNextQueuedObject: input => store.projectAssetDeletions.claimNextQueuedObject(input),
      cleanup: claim => store.projectAssets.cleanup(claim),
      cleanupQueuedObject: claim => store.projectAssetDeletions.cleanupQueuedObject(claim),
      queueNextTerminalRunAssets: () => store.projectAssets.queueNextTerminalRunAssets(),
    },
    cleanupSource: input => store.projectSourceDeletions.cleanupNext(input),
    deliverNotification: createRuntimeProjectRevisionNotificationDelivery(
      store.projectRevisionInbox.deliver
    ),
    onLoopError: error => console.error('[Workflow] Runtime loop failed.', error),
    onReconciliation: counts => {
      const queries = store.takeWorkerQueryCount();
      void store.readOldestSourceDeletionRetryAge().then(
        age =>
          console.info('[Workflow] Worker activity per minute.', {
            ...counts,
            queries,
            oldestEligibleSourceRetryAgeMs: age,
          }),
        error => console.warn('[Workflow] Could not read source deletion retry age.', { error })
      );
    },
    pollIntervalMs: readPollInterval(),
    publishTransientEvent,
    readNextWake: (loop, since) => store.readNextWake(loop, since),
    runWithWorkerQueryCount: drain => store.runWithWorkerQueryCount(drain),
    reconcileUnavailableDefinitions: () =>
      reconcileUnavailableWorkflowDefinitions({
        registry,
        store: store.definitionReconciliation,
      }).then(() => undefined),
    registry,
    services,
    stepConcurrency: readStepConcurrency(),
    store,
    wakeSource: store.wake,
    workerId: `workflow:${process.pid}:${randomUUID()}`,
  });
  return {
    start: async () => {
      await store.projectRevisionInbox.start();
      try {
        await worker.start();
      } catch (error) {
        await store.projectRevisionInbox.stop();
        throw error;
      }
    },
    stop: () => worker.stop(),
  };
};

/** Composes the production runtime while leaving process lifecycle under server ownership. */
export const createWorkflowRuntimeComposition = (
  options: CreateWorkflowRuntimeCompositionOptions = {}
): WorkflowRuntimeComposition => {
  const productionStore = options.store
    ? null
    : new PostgresWorkflowStore({
        projectAssetStorage: options.projectAssetStorage,
        workflowSetVersion: WORKFLOW_SET_VERSION,
      });
  const store = options.store ?? productionStore;
  if (!store) throw new Error('Workflow runtime store is required.');
  const registry = options.registry ?? createProductionRegistry();
  const publishTransientEvent = options.publishTransientEvent ?? publishWorkflowTransientEvent;
  const courseVisualBank = productionStore
    ? createCourseVisualBankApi(registry, productionStore, {
        readRecovery: productionStore.courseVisualBankPersistence.readRecovery,
      })
    : undefined;
  const bankConsumers =
    productionStore && courseVisualBank
      ? createCourseBankConsumers(
          courseVisualBank,
          productionStore.projectAssets,
          getProjectStore()
        )
      : undefined;
  const worker =
    options.worker ??
    (productionStore && bankConsumers
      ? createProductionWorker(productionStore, registry, bankConsumers, publishTransientEvent)
      : undefined);
  const lessonVisualRetryStarter =
    options.lessonVisualRetryStarter ??
    (productionStore
      ? createLessonVisualRetryStarter({
          projectReader: getProjectStore(),
          publishTransientEvent,
          registry,
          resolveVisualConfig,
          store: productionStore,
        })
      : unavailableLessonVisualRetryStarter);
  let closePromise: Promise<void> | null = null;
  return {
    api: createWorkflowRuntimeApi({
      publishedEventProjectors: createPublishedEventProjectors(options.publishedEventProjectors),
      publishTransientEvent,
      registry,
      store,
    }),
    artifactDraftApi:
      options.artifactDraftApi ??
      (productionStore
        ? createArtifactDraftApi({
            projectReader: getProjectStore(),
            publishTransientEvent,
            registry,
            resolveVisualConfig,
            runReader: productionStore,
            runStore: productionStore,
          })
        : unavailableArtifactDraftApi),
    ...(courseVisualBank ? { courseVisualBank } : {}),
    courseGenerationApi:
      options.courseGenerationApi ??
      (productionStore
        ? createCourseGenerationApi({
            projectReader: getProjectStore(),
            runReader: productionStore,
            starter: createCourseGenerationStarter({
              registry,
              publishTransientEvent,
              resolveModels: resolveWorkflowModels,
              store: productionStore,
            }),
          })
        : unavailableCourseGenerationApi),
    courseInterviewApi:
      options.courseInterviewApi ??
      (productionStore
        ? createCourseInterviewApi({
            projectReader: getProjectStore(),
            runReader: productionStore,
            starter: createCourseInterviewStarter({
              readPreferences: readCurrentAccountPreferences,
              publishTransientEvent,
              registry,
              resolveModels: resolveWorkflowModels,
              store: productionStore,
            }),
          })
        : unavailableCourseInterviewApi),
    lessonGenerationApi:
      options.lessonGenerationApi ??
      (productionStore
        ? createLessonGenerationApi({
            createSectionId: () => randomUUID(),
            recoverInterruptedVisuals:
              productionStore.lessonGenerationPersistence.recoverInterruptedVisuals,
            startCourseVisualBank: async (project, userId, profileId) => {
              const input = projectVisualBankInput(project, userId);
              if (!input.lessons.length) return;
              const started = await courseVisualBank?.start(input, profileId);
              if (started)
                console.info('[course-visual-bank] Lesson opened', {
                  courseId: input.courseId,
                  planRevision: input.planRevision,
                  runId: started.run.id,
                  created: started.created,
                });
              return started?.run;
            },
            projectReader: getProjectStore(),
            runReader: productionStore,
            visualRetryStarter: lessonVisualRetryStarter,
            starter: createLessonGenerationStarter({
              registry,
              publishTransientEvent,
              resolveModels:
                options.resolveLessonModels ??
                ((provider, overrides, _userId, profileId) =>
                  resolveWorkflowModels(provider, overrides, profileId)),
              store: productionStore,
            }),
          })
        : unavailableLessonGenerationApi),
    pdfMappingRepairApi:
      options.pdfMappingRepairApi ??
      (productionStore
        ? createPdfMappingRepairApi({
            projectReader: getProjectStore(),
            runReader: productionStore,
            starter: createPdfMappingRepairStarter({
              registry,
              publishTransientEvent,
              resolveModels: resolveWorkflowModels,
              store: productionStore,
            }),
          })
        : unavailablePdfMappingRepairApi),
    lessonPlaybackApi:
      options.lessonPlaybackApi ??
      (productionStore
        ? createLessonPlaybackApi({
            projectReader: getProjectStore(),
            observations: productionStore.playbackObservations,
            readLessonBank: bankConsumers?.readLessonBank,
            registry,
            store: productionStore,
            publishTransientEvent,
            resolveTtsModel: async () => (await getResolvedGlobalModelConfig()).ttsModel,
            resolveModels: getResolvedModelConfigForUser,
            alignRecording: createRecordingAlignmentStarter({ registry, store: productionStore }),
          })
        : unavailableLessonPlaybackApi),
    lessonVisualRetryStarter,
    projectAssetReader:
      options.projectAssetReader ?? store.projectAssets ?? unavailableProjectAssetReader,
    workflowOutboxAdmin: store.outbox,
    checkRelease: async () => {
      if (!productionStore)
        throw new Error('Release checks require the production workflow store.');
      await productionStore.definitionReconciliation.activateDeployments(
        registry.listDefinitionDeployments(),
        'check'
      );
      await productionStore.definitionReconciliation.listActiveBoundaries();
    },
    close: () => {
      closePromise ??= (async () => {
        let workerFailure: unknown;
        try {
          if (worker) await worker.stop();
        } catch (error) {
          workerFailure = error;
        }
        try {
          await store.close();
        } catch (error_) {
          if (workerFailure) {
            throw new AggregateError(
              [workerFailure, error_],
              'Workflow worker and store shutdown both failed.'
            );
          }
          throw error_;
        }
        if (workerFailure) throw workerFailure;
      })();
      return closePromise;
    },
    start: () => worker?.start() ?? Promise.resolve(),
  };
};
