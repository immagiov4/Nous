import { randomUUID } from 'node:crypto';
import {
  buildProjectAssetPlaceholder,
  type ProjectAssetRef,
  type ProjectLessonVisual,
  validateProjectAssetHtmlReferences,
} from '@shared/project/projectAsset';
import type { TransactionSql } from 'postgres';
import * as z from 'zod';

import type { ProjectAssetWriter } from '../../projects/assets/projectAsset.js';
import type {
  GenerateLessonSceneInput,
  LessonSceneOutcome,
} from '../../services/lessonScenes/lessonSceneGeneration.js';
import { inspectLessonVisualForReview } from '../../services/visuals/lessonGenerationVisualReview.js';
import type {
  GeneratedLessonVisualImage,
  GenerateEmbeddedLessonVisualImageInput,
  RenderedArtifactDraft,
  RenderResolvedLessonVisualInput,
  ReviseLessonVisualArtifactInput,
} from '../../services/visuals/lessonGenerationVisuals.js';
import {
  type LessonVisualModelConfig,
  LessonVisualModelConfigSchema,
  MAX_LESSON_VISUAL_REVIEW_ROUNDS,
} from '../../services/visuals/lessonVisualModelConfig.js';
import {
  CurrentLessonVisualContractSchemas,
  type LessonVisualContractSchemas,
  ProjectAssetRefSchema,
  type ProjectVisualSchema,
} from '../lesson/lessonGenerationWorkflowSchemas.js';
import {
  LESSON_PROJECT_REVISION_EVENT,
  PROJECT_REVISION_EVENT_SCHEMA_VERSION,
  ProjectRevisionEventSchema,
} from '../runtime/projectRevisionNotifications.js';
import { failPermanently, retryCorrective, retryOperational } from '../runtime/retryPolicy.js';
import { WorkflowExecutionDefaultsSchema } from '../shared/config.js';
import {
  continueRepeatWith,
  emit,
  fanOut,
  finishRepeat,
  repeat,
  repeatDecisionSchema,
  routeBy,
  sequence,
  step,
  workflow,
} from '../shared/definition.js';
import {
  type ProfiledLiveModels,
  ProfiledLiveModelsSchema,
  resolveLiveWorkflowModels,
} from '../shared/profiledWorkflowModels.js';
import type {
  StepExecutionContext,
  WorkflowExecutionDefaults,
  WorkflowStepExecutionIdentity,
} from '../shared/types.js';
import {
  type AnnotateBankPanel,
  approvedBankPanels,
  bankPassageDecision,
} from './courseVisualBank/consumers.js';
import type { BankEntry } from './courseVisualBank/contracts.js';

type DurableProjectVisual = z.infer<typeof ProjectVisualSchema>;

export const createLessonVisualWorkflowSchemas = (
  visualContract: LessonVisualContractSchemas,
  preserveArtifactRequest = false,
  protectTextFallbackUndo = false
) => {
  const LessonVisualWorkflowInputSchema = z.object({
    contextFingerprint: z.string().length(64),
    existingEmbeddedAssets: z.array(ProjectAssetRefSchema).optional(),
    lessonMarkdown: z.string().min(1),
    ...(visualContract.supportsStudioGeneration
      ? { studioNarration: z.string().optional(), studioLanguage: z.string().optional() }
      : {}),
    ...(visualContract.useVisualBank
      ? {
          hasSourceImage: z.boolean().optional(),
          retrySlotIndex: z.number().int().nonnegative().optional(),
        }
      : {}),
    ...(protectTextFallbackUndo
      ? { retryLayoutFingerprint: z.string().length(64).optional() }
      : {}),
    ...(preserveArtifactRequest ? { requestText: z.string().optional() } : {}),
    plan: visualContract.LessonVisualRetryPlanSchema,
    projectId: z.string().min(1),
    sectionDescription: z.string(),
    sectionId: z.string().min(1),
    sectionTitle: z.string().min(1),
    userId: z.string().min(1),
  });

  const LessonVisualAssetOwnerSchema = z.object({
    assetIds: z.array(z.string().length(64)).min(1),
    nodeInstanceId: z.string().min(1),
  });

  const resultShape = {
    assetOwners: z.array(LessonVisualAssetOwnerSchema),
    target: z.object({
      contextFingerprint: z.string().length(64),
      plan: visualContract.LessonVisualRetryPlanSchema,
      projectId: z.string().min(1),
      sectionId: z.string().min(1),
      userId: z.string().min(1),
    }),
  };
  const renderedResult = z.object({
    ...resultShape,
    visual: visualContract.ProjectLessonVisualSchema,
  });
  const textResult = z.object({
    ...resultShape,
    visual: z.null(),
    textFallback: z.object({
      slotIndex: z.number().int().nonnegative(),
      ...(protectTextFallbackUndo ? { layoutFingerprint: z.string().length(64).optional() } : {}),
      createdAt: z.string().min(1),
    }),
  });
  const LessonVisualWorkflowResultSchema = visualContract.useVisualBank
    ? z.union([renderedResult, textResult])
    : renderedResult;

  const revision = { projectRevision: z.number().int().nonnegative() };
  const LessonVisualRetryWorkflowResultSchema = visualContract.useVisualBank
    ? z.union([renderedResult.extend(revision), textResult.extend(revision)])
    : renderedResult.extend(revision);
  return {
    LessonVisualAssetOwnerSchema,
    LessonVisualRetryWorkflowResultSchema,
    LessonVisualWorkflowInputSchema,
    LessonVisualWorkflowResultSchema,
  };
};

export const LESSON_VISUAL_RETRY_WORKFLOW_ID = 'retry-lesson-visual';
export const LESSON_VISUAL_BANK_PENDING = 'lesson_visual_bank_pending';
export const LESSON_VISUAL_BANK_UNAVAILABLE = 'lesson_visual_bank_unavailable';

const {
  LessonVisualRetryWorkflowResultSchema,
  LessonVisualWorkflowInputSchema,
  LessonVisualWorkflowResultSchema,
} = createLessonVisualWorkflowSchemas(CurrentLessonVisualContractSchemas, false, true);
export { LessonVisualWorkflowInputSchema };

const LessonVisualWorkflowConfigSchema = WorkflowExecutionDefaultsSchema.extend({
  visual: LessonVisualModelConfigSchema,
});

export const ProfiledLessonVisualWorkflowConfigSchema = LessonVisualWorkflowConfigSchema.extend({
  liveModels: ProfiledLiveModelsSchema.optional(),
});

export type LessonVisualWorkflowConfig = WorkflowExecutionDefaults & {
  readonly visual: LessonVisualModelConfig;
  readonly liveModels?: ProfiledLiveModels;
};
export type LessonVisualWorkflowInput = z.infer<typeof LessonVisualWorkflowInputSchema>;
export type LessonVisualWorkflowResult = z.infer<typeof LessonVisualWorkflowResultSchema>;
export type LessonVisualRetryWorkflowResult = z.infer<typeof LessonVisualRetryWorkflowResultSchema>;

export interface LessonVisualWorkflowServices {
  readonly readReaderLessonBank?: (target: {
    userId: string;
    projectId: string;
    sectionId: string;
  }) => Promise<{ entries: BankEntry[]; pending: boolean }>;
  readonly annotateBankPanel?: AnnotateBankPanel;
  readonly assets: Pick<ProjectAssetWriter, 'stage' | 'recoverStaged'>;
  readonly finalizeRetryResult: (input: {
    execution: WorkflowStepExecutionIdentity;
    input: LessonVisualWorkflowResult;
  }) => Promise<LessonVisualRetryWorkflowResult>;
  readonly generateArtifact: (
    input: RenderResolvedLessonVisualInput
  ) => Promise<RenderedArtifactDraft | null>;
  readonly generateEmbeddedImage: (
    input: GenerateEmbeddedLessonVisualImageInput
  ) => Promise<GeneratedLessonVisualImage>;
  readonly generateRaster: (
    input: RenderResolvedLessonVisualInput
  ) => Promise<GeneratedLessonVisualImage>;
  readonly generateScene: (
    input: GenerateLessonSceneInput
  ) => Promise<LessonSceneOutcome | { kind: 'text' }>;
  readonly now: () => string;
  readonly persistRetryResult: (input: {
    execution: WorkflowStepExecutionIdentity;
    input: LessonVisualWorkflowResult;
    transaction: TransactionSql;
  }) => Promise<void>;
  readonly reviseArtifact: (
    input: ReviseLessonVisualArtifactInput
  ) => Promise<RenderedArtifactDraft | null>;
  readonly undoRetryResult: (input: {
    execution: WorkflowStepExecutionIdentity;
    idempotencyKey: string;
    input: LessonVisualWorkflowResult;
    signal: AbortSignal;
  }) => Promise<void>;
}

const ArtifactImageRequestSchema = z.object({
  alt: z.string(),
  id: z.string().min(1),
  prompt: z.string(),
});

const ArtifactDraftSchema = z.object({
  code: z.string().min(1),
  imageRequests: z.array(ArtifactImageRequestSchema),
  kind: z.enum(['html', 'mermaid', 'svg']),
});

const createArtifactWorkflowSchemas = (
  LessonVisualWorkflowInputSchema: ReturnType<
    typeof createLessonVisualWorkflowSchemas
  >['LessonVisualWorkflowInputSchema']
) => {
  const ArtifactReviewStateSchema = z.object({
    createdAt: z.string().min(1),
    draft: ArtifactDraftSchema,
    input: LessonVisualWorkflowInputSchema,
    reviewRound: z.number().int().nonnegative(),
    visualId: z.string().min(1),
  });
  const ArtifactReviewDecisionSchema = repeatDecisionSchema(ArtifactReviewStateSchema);

  const EmbeddedImageInputSchema = z.object({
    input: LessonVisualWorkflowInputSchema,
    request: ArtifactImageRequestSchema,
  });

  return { ArtifactReviewDecisionSchema, ArtifactReviewStateSchema, EmbeddedImageInputSchema };
};

const EmbeddedImageOutputSchema = z.object({
  asset: ProjectAssetRefSchema,
  id: z.string().min(1),
  nodeInstanceId: z.string().min(1),
});

const RasterDimensionsSchema = z.object({
  height: z.number().int().positive(),
  width: z.number().int().positive(),
});

const GeneratedImageProviderResultSchema = z.union([
  RasterDimensionsSchema.extend({ assetRef: ProjectAssetRefSchema }),
  // In-flight runs may still have the original provider result under this effect key.
  z.object({
    data: z.string(),
    mediaType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  }),
]);

const assetIdempotencyKey = (stepKey: string, role: string): string =>
  JSON.stringify(['lesson-visual', stepKey, role]);

const visualServiceInput = (
  config: LessonVisualWorkflowConfig,
  input: LessonVisualWorkflowInput,
  signal: AbortSignal,
  retryFeedback?: string
): RenderResolvedLessonVisualInput => ({
  config: config.visual,
  existingEmbeddedAssets: input.existingEmbeddedAssets,
  lessonMarkdown: input.lessonMarkdown,
  ...(typeof input.requestText === 'string' ? { requestText: input.requestText } : {}),
  plan: input.plan,
  ...(retryFeedback ? { retryFeedback } : {}),
  sectionDescription: input.sectionDescription,
  sectionTitle: input.sectionTitle,
  signal,
});

const assetScope = (input: {
  execution: WorkflowStepExecutionIdentity;
  role: string;
  signal: AbortSignal;
  stepInput: LessonVisualWorkflowInput;
  stepKey: string;
}) => ({
  ...input.execution,
  idempotencyKey: assetIdempotencyKey(input.stepKey, input.role),
  projectId: input.stepInput.projectId,
  signal: input.signal,
  userId: input.stepInput.userId,
});

const stageAsset = (input: {
  bytes: Uint8Array;
  execution: WorkflowStepExecutionIdentity;
  mediaType: string;
  role: string;
  services: LessonVisualWorkflowServices;
  signal: AbortSignal;
  stepInput: LessonVisualWorkflowInput;
  stepKey: string;
}): Promise<ProjectAssetRef> =>
  input.services.assets.stage({
    bytes: input.bytes,
    mediaType: input.mediaType,
    ...assetScope(input),
  });

const runDurableImageProvider = async (
  context: Pick<
    StepExecutionContext<unknown, LessonVisualWorkflowConfig, LessonVisualWorkflowServices>,
    'config' | 'diagnostics' | 'providerEffect' | 'workflowId'
  >,
  staging: Omit<Parameters<typeof stageAsset>[0], 'bytes' | 'mediaType'>,
  generate: () => Promise<GeneratedLessonVisualImage>
): Promise<ProjectAssetRef> => {
  const { diagnostics, providerEffect } = context;
  if (!providerEffect) throw new Error('Provider effect persistence is required.');
  const stage = (image: GeneratedLessonVisualImage) => {
    const upload = () => stageAsset({ ...staging, ...image });
    return diagnostics ? diagnostics.run('stage-assets', upload) : upload();
  };
  let providerCalled = false;
  let recoveredStage = false;
  const result = await providerEffect.run({
    key: 'generate-image',
    operation: async () => {
      const recovered = await staging.services.assets.recoverStaged?.(assetScope(staging));
      const { loadImage } = await import('@napi-rs/canvas');
      if (recovered) {
        recoveredStage = true;
        const dimensions = RasterDimensionsSchema.parse(await loadImage(recovered.bytes));
        return { ...dimensions, assetRef: recovered.assetRef };
      }
      if (
        context.workflowId === LESSON_VISUAL_RETRY_WORKFLOW_ID &&
        context.config.visual.image.provider === 'openai'
      ) {
        throw failPermanently({
          code: 'lesson_visual_paid_retry_disabled',
          message: 'A new paid image is unavailable for this retry.',
        });
      }
      providerCalled = true;
      const image = await generate();
      const dimensions = RasterDimensionsSchema.parse(await loadImage(image.bytes));
      staging.signal.throwIfAborted();
      const assetRef = await stage(image);
      return { ...dimensions, assetRef };
    },
    outputSchema: GeneratedImageProviderResultSchema,
  });
  const asset =
    'assetRef' in result
      ? result.assetRef
      : await stage({
          bytes: new Uint8Array(Buffer.from(result.data, 'base64')),
          mediaType: result.mediaType,
        });
  console.info('[lesson-visual] Provider image ready.', {
    ...staging.execution,
    assetId: asset.id,
    byteSize: asset.byteSize,
    hash: asset.hash,
    mediaType: asset.mediaType,
    providerCalled,
    recoveredStage,
    source: 'assetRef' in result ? 'staged-reference' : 'legacy-base64',
  });
  return asset;
};

const buildStoredVisual = (
  input: LessonVisualWorkflowInput,
  render: DurableProjectVisual,
  createdAt: string,
  visualId: string
): ProjectLessonVisual => {
  const altText = input.plan.altText?.trim();
  const anchorHeading = input.plan.anchorHeading?.trim();
  const title = input.plan.title?.trim();
  return {
    ...(altText ? { altText } : {}),
    ...(anchorHeading ? { anchorHeading } : {}),
    createdAt,
    id: visualId,
    render,
    slotId: input.plan.slotId,
    ...(title ? { title } : {}),
  } satisfies ProjectLessonVisual;
};

const buildResult = (input: {
  assetOwners: LessonVisualWorkflowResult['assetOwners'];
  createdAt: string;
  render: DurableProjectVisual;
  stepInput: LessonVisualWorkflowInput;
  visualId: string;
}): LessonVisualWorkflowResult => ({
  assetOwners: input.assetOwners,
  target: {
    contextFingerprint: input.stepInput.contextFingerprint,
    plan: input.stepInput.plan,
    projectId: input.stepInput.projectId,
    sectionId: input.stepInput.sectionId,
    userId: input.stepInput.userId,
  },
  visual: buildStoredVisual(input.stepInput, input.render, input.createdAt, input.visualId),
});

const visualId = (runId: string, slotId: string): string => `lesson-visual:${runId}:${slotId}`;

const selectVisualRoute = (visualType: string): 'artifact' | 'raster' | 'scene' => {
  if (visualType === 'illustrative_image') return 'raster';
  return visualType === 'interactive_html' ? 'artifact' : 'scene';
};

export const createLessonVisualWorkflows = <
  Config extends LessonVisualWorkflowConfig = LessonVisualWorkflowConfig,
  Services extends LessonVisualWorkflowServices = LessonVisualWorkflowServices,
>(
  executionDefaults: Config,
  configSchema: z.ZodType<Config> = LessonVisualWorkflowConfigSchema as z.ZodType<Config>,
  visualContract: LessonVisualContractSchemas = CurrentLessonVisualContractSchemas,
  preserveArtifactRequest = false,
  protectTextFallbackUndo = false
) => {
  const {
    LessonVisualRetryWorkflowResultSchema,
    LessonVisualWorkflowInputSchema,
    LessonVisualWorkflowResultSchema,
  } = createLessonVisualWorkflowSchemas(
    visualContract,
    preserveArtifactRequest,
    protectTextFallbackUndo
  );
  const { ArtifactReviewDecisionSchema, ArtifactReviewStateSchema, EmbeddedImageInputSchema } =
    createArtifactWorkflowSchemas(LessonVisualWorkflowInputSchema);
  const supportsScenes = visualContract.supportsScenes;
  const panelAlignmentSchema = z.object({
    aligned: z.boolean(),
    render: visualContract.ProjectVisualSchema.optional(),
  });

  const readHybridVisual = async (
    context: StepExecutionContext<LessonVisualWorkflowInput, Config, Services>
  ) => {
    const { input, services, signal, config, execution } = context;
    const bank =
      input.hasSourceImage === true ? undefined : await services.readReaderLessonBank?.(input);
    const entries = bank?.entries ?? [];
    const studioNarration =
      typeof input.studioNarration === 'string' ? input.studioNarration : undefined;
    const narration = studioNarration ?? input.lessonMarkdown;
    const annotateBankPanel = services.annotateBankPanel;
    if (annotateBankPanel) {
      for (const entry of approvedBankPanels(entries)) {
        const annotate = async () => {
          const alignment = await annotateBankPanel({
            target: input,
            consumerRunId: execution.runId,
            entry,
            narration,
            visualTarget: [
              input.plan.concept,
              input.plan.pedagogicalGoal,
              ...input.plan.factualRequirements,
            ].join('\n'),
            provider: config.visual.artifact.provider,
            signal,
            supportsStaticImageAnnotations: visualContract.supportsStaticImageAnnotations,
          });
          if ('unavailable' in alignment) {
            throw retryOperational({
              code: LESSON_VISUAL_BANK_UNAVAILABLE,
              message: 'The course illustration could not be checked.',
            });
          }
          if (!alignment.aligned || !alignment.scene || !visualContract.supportsImageAnnotate)
            return { aligned: alignment.aligned };
          return {
            aligned: true,
            render: visualContract.ProjectVisualSchema.parse({
              kind: 'scene',
              scene: alignment.scene,
            }),
          };
        };
        const alignment = context.providerEffect
          ? await context.providerEffect.run({
              key: `panel-alignment:${entry.briefId}:${entry.approved.asset.id}:${entry.approved.asset.hash}`,
              outputSchema: panelAlignmentSchema,
              operation: annotate,
            })
          : await annotate();
        if (alignment.aligned) {
          return {
            kind: 'panel' as const,
            render: alignment.render ?? {
              kind: 'image' as const,
              asset: entry.approved.asset,
              provenance: entry.approved.provenance,
            },
          };
        }
      }
    }
    if (bank?.pending && input.retrySlotIndex === undefined) {
      throw failPermanently({
        code: LESSON_VISUAL_BANK_PENDING,
        message: 'The course visual bank is still preparing illustrations.',
      });
    }
    const decision = bankPassageDecision(entries, [input.plan.concept, studioNarration]);
    const dropped = decision?.medium === 'none';
    const simpleFallback =
      decision?.medium === 'simple_diagram' || input.plan.complexity === 'simple';
    const decisionId = randomUUID();
    const unavailableReason = input.hasSourceImage === true ? 'source-image' : 'no-aligned-panel';
    const reason = decision?.reason ?? unavailableReason;
    console.info('[course-visual-bank] Visual fallback', {
      projectId: input.projectId,
      sectionId: input.sectionId,
      slotId: input.plan.slotId,
      runId: execution.runId,
      decisionId,
      ...(decision && { briefId: decision.briefId, suggestedMedium: decision.medium }),
      reason,
      simpleFallback,
    });
    return { kind: 'fallback' as const, simpleFallback, dropped, narration, decisionId, decision };
  };

  const finishWithoutVisual = (
    { input, services }: StepExecutionContext<LessonVisualWorkflowInput, Config, Services>,
    code?: string
  ): LessonVisualWorkflowResult => {
    if (typeof input.retrySlotIndex !== 'number') {
      throw failPermanently({
        code: code ?? 'lesson_visual_bank_text_fallback',
        message: 'This passage does not need an additional illustration.',
      });
    }
    return {
      assetOwners: [],
      target: {
        contextFingerprint: input.contextFingerprint,
        plan: input.plan,
        projectId: input.projectId,
        sectionId: input.sectionId,
        userId: input.userId,
      },
      visual: null,
      textFallback: {
        slotIndex: input.retrySlotIndex,
        ...(typeof input.retryLayoutFingerprint === 'string' && {
          layoutFingerprint: input.retryLayoutFingerprint,
        }),
        createdAt: services.now(),
      },
    };
  };

  const finishHybridPanel = (
    {
      execution,
      input,
      services,
    }: StepExecutionContext<LessonVisualWorkflowInput, Config, Services>,
    render: DurableProjectVisual
  ) =>
    buildResult({
      assetOwners: [],
      createdAt: services.now(),
      render,
      stepInput: input,
      visualId: visualId(execution.runId, input.plan.slotId),
    });

  const renderRaster = step<
    typeof LessonVisualWorkflowInputSchema,
    typeof LessonVisualWorkflowResultSchema,
    Config,
    Services
  >({
    externalEffect: 'provider-with-postprocessing',
    id: 'render-raster',
    inputSchema: LessonVisualWorkflowInputSchema,
    outputSchema: LessonVisualWorkflowResultSchema,
    run: async context => {
      const { config, execution, idempotencyKey, input, services, signal } = context;
      const asset = await runDurableImageProvider(
        context,
        { execution, role: 'image', services, signal, stepInput: input, stepKey: idempotencyKey },
        () => services.generateRaster(visualServiceInput(config, input, signal))
      );
      return buildResult({
        assetOwners: [{ assetIds: [asset.id], nodeInstanceId: execution.nodeInstanceId }],
        createdAt: services.now(),
        render: { asset, kind: 'image' },
        stepInput: input,
        visualId: visualId(execution.runId, input.plan.slotId),
      });
    },
  });

  const generateArtifact = step<
    typeof LessonVisualWorkflowInputSchema,
    typeof ArtifactReviewStateSchema,
    Config,
    Services
  >({
    externalEffect: 'provider',
    id: 'generate-artifact',
    inputSchema: LessonVisualWorkflowInputSchema,
    outputSchema: ArtifactReviewStateSchema,
    run: async ({ config, execution, input, retryFeedback, services, signal }) => {
      const draft = await services.generateArtifact(
        visualServiceInput(config, input, signal, retryFeedback)
      );
      if (!draft) {
        throw retryCorrective({
          code: 'lesson_visual_generation_incomplete',
          feedback:
            'The previous draft did not follow the visual contract. Generate a complete, valid replacement.',
          message: 'The lesson visual could not be completed.',
        });
      }
      return {
        createdAt: services.now(),
        draft,
        input,
        reviewRound: 0,
        visualId: visualId(execution.runId, input.plan.slotId),
      };
    },
  });

  const reviewArtifact = step<
    typeof ArtifactReviewStateSchema,
    typeof ArtifactReviewDecisionSchema,
    Config,
    Services
  >({
    externalEffect: 'provider',
    id: 'review-artifact',
    inputSchema: ArtifactReviewStateSchema,
    outputSchema: ArtifactReviewDecisionSchema,
    run: async ({ config, input, services, signal }) => {
      if (!config.visual.review.enabled || input.reviewRound >= config.visual.review.maxRounds) {
        return finishRepeat(input);
      }
      const review = await inspectLessonVisualForReview({ visual: input.draft });
      if (!review) return finishRepeat(input);
      const revision = await services.reviseArtifact({
        ...visualServiceInput(config, input.input, signal),
        issues: review.issues,
        ...(review.preview ? { preview: review.preview } : {}),
        visual: input.draft,
      });
      if (revision?.kind !== input.draft.kind) return finishRepeat(input);
      const revised = { ...input, draft: revision, reviewRound: input.reviewRound + 1 };
      return revised.reviewRound >= config.visual.review.maxRounds
        ? finishRepeat(revised)
        : continueRepeatWith(revised);
    },
  });

  const reviewArtifactUntilDone = repeat({
    body: reviewArtifact,
    id: 'review-artifact-until-done',
    maxIterations: MAX_LESSON_VISUAL_REVIEW_ROUNDS,
    onExhausted: state => state,
    stateSchema: ArtifactReviewStateSchema,
  });

  const renderEmbeddedImage = step<
    typeof EmbeddedImageInputSchema,
    typeof EmbeddedImageOutputSchema,
    Config,
    Services
  >({
    externalEffect: 'provider-with-postprocessing',
    id: 'render-embedded-image',
    inputSchema: EmbeddedImageInputSchema,
    outputSchema: EmbeddedImageOutputSchema,
    run: async context => {
      const { config, execution, idempotencyKey, input, services, signal } = context;
      const asset = await runDurableImageProvider(
        context,
        {
          execution,
          role: input.request.id,
          services,
          signal,
          stepInput: input.input,
          stepKey: idempotencyKey,
        },
        () =>
          services.generateEmbeddedImage({
            ...visualServiceInput(config, input.input, signal),
            request: input.request,
          })
      );
      return { asset, id: input.request.id, nodeInstanceId: execution.nodeInstanceId };
    },
  });

  const materializeArtifact = fanOut({
    failureMode: 'fail-fast',
    fanIn: (results, state): LessonVisualWorkflowResult => {
      const completed = results.map(result => {
        if (result.status === 'failed') {
          throw failPermanently({
            code: 'lesson_visual_embedded_image_failed',
            message: 'A required lesson visual image could not be completed.',
          });
        }
        return result.output;
      });
      let code = state.draft.code;
      for (const image of completed) {
        code = code
          .split(`{{GENERATED_IMAGE:${image.id}}}`)
          .join(`{{PROJECT_ASSET:${image.asset.id}}}`);
      }
      if (code.includes('{{GENERATED_IMAGE:')) {
        throw failPermanently({
          code: 'lesson_visual_asset_placeholder_invalid',
          message: 'The lesson visual contains an unresolved image placeholder.',
        });
      }
      const retainedAssets = (state.input.existingEmbeddedAssets ?? []).filter(asset =>
        code.includes(buildProjectAssetPlaceholder(asset.id))
      );
      const embeddedAssets = [...retainedAssets, ...completed.map(image => image.asset)];
      if (
        state.draft.kind === 'html' &&
        !validateProjectAssetHtmlReferences(code, embeddedAssets).valid
      ) {
        throw failPermanently({
          code: 'lesson_visual_asset_placeholder_invalid',
          message: 'The lesson visual contains an invalid project asset placeholder.',
        });
      }
      const render: DurableProjectVisual =
        state.draft.kind === 'html'
          ? { code, embeddedAssets, kind: 'html' }
          : { code, kind: state.draft.kind };
      return buildResult({
        assetOwners: completed.map(image => ({
          assetIds: [image.asset.id],
          nodeInstanceId: image.nodeInstanceId,
        })),
        createdAt: state.createdAt,
        render,
        stepInput: state.input,
        visualId: state.visualId,
      });
    },
    id: 'materialize-artifact-images',
    inputSchema: ArtifactReviewStateSchema,
    inputs: state =>
      state.draft.kind === 'html'
        ? state.draft.imageRequests.map(request => ({ input: state.input, request }))
        : [],
    itemSchema: EmbeddedImageInputSchema,
    keyBy: input => input.request.id,
    outputSchema: LessonVisualWorkflowResultSchema,
    worker: renderEmbeddedImage,
  });

  const renderArtifact = sequence({
    id: 'render-artifact',
    nodes: [generateArtifact, reviewArtifactUntilDone, materializeArtifact] as const,
  });

  const requestScene = async (
    {
      config,
      execution,
      idempotencyKey,
      input,
      retryFeedback,
      services,
      signal,
    }: StepExecutionContext<LessonVisualWorkflowInput, Config, Services>,
    bank: Extract<Awaited<ReturnType<typeof readHybridVisual>>, { kind: 'fallback' }> | undefined
  ) => {
    return services.generateScene({
      ...visualServiceInput(config, input, signal, retryFeedback),
      ...(config.liveModels ? { models: await resolveLiveWorkflowModels(config.liveModels) } : {}),
      allowedSceneRelationKinds: visualContract.sceneRelationKinds,
      allowedSceneTypes: visualContract.sceneTypes,
      allowedGeometryStudios: visualContract.allowedGeometryStudios,
      studioNarration:
        typeof input.studioNarration === 'string' ? input.studioNarration : undefined,
      studioLanguage: typeof input.studioLanguage === 'string' ? input.studioLanguage : undefined,
      studioBeatPolicy: visualContract.enginePlansStudioBeats ? 'engine' : 'authored',
      expandedStudioMechanisms: visualContract.expandedStudioMechanisms,
      supportsBankGraphForms: visualContract.supportsBankGraphForms,
      supportsConceptLayout: visualContract.supportsConceptLayout,
      useOrderedSceneSelection: visualContract.useOrderedSceneSelection,
      useClosedLoopSelection: visualContract.useClosedLoopSelection,
      stackStageLimit: visualContract.stackStageLimit,
      requireWhiteboardValue: visualContract.requireWhiteboardValue,
      ...(bank && {
        studioNarration: bank.narration,
        studioLanguage: typeof input.studioLanguage === 'string' ? input.studioLanguage : undefined,
        simpleDiagramsOnly: true,
        skipDiagram: !bank.simpleFallback,
        commonsOrTextOnly:
          !bank.simpleFallback &&
          (input.plan.visualType === 'illustrative_image' ||
            typeof input.retrySlotIndex === 'number'),
        decisionId: bank.decisionId,
        skipCommons: input.hasSourceImage === true || bank.decision?.medium === 'simple_diagram',
        allowTextFallback: true,
      }),
      ...(visualContract.supportsImageAnnotate
        ? {
            ...(visualContract.supportsStaticImageAnnotations
              ? {}
              : { supportsStaticImageAnnotations: false }),
            stageStudioImage: raster =>
              stageAsset({
                ...raster,
                execution,
                role: 'image-annotate',
                services,
                signal,
                stepInput: input,
                stepKey: idempotencyKey,
              }),
          }
        : {}),
    });
  };

  const renderScene = step<
    typeof LessonVisualWorkflowInputSchema,
    typeof LessonVisualWorkflowResultSchema,
    Config,
    Services
  >({
    externalEffect: visualContract.useVisualBank ? 'provider-with-postprocessing' : 'provider',
    id: 'render-scene',
    inputSchema: LessonVisualWorkflowInputSchema,
    outputSchema: LessonVisualWorkflowResultSchema,
    run: async context => {
      const { execution, input, services } = context;
      const bank = visualContract.useVisualBank ? await readHybridVisual(context) : undefined;
      if (bank?.kind === 'panel') return finishHybridPanel(context, bank.render);
      if (bank?.dropped) return finishWithoutVisual(context, 'lesson_visual_bank_dropped');
      const outcome = await requestScene(context, bank);
      if (outcome.kind === 'text') return finishWithoutVisual(context);
      if (outcome.kind === 'invalid') {
        throw retryCorrective({
          code: 'lesson_visual_generation_incomplete',
          ...(outcome.diagnostic ? { details: { diagnostic: outcome.diagnostic } } : {}),
          feedback: `The previous scene did not follow the catalog contract:\n- ${outcome.problems.join('\n- ')}`,
          message: 'The lesson visual could not be completed.',
        });
      }
      if (!visualContract.supportsConceptLayout && outcome.scene.conceptLayout !== undefined) {
        // Reject before the frozen output schema projects away the layout.
        throw retryCorrective({
          code: 'lesson_visual_generation_incomplete',
          feedback:
            'The resumed scene contract does not support conceptLayout. Choose an available form.',
          message: 'The lesson visual could not be completed.',
        });
      }
      const studio = outcome.scene.type === 'geometry' ? outcome.scene.geometryStudio : undefined;
      return buildResult({
        assetOwners:
          studio?.id === 'image-annotate'
            ? [{ assetIds: [studio.asset.id], nodeInstanceId: execution.nodeInstanceId }]
            : [],
        createdAt: services.now(),
        render: { kind: 'scene', scene: outcome.scene },
        stepInput: input,
        visualId: visualId(execution.runId, input.plan.slotId),
      });
    },
  });

  // Legacy definitions keep their two routes. Current ones render every abstract or quantitative
  // visual, including stored legacy SVG, chart, and Mermaid plans, as a lesson scene.
  const renderRoute = supportsScenes
    ? routeBy({
        cases: { artifact: renderArtifact, raster: renderRaster, scene: renderScene },
        id: 'route-visual-format',
        inputSchema: LessonVisualWorkflowInputSchema,
        outputSchema: LessonVisualWorkflowResultSchema,
        select: input => {
          const route = selectVisualRoute(input.plan.visualType);
          return visualContract.useVisualBank &&
            (route === 'raster' || typeof input.retrySlotIndex === 'number')
            ? 'scene'
            : route;
        },
      })
    : routeBy({
        cases: { artifact: renderArtifact, raster: renderRaster },
        id: 'route-visual-format',
        inputSchema: LessonVisualWorkflowInputSchema,
        outputSchema: LessonVisualWorkflowResultSchema,
        select: input => (input.plan.visualType === 'illustrative_image' ? 'raster' : 'artifact'),
      });

  const orderedRenderId = visualContract.useOrderedSceneSelection
    ? 'render-lesson-visual-v2'
    : 'render-lesson-visual-v1';
  const previousRenderId = visualContract.useClosedLoopSelection
    ? 'render-lesson-visual-v3'
    : orderedRenderId;
  const whiteboardRenderId = visualContract.requireWhiteboardValue
    ? 'render-lesson-visual-v4'
    : previousRenderId;
  const renderWorkflow = workflow({
    compatibilityId: visualContract.useVisualBank ? 'render-lesson-visual-v5' : whiteboardRenderId,
    configSchema,
    executionDefaults,
    id: 'render-lesson-visual',
    inputSchema: LessonVisualWorkflowInputSchema,
    outputSchema: LessonVisualWorkflowResultSchema,
    root: renderRoute,
  });

  const persistRetryResult = step<
    typeof LessonVisualWorkflowResultSchema,
    typeof LessonVisualWorkflowResultSchema,
    Config,
    Services
  >({
    commit: ({ execution, input, services, transaction }) =>
      services.persistRetryResult({ execution, input, transaction }),
    id: 'persist-retry-result',
    inputSchema: LessonVisualWorkflowResultSchema,
    outputSchema: LessonVisualWorkflowResultSchema,
    run: async ({ input }) => input,
    undo: ({ execution, idempotencyKey, input, services, signal }) =>
      services.undoRetryResult({ execution, idempotencyKey, input, signal }),
  });

  const finalizeRetryResult = step<
    typeof LessonVisualWorkflowResultSchema,
    typeof LessonVisualRetryWorkflowResultSchema,
    Config,
    Services
  >({
    id: 'finalize-retry-result',
    inputSchema: LessonVisualWorkflowResultSchema,
    outputSchema: LessonVisualRetryWorkflowResultSchema,
    run: ({ execution, input, services }) => services.finalizeRetryResult({ execution, input }),
  });

  const publishProjectRevision = emit({
    event: LESSON_PROJECT_REVISION_EVENT,
    id: 'publish-project-revision',
    inputSchema: LessonVisualRetryWorkflowResultSchema,
    payload: result =>
      ProjectRevisionEventSchema.parse({
        projectId: result.target.projectId,
        revision: result.projectRevision,
      }),
  });

  const retryWorkflow = workflow({
    compatibilityId: 'retry-lesson-visual-v1',
    configSchema,
    executionDefaults,
    events: {
      [LESSON_PROJECT_REVISION_EVENT]: {
        durability: 'durable',
        schema: ProjectRevisionEventSchema,
        schemaVersion: PROJECT_REVISION_EVENT_SCHEMA_VERSION,
      },
    },
    id: LESSON_VISUAL_RETRY_WORKFLOW_ID,
    inputSchema: LessonVisualWorkflowInputSchema,
    outputSchema: LessonVisualRetryWorkflowResultSchema,
    root: sequence({
      id: 'root',
      nodes: [
        renderWorkflow,
        persistRetryResult,
        finalizeRetryResult,
        publishProjectRevision,
      ] as const,
    }),
  });

  return Object.freeze({ render: renderWorkflow, retry: retryWorkflow });
};
