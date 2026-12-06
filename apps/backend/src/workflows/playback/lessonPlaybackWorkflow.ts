import type { GeometryStudioId } from '@shared/lessonStudios/geometry';
import { LessonPlaybackBlockSchema } from '@shared/playback/lessonPlaybackSchema';
import type { LessonSceneRelationKind, LessonSceneType } from '@shared/playback/lessonScene';
import {
  sceneGeometryStudioIds,
  sceneSupportsBankGraphForms,
  sceneSupportsStaticImageAnnotations,
} from '@shared/playback/lessonSceneRegistry';
import * as z from 'zod';
import {
  LESSON_PROJECT_REVISION_EVENT,
  PROJECT_REVISION_EVENT_SCHEMA_VERSION,
  ProjectRevisionEventSchema,
} from '../runtime/projectRevisionNotifications.js';
import { WorkflowExecutionDefaultsSchema } from '../shared/config.js';
import { sequence, step, workflow } from '../shared/definition.js';
import {
  type ProfiledLiveModels,
  ProfiledLiveModelsSchema,
} from '../shared/profiledWorkflowModels.js';
import type {
  StepCommitContext,
  StepExecutionContext,
  WorkflowExecutionDefaults,
} from '../shared/types.js';
import { LESSON_PLAYBACK_WORKFLOW_ID } from './lessonPlaybackObservationContract.js';

export const LessonPlaybackInputSchema = z.object({
  userId: z.string().min(1),
  projectId: z.string().min(1),
  incarnationId: z.string().min(1),
  sectionId: z.string().min(1),
  lessonKey: z.string().length(64),
  blockId: z.string().min(1),
  voice: z.string().min(1),
  model: z.string().min(1),
});
export const LessonPlaybackPreparationInputSchema = LessonPlaybackInputSchema.extend({
  visualOnly: z.boolean().optional(),
});
const LegacyLessonPlaybackResultSchema = z.object({
  target: LessonPlaybackPreparationInputSchema,
  block: LessonPlaybackBlockSchema,
  assetOwner: z.string().optional(),
});
const LessonPlaybackResultSchema = LegacyLessonPlaybackResultSchema.extend({
  imageAssetIds: z.array(z.string().length(64)).optional(),
});
export type LessonPlaybackInput = z.infer<typeof LessonPlaybackPreparationInputSchema>;
const HybridLessonPlaybackResultSchema = LessonPlaybackResultSchema.extend({
  replaceBankVisual: z.literal(true).optional(),
});
const PortableBankPlaybackResultSchema = HybridLessonPlaybackResultSchema.extend({
  bankPanelAssetIds: z.array(z.string().length(64)).optional(),
});
const ResumableBankPlaybackResultSchema = PortableBankPlaybackResultSchema.extend({
  // An absent signature alone cannot signal a retry after the result crosses JSON storage.
  bankEvaluationUnavailable: z.literal(true).optional(),
});
export type LessonPlaybackResult = z.infer<typeof ResumableBankPlaybackResultSchema>;

export const ProfiledLessonPlaybackConfigSchema = WorkflowExecutionDefaultsSchema.extend({
  liveModels: ProfiledLiveModelsSchema.optional(),
});
type PlaybackExecutionConfig = WorkflowExecutionDefaults & { liveModels?: ProfiledLiveModels };
export type PlaybackPreparationPhase = 'audio' | 'visual' | 'visual-followup';

export interface LessonPlaybackServices {
  queueRecordingAlignment?: (result: LessonPlaybackResult) => Promise<void>;
  queueVisualPreparation?: (
    input: LessonPlaybackInput,
    config: PlaybackExecutionConfig,
    parentRunId: string
  ) => Promise<void>;
  preparePlayback: (
    context: StepExecutionContext<
      LessonPlaybackInput,
      PlaybackExecutionConfig,
      LessonPlaybackServices
    >,
    allowedSceneTypes?: readonly LessonSceneType[],
    supportsSpokenMath?: boolean,
    supportsFencedCode?: boolean,
    supportsUnlinkedFormulaSymbols?: boolean,
    synchronizeAnimations?: boolean,
    supportsVisualSections?: boolean,
    supportsTextOnlyVisuals?: boolean,
    supportsConceptLayout?: boolean,
    allowedSceneRelationKinds?: readonly LessonSceneRelationKind[],
    useOrderedSceneSelection?: boolean,
    useClosedLoopSelection?: boolean,
    allowedGeometryStudios?: readonly GeometryStudioId[],
    supportsBankGraphForms?: boolean,
    prepareStudios?: boolean,
    stackStageLimit?: number,
    requireWhiteboardValue?: boolean,
    phase?: PlaybackPreparationPhase,
    useVisualBank?: boolean,
    supportsStaticImageAnnotations?: boolean
  ) => Promise<LessonPlaybackResult>;
  persistPlayback: (
    context: StepCommitContext<
      LessonPlaybackResult,
      LessonPlaybackResult,
      WorkflowExecutionDefaults,
      LessonPlaybackServices
    >,
    preserveCanonicalNarration?: boolean
  ) => Promise<void>;
}

function playbackResultContract(
  prepareStudios: boolean,
  useVisualBank: boolean,
  persistBankPanels: boolean,
  trackUnavailableBankEvaluation: boolean
) {
  if (trackUnavailableBankEvaluation) return ResumableBankPlaybackResultSchema;
  if (persistBankPanels) return PortableBankPlaybackResultSchema;
  if (useVisualBank) return HybridLessonPlaybackResultSchema;
  return prepareStudios ? LessonPlaybackResultSchema : LegacyLessonPlaybackResultSchema;
}

function playbackBankCompatibilityId(
  blockSchema: typeof LessonPlaybackBlockSchema,
  persistBankPanels: boolean
) {
  if (persistBankPanels) return 'prepare-lesson-playback-block-v10';
  return 'evaluatedBankSignature' in blockSchema.shape.prepared.unwrap().shape
    ? 'prepare-lesson-playback-block-v9'
    : 'prepare-lesson-playback-block-v8';
}

export const createLessonPlaybackWorkflow = (
  executionDefaults: WorkflowExecutionDefaults,
  blockSchema = LessonPlaybackBlockSchema,
  queueAlignment = false,
  synchronizeAnimations = false,
  supportsVisualPreparation = false,
  useOrderedSceneSelection = false,
  useClosedLoopSelection = false,
  configSchema: z.ZodType<PlaybackExecutionConfig> = WorkflowExecutionDefaultsSchema,
  prepareStudios = false,
  stackStageLimit?: number,
  requireWhiteboardValue = false,
  audioFirst = false,
  useVisualBank = false,
  persistBankPanels = false,
  trackUnavailableBankEvaluation = false
) => {
  const inputSchema = (
    supportsVisualPreparation ? LessonPlaybackPreparationInputSchema : LessonPlaybackInputSchema
  ) as typeof LessonPlaybackPreparationInputSchema;
  const resultSchema = playbackResultContract(
    prepareStudios,
    useVisualBank,
    persistBankPanels,
    trackUnavailableBankEvaluation
  ).extend({ block: blockSchema, target: inputSchema });
  const supportsFencedCode = 'fencedCode' in blockSchema.shape.prepared.unwrap().shape;
  const supportsSpokenMath = 'spokenMath' in blockSchema.shape.prepared.unwrap().shape;
  const sceneSchema = blockSchema.shape.prepared.unwrap().shape.scene.unwrap();
  const supportsStaticImageAnnotations = sceneSupportsStaticImageAnnotations(sceneSchema);
  const sceneTypes = sceneSchema.shape.type.options;
  const relationKinds = sceneSchema.shape.relation.unwrap().shape.kind.options;
  const supportsUnlinkedFormulaSymbols =
    sceneTypes.includes('formula-spotlight') &&
    sceneSchema.shape.symbols.unwrap().element.shape.anchor.safeParse('').success;
  const prepareBlock = (
    context: StepExecutionContext<
      LessonPlaybackInput,
      PlaybackExecutionConfig,
      LessonPlaybackServices
    >,
    phase?: PlaybackPreparationPhase
  ) => {
    const args = [
      context,
      sceneTypes,
      supportsSpokenMath,
      supportsFencedCode,
      supportsUnlinkedFormulaSymbols,
      synchronizeAnimations,
      'sections' in blockSchema.shape.prepared.unwrap().shape,
      'textOnlyRanges' in blockSchema.shape.prepared.unwrap().shape,
      'conceptLayout' in sceneSchema.shape,
      relationKinds,
      useOrderedSceneSelection,
      useClosedLoopSelection,
      sceneGeometryStudioIds(sceneSchema),
      sceneSupportsBankGraphForms(sceneSchema),
      prepareStudios,
      stackStageLimit,
      requireWhiteboardValue,
    ] as const;
    if (supportsStaticImageAnnotations)
      return context.services.preparePlayback(...args, phase, useVisualBank, true);
    if (useVisualBank) return context.services.preparePlayback(...args, phase, true);
    return phase
      ? context.services.preparePlayback(...args, phase)
      : context.services.preparePlayback(...args);
  };
  const prepare = step<
    typeof LessonPlaybackPreparationInputSchema,
    typeof resultSchema,
    PlaybackExecutionConfig,
    LessonPlaybackServices
  >({
    id: synchronizeAnimations ? 'prepare-synchronized-block' : 'prepare-block',
    externalEffect: 'provider-with-postprocessing',
    inputSchema,
    outputSchema: resultSchema,
    run: context => prepareBlock(context, audioFirst ? 'audio' : undefined),
  });
  const persist = step<
    typeof resultSchema,
    typeof resultSchema,
    WorkflowExecutionDefaults,
    LessonPlaybackServices
  >({
    id: 'persist-block',
    inputSchema: resultSchema,
    outputSchema: resultSchema,
    run: async ({ input }) => input,
    commit: async context => {
      if (!audioFirst || !context.input.target.visualOnly)
        await context.services.persistPlayback(context, ...(audioFirst ? [true] : []));
    },
  });
  const prepareVisual = step<
    typeof resultSchema,
    typeof resultSchema,
    PlaybackExecutionConfig,
    LessonPlaybackServices
  >({
    id: 'prepare-visuals',
    externalEffect: 'provider-with-postprocessing',
    inputSchema: resultSchema,
    outputSchema: resultSchema,
    run: async context => {
      const result = await prepareBlock(
        { ...context, input: { ...context.input.target, visualOnly: true } },
        context.input.target.visualOnly ? 'visual' : 'visual-followup'
      );
      return context.input.target.visualOnly ? result : context.input;
    },
  });
  const persistVisual = step<
    typeof resultSchema,
    typeof resultSchema,
    WorkflowExecutionDefaults,
    LessonPlaybackServices
  >({
    id: 'persist-visuals',
    inputSchema: resultSchema,
    outputSchema: resultSchema,
    run: async ({ input }) => input,
    commit: async context => {
      if (context.input.target.visualOnly) await context.services.persistPlayback(context, true);
    },
  });
  const align = step<
    typeof resultSchema,
    typeof resultSchema,
    WorkflowExecutionDefaults,
    LessonPlaybackServices
  >({
    id: 'queue-alignment',
    inputSchema: resultSchema,
    outputSchema: resultSchema,
    run: async ({ input, services }) => {
      try {
        if (!input.target.visualOnly) await services.queueRecordingAlignment?.(input);
      } catch (error) {
        console.warn('[recording-alignment] Could not queue new recording.', error);
      }
      return input;
    },
  });
  const previousPreparationId = useOrderedSceneSelection
    ? 'prepare-lesson-playback-block-v2'
    : 'prepare-lesson-playback-block-v1';
  const closedLoopCompatibilityId = useClosedLoopSelection
    ? 'prepare-lesson-playback-block-v3'
    : previousPreparationId;
  const previousCompatibilityId = prepareStudios
    ? 'prepare-lesson-playback-block-v4'
    : closedLoopCompatibilityId;
  const combinedCompatibilityId = requireWhiteboardValue
    ? 'prepare-lesson-playback-block-v6'
    : previousCompatibilityId;
  const recordedCompatibilityId = audioFirst
    ? 'prepare-lesson-playback-block-v7'
    : combinedCompatibilityId;
  const combinedNodes = queueAlignment
    ? ([prepare, persist, align] as const)
    : ([prepare, persist] as const);
  const bankCompatibilityId = trackUnavailableBankEvaluation
    ? 'prepare-lesson-playback-block-v11'
    : playbackBankCompatibilityId(blockSchema, persistBankPanels);
  return workflow({
    id: LESSON_PLAYBACK_WORKFLOW_ID,
    compatibilityId: useVisualBank ? bankCompatibilityId : recordedCompatibilityId,
    configSchema,
    executionDefaults,
    inputSchema,
    outputSchema: resultSchema,
    events: {
      [LESSON_PROJECT_REVISION_EVENT]: {
        durability: 'durable',
        schema: ProjectRevisionEventSchema,
        schemaVersion: PROJECT_REVISION_EVENT_SCHEMA_VERSION,
      },
    },
    root: sequence({
      id: 'root',
      nodes: audioFirst
        ? ([prepare, persist, align, prepareVisual, persistVisual] as const)
        : combinedNodes,
    }),
  });
};
