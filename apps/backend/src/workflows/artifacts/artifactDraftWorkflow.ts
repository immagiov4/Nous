import { ARTIFACT_DRAFT_SLOT_ID } from '@shared/lesson/artifactDraftWorkflowContract';
import * as z from 'zod';
import type { ProjectAssetWriter } from '../../projects/assets/projectAsset.js';
import {
  isInvalidLessonVisualStructuredOutput,
  type LessonVisualRetryPlan,
  type PlanLessonArtifactDraftInput,
} from '../../services/visuals/lessonGenerationVisuals.js';
import {
  type LessonVisualModelConfig,
  LessonVisualModelConfigSchema,
} from '../../services/visuals/lessonVisualModelConfig.js';
import {
  CurrentLessonVisualContractSchemas,
  type LessonVisualContractSchemas,
  toLegacyLessonVisualTypes,
} from '../lesson/lessonGenerationWorkflowSchemas.js';
import { retryCorrective, runWorkflowStage } from '../runtime/retryPolicy.js';
import { WorkflowExecutionDefaultsSchema } from '../shared/config.js';
import { routeBy, sequence, step, workflow } from '../shared/definition.js';
import {
  type ProfiledLiveModels,
  ProfiledLiveModelsSchema,
} from '../shared/profiledWorkflowModels.js';
import type { WorkflowExecutionDefaults } from '../shared/types.js';
import { buildLessonVisualContextFingerprint } from '../visuals/lessonVisualContext.js';
import {
  createLessonVisualWorkflowSchemas,
  createLessonVisualWorkflows,
  type LessonVisualWorkflowServices,
} from '../visuals/lessonVisualWorkflow.js';

export { ARTIFACT_DRAFT_SLOT_ID };

export const ARTIFACT_DRAFT_WORKFLOW_ID = 'lesson-artifact-draft';

const ArtifactDraftWorkflowConfigSchema = WorkflowExecutionDefaultsSchema.extend({
  visual: LessonVisualModelConfigSchema,
});

export const ProfiledArtifactDraftWorkflowConfigSchema = ArtifactDraftWorkflowConfigSchema.extend({
  liveModels: ProfiledLiveModelsSchema.optional(),
});

export type ArtifactDraftWorkflowConfig = WorkflowExecutionDefaults & {
  readonly visual: LessonVisualModelConfig;
  readonly liveModels?: ProfiledLiveModels;
};
export type ArtifactDraftWorkflowInput = z.infer<typeof ArtifactDraftWorkflowInputSchema>;

type ArtifactDraftAssets = LessonVisualWorkflowServices['assets'] &
  Pick<ProjectAssetWriter, 'adoptNodeAssets'>;

export type ArtifactDraftWorkflowServices = Omit<LessonVisualWorkflowServices, 'assets'> & {
  readonly assets: ArtifactDraftAssets;
  readonly planArtifactDraft: (
    input: PlanLessonArtifactDraftInput
  ) => Promise<LessonVisualRetryPlan | null>;
};

const NoArtifactDraftSchema = z.object({
  kind: z.literal('none'),
  projectId: z.string().min(1),
  sectionId: z.string().min(1),
  userId: z.string().min(1),
});

// Stored visuals and plans follow the visual contract, so historical definitions keep the legacy one.
const createArtifactDraftWorkflowSchemas = (
  visualContract: LessonVisualContractSchemas,
  preserveArtifactRequest = true
) => {
  const { ProjectLessonVisualSchema } = visualContract;
  const { LessonVisualWorkflowInputSchema, LessonVisualWorkflowResultSchema } =
    createLessonVisualWorkflowSchemas(visualContract, preserveArtifactRequest);
  const ArtifactDraftWorkflowInputSchema = z.object({
    generationNotes: z.string().optional(),
    lessonMarkdown: z.string().min(1),
    projectId: z.string().min(1),
    requestText: z.string().min(1),
    requestedVisualKind: z
      .enum(
        visualContract.supportsScenes
          ? ['html', 'image', 'mermaid', 'scene', 'svg']
          : ['html', 'image', 'mermaid', 'svg']
      )
      .optional(),
    sectionDescription: z.string(),
    sectionId: z.string().min(1),
    sectionTitle: z.string().min(1),
    sourceVisual: ProjectLessonVisualSchema.optional(),
    userId: z.string().min(1),
  });

  const ArtifactDraftWorkflowResultSchema = z.object({
    visual: ProjectLessonVisualSchema.nullable(),
  });

  const RenderArtifactDraftSchema = LessonVisualWorkflowInputSchema.extend({
    kind: z.literal('render'),
  });

  const ArtifactDraftPlanStateSchema = z.discriminatedUnion('kind', [
    NoArtifactDraftSchema,
    RenderArtifactDraftSchema,
  ]);

  const ArtifactDraftRenderStateSchema = z.union([
    NoArtifactDraftSchema,
    LessonVisualWorkflowResultSchema,
  ]);

  return {
    ArtifactDraftPlanStateSchema,
    ArtifactDraftRenderStateSchema,
    ArtifactDraftWorkflowInputSchema,
    ArtifactDraftWorkflowResultSchema,
  };
};

const {
  ArtifactDraftPlanStateSchema,
  ArtifactDraftWorkflowInputSchema,
  ArtifactDraftWorkflowResultSchema,
} = createArtifactDraftWorkflowSchemas(CurrentLessonVisualContractSchemas);
export { ArtifactDraftWorkflowInputSchema, ArtifactDraftWorkflowResultSchema };

type ArtifactDraftPlanState = z.infer<typeof ArtifactDraftPlanStateSchema>;

const explicitRasterPlan = (input: ArtifactDraftWorkflowInput): LessonVisualRetryPlan => {
  const subject = input.requestText.trim();
  const altText = input.sectionDescription.trim() || input.sectionTitle;
  return {
    altText,
    complexity: 'simple',
    concept: subject,
    coverage: 'complete_synthesis',
    coverageRationale: 'The user explicitly requested the visual format.',
    factualRequirements: [],
    interactionLevel: 'none',
    pedagogicalGoal: 'Build a concrete visual reference.',
    reason: 'The visual type was explicitly requested.',
    requiresDepiction: true,
    slotId: ARTIFACT_DRAFT_SLOT_ID,
    title: input.sectionTitle,
    visualDirection: '',
    visualType: 'illustrative_image',
  };
};

const planWithModel = async (
  input: ArtifactDraftWorkflowInput,
  config: ArtifactDraftWorkflowConfig,
  services: ArtifactDraftWorkflowServices,
  signal: AbortSignal,
  options: { preserveArtifactRequest: boolean; retryFeedback: string }
): Promise<LessonVisualRetryPlan | null> => {
  return runWorkflowStage({
    failure: {
      code: 'artifact_draft_planning_failed',
      message: 'The artifact draft could not be planned.',
    },
    operation: async () => {
      try {
        return await services.planArtifactDraft({
          config: config.visual,
          generationNotes: input.generationNotes,
          lessonMarkdown: input.lessonMarkdown,
          ...(options.preserveArtifactRequest ? { requestText: input.requestText } : {}),
          requestedVisualKind: input.requestedVisualKind,
          retryFeedback: options.retryFeedback,
          sectionDescription: input.sectionDescription,
          sectionTitle: input.sectionTitle,
          signal,
          slotId: ARTIFACT_DRAFT_SLOT_ID,
        });
      } catch (error) {
        if (isInvalidLessonVisualStructuredOutput(error)) {
          throw retryCorrective({
            code: 'artifact_draft_plan_invalid',
            feedback: 'Return one valid visual plan that exactly matches the requested schema.',
            message: 'The artifact draft planner returned invalid structured output.',
          });
        }
        throw error;
      }
    },
    signal,
  });
};

const renderState = (
  input: ArtifactDraftWorkflowInput,
  plan: LessonVisualRetryPlan
): Extract<ArtifactDraftPlanState, { kind: 'render' }> => ({
  contextFingerprint: buildLessonVisualContextFingerprint(input),
  ...(input.sourceVisual?.render.kind === 'html'
    ? { existingEmbeddedAssets: [...input.sourceVisual.render.embeddedAssets] }
    : {}),
  kind: 'render',
  lessonMarkdown: input.lessonMarkdown,
  requestText: input.requestText,
  plan,
  projectId: input.projectId,
  sectionDescription: input.sectionDescription,
  sectionId: input.sectionId,
  sectionTitle: input.sectionTitle,
  userId: input.userId,
});

export const createArtifactDraftWorkflow = (
  executionDefaults: ArtifactDraftWorkflowConfig,
  visualContract: LessonVisualContractSchemas = CurrentLessonVisualContractSchemas,
  configSchema: z.ZodType<ArtifactDraftWorkflowConfig> = ArtifactDraftWorkflowConfigSchema,
  preserveArtifactRequest = true
) => {
  const {
    ArtifactDraftPlanStateSchema,
    ArtifactDraftRenderStateSchema,
    ArtifactDraftWorkflowInputSchema,
    ArtifactDraftWorkflowResultSchema,
  } = createArtifactDraftWorkflowSchemas(visualContract, preserveArtifactRequest);
  const { LessonVisualWorkflowInputSchema, LessonVisualWorkflowResultSchema } =
    createLessonVisualWorkflowSchemas(visualContract, preserveArtifactRequest);
  const visualWorkflow = createLessonVisualWorkflows<
    ArtifactDraftWorkflowConfig,
    ArtifactDraftWorkflowServices
  >(executionDefaults, configSchema, visualContract, preserveArtifactRequest).render;

  const planArtifactDraft = step<
    typeof ArtifactDraftWorkflowInputSchema,
    typeof ArtifactDraftPlanStateSchema,
    ArtifactDraftWorkflowConfig,
    ArtifactDraftWorkflowServices
  >({
    externalEffect: 'provider',
    id: 'plan-artifact-draft',
    inputSchema: ArtifactDraftWorkflowInputSchema,
    outputSchema: ArtifactDraftPlanStateSchema,
    run: async ({ config, input, retryFeedback, services, signal }) => {
      const plan =
        input.requestedVisualKind === 'image'
          ? explicitRasterPlan(input)
          : await planWithModel(input, config, services, signal, {
              preserveArtifactRequest,
              retryFeedback,
            });
      if (!plan) {
        return {
          kind: 'none',
          projectId: input.projectId,
          sectionId: input.sectionId,
          userId: input.userId,
        } as const;
      }
      // Pre-scene definitions keep their legacy plan contract (see toLegacyLessonVisualTypes).
      return renderState(
        input,
        visualContract.supportsScenes ? plan : toLegacyLessonVisualTypes(plan)
      );
    },
  });

  const returnNoArtifact = step<
    typeof ArtifactDraftPlanStateSchema,
    typeof ArtifactDraftRenderStateSchema,
    ArtifactDraftWorkflowConfig,
    ArtifactDraftWorkflowServices
  >({
    id: 'return-no-artifact-draft',
    inputSchema: ArtifactDraftPlanStateSchema,
    outputSchema: ArtifactDraftRenderStateSchema,
    run: async ({ input }) => {
      if (input.kind !== 'none') throw new TypeError('Expected an empty artifact draft plan.');
      return input;
    },
  });

  const requireRenderInput = step<
    typeof ArtifactDraftPlanStateSchema,
    typeof LessonVisualWorkflowInputSchema,
    ArtifactDraftWorkflowConfig,
    ArtifactDraftWorkflowServices
  >({
    id: 'require-artifact-render-input',
    inputSchema: ArtifactDraftPlanStateSchema,
    outputSchema: LessonVisualWorkflowInputSchema,
    run: async ({ input }) => {
      if (input.kind !== 'render') throw new TypeError('Expected an artifact render plan.');
      return input;
    },
  });

  const returnRenderedArtifact = step<
    typeof LessonVisualWorkflowResultSchema,
    typeof ArtifactDraftRenderStateSchema,
    ArtifactDraftWorkflowConfig,
    ArtifactDraftWorkflowServices
  >({
    id: 'return-rendered-artifact-draft',
    inputSchema: LessonVisualWorkflowResultSchema,
    outputSchema: ArtifactDraftRenderStateSchema,
    run: async ({ input }) => {
      if (!input.visual) throw new TypeError('An artifact render must contain a visual.');
      return { ...input, visual: input.visual };
    },
  });

  const renderArtifactDraft = sequence({
    id: 'render-artifact-draft',
    nodes: [requireRenderInput, visualWorkflow, returnRenderedArtifact] as const,
  });

  const chooseArtifactDraft = routeBy({
    cases: { none: returnNoArtifact, render: renderArtifactDraft },
    id: 'route-artifact-draft',
    inputSchema: ArtifactDraftPlanStateSchema,
    outputSchema: ArtifactDraftRenderStateSchema,
    select: (state: ArtifactDraftPlanState) => state.kind,
  });

  const adoptArtifactDraftAssets = step<
    typeof ArtifactDraftRenderStateSchema,
    typeof ArtifactDraftWorkflowResultSchema,
    ArtifactDraftWorkflowConfig,
    ArtifactDraftWorkflowServices
  >({
    commit: async ({ execution, input, services, transaction }) => {
      if (!('visual' in input)) return;
      for (const owner of input.assetOwners) {
        await services.assets.adoptNodeAssets(transaction, {
          assetIds: owner.assetIds,
          nodeInstanceId: owner.nodeInstanceId,
          projectId: input.target.projectId,
          runId: execution.runId,
          userId: input.target.userId,
        });
      }
    },
    id: 'adopt-artifact-draft-assets',
    inputSchema: ArtifactDraftRenderStateSchema,
    outputSchema: ArtifactDraftWorkflowResultSchema,
    run: async ({ input }) => ({ visual: 'visual' in input ? input.visual : null }),
  });

  return workflow({
    compatibilityId: preserveArtifactRequest
      ? 'lesson-artifact-draft-v2'
      : 'lesson-artifact-draft-v1',
    configSchema,
    executionDefaults,
    id: ARTIFACT_DRAFT_WORKFLOW_ID,
    inputSchema: ArtifactDraftWorkflowInputSchema,
    outputSchema: ArtifactDraftWorkflowResultSchema,
    root: sequence({
      id: 'artifact-draft-flow',
      nodes: [planArtifactDraft, chooseArtifactDraft, adoptArtifactDraftAssets] as const,
    }),
  });
};

// Rebuild historical checkpoints without adding request provenance to their durable shape.
export const createPreviousArtifactDraftWorkflow = (
  executionDefaults: ArtifactDraftWorkflowConfig,
  visualContract: LessonVisualContractSchemas = CurrentLessonVisualContractSchemas,
  configSchema: z.ZodType<ArtifactDraftWorkflowConfig> = ArtifactDraftWorkflowConfigSchema
) => createArtifactDraftWorkflow(executionDefaults, visualContract, configSchema, false);
