import { ImageProvenanceSchema } from '@shared/lesson/imageProvenance';
import {
  LEGACY_LESSON_VISUAL_TYPES,
  LESSON_VISUAL_TYPES,
} from '@shared/lesson/lessonGenerationPolicy';
import { LESSON_INSTRUCTION_PACK_IDS } from '@shared/lesson/lessonInstructionPacks';
import { GraphSpecSchema, PreBankGraphSpecSchema } from '@shared/lessonStudios/graphSpec';
import { rewritePdfImagePlaceholders } from '@shared/pdf/pdfImagePlaceholder';
import {
  LessonSceneSchema,
  PlaybackRangeSchema,
  ProjectAssetRefSchema,
} from '@shared/playback/lessonPlaybackSchema';
import {
  sceneGeometryStudioIds,
  sceneSupportsBankGraphForms,
  sceneSupportsStaticImageAnnotations,
} from '@shared/playback/lessonSceneRegistry';
import type { ProjectLessonVisual } from '@shared/project/projectAsset';
import * as z from 'zod';

import {
  PreviousYouTubeCandidateDecisionSchema,
  YouTubeCandidateDecisionSchema,
} from '../../services/lesson-generation/lessonResearchContract.js';
import { isRecord } from '../../utils/validation.js';

export { ProjectAssetRefSchema } from '@shared/playback/lessonPlaybackSchema';

export {
  LessonResearchSummarySchema,
  PreviousLessonResearchSummarySchema,
} from '../../services/lesson-generation/lessonResearchContract.js';

const SHA256_HEX_LENGTH = 64;
export const Sha256HexSchema = z.string().length(SHA256_HEX_LENGTH);
export const LessonIdentifierSchema = z.string().min(1);
const TimestampSchema = z.string().min(1);
const PlaybackSourcePositionSchema = z.object({
  sourceBlockIndex: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
});
const PlaybackPassageSchema = z.object({
  key: Sha256HexSchema,
  range: PlaybackRangeSchema.optional(),
  sourceRange: z
    .object({ start: PlaybackSourcePositionSchema, end: PlaybackSourcePositionSchema })
    .optional(),
});

const TranscriptRangeSchema = z.object({
  endSeconds: z.number().nonnegative(),
  startSeconds: z.number().nonnegative(),
});

const YouTubeTranscriptSegmentSchema = TranscriptRangeSchema.extend({
  text: z.string(),
});

export const ResearchSourceSchema = z.object({
  chunkIds: z.array(LessonIdentifierSchema).optional(),
  note: z.string().optional(),
  pageEnd: z.number().int().positive().optional(),
  pageStart: z.number().int().positive().optional(),
  sourceId: LessonIdentifierSchema.optional(),
  title: LessonIdentifierSchema,
  url: LessonIdentifierSchema.optional(),
  videoClip: TranscriptRangeSchema.optional(),
  youtubeTranscript: z
    .object({
      segments: z.array(YouTubeTranscriptSegmentSchema).min(1),
    })
    .optional(),
});

const YouTubeVideoEvidenceSchema = z.object({
  commentCount: z.number().int().nonnegative().optional(),
  likeCount: z.number().int().nonnegative().optional(),
  segments: z.array(YouTubeTranscriptSegmentSchema),
  title: LessonIdentifierSchema,
  url: LessonIdentifierSchema,
  viewCount: z.number().int().nonnegative().optional(),
});

export const YouTubeResearchOutcomeSchema = z.object({
  context: z.string(),
  discoveredVideoCount: z.number().int().nonnegative(),
  rationale: z.string(),
  videoCandidates: z.array(YouTubeVideoEvidenceSchema),
});

const createLessonResearchDossierSchema = (
  candidateDecisionSchema: typeof YouTubeCandidateDecisionSchema
) =>
  z.object({
    avoidOversimplifying: z.array(z.string()).optional(),
    controversies: z.array(z.string()).optional(),
    difficultSteps: z.array(z.string()).optional(),
    factualSummary: z.string().optional(),
    generatedAt: TimestampSchema.optional(),
    keyExamples: z.array(z.string()).optional(),
    recentDevelopments: z.array(z.string()).optional(),
    sectionId: LessonIdentifierSchema,
    sources: z.array(ResearchSourceSchema),
    title: LessonIdentifierSchema,
    youtubeResearch: z
      .object({
        candidateDecisions: z.array(candidateDecisionSchema),
        outcome: z.enum(['completed', 'failed']),
        rationale: z.string(),
      })
      .optional(),
  });

export const PreviousEvidenceLessonResearchDossierSchema = createLessonResearchDossierSchema(
  YouTubeCandidateDecisionSchema
);

export const LessonResearchDossierSchema = PreviousEvidenceLessonResearchDossierSchema.extend({
  evidencePacketJson: z.string().optional(),
});

export const PreviousLessonResearchDossierSchema = createLessonResearchDossierSchema(
  PreviousYouTubeCandidateDecisionSchema
);

const LessonPdfImageMetadataPrefixShape = {
  asset: ProjectAssetRefSchema,
  caption: z.string().optional(),
  id: LessonIdentifierSchema,
  intrinsicHeight: z.number().int().positive().optional(),
  intrinsicWidth: z.number().int().positive().optional(),
  pageNumber: z.number().int().positive().optional(),
};
const LessonPdfImageMetadataSuffixShape = {
  sourceId: LessonIdentifierSchema.optional(),
  sourceOrder: z.number().int().nonnegative(),
  textAfter: z.string(),
  textBefore: z.string(),
  textCurrent: z.string().optional(),
};

export const LessonPdfImageMetadataSchema = z.object({
  ...LessonPdfImageMetadataPrefixShape,
  sourceHash: Sha256HexSchema.optional(),
  ...LessonPdfImageMetadataSuffixShape,
});
export const PreviousLessonPdfImageMetadataSchema = z.object({
  ...LessonPdfImageMetadataPrefixShape,
  ...LessonPdfImageMetadataSuffixShape,
});

const LessonImageCandidateSchema = z.object({
  caption: z.string().optional(),
  id: LessonIdentifierSchema,
  intrinsicHeight: z.number().int().positive().optional(),
  intrinsicWidth: z.number().int().positive().optional(),
  pageNumber: z.number().int().positive().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  sourceOrder: z.number().int().nonnegative(),
  textAfter: z.string().optional(),
  textBefore: z.string().optional(),
  textCurrent: z.string().optional(),
  visibleLabel: LessonIdentifierSchema,
});

export const LessonPdfImageReferenceSchema = z.object({
  alt: z.string(),
  anchorHeading: z.string().optional(),
  assetId: LessonIdentifierSchema,
  caption: z.string().optional(),
});

const LessonDraftImageReferenceSchema = z.object({
  alt: z.string(),
  anchorHeading: z.string(),
  assetId: LessonIdentifierSchema,
  caption: z.string(),
});

export const PreviousLessonQuizSchema = z.object({
  correctIndex: z.number().int().nonnegative().max(3),
  exerciseType: LessonIdentifierSchema,
  options: z.array(z.string()).length(4),
  question: LessonIdentifierSchema,
});

export const LessonQuizSchema = PreviousLessonQuizSchema.extend({
  explanation: z.string().optional(),
});

const MarkdownBlockSchema = z.object({
  markdown: z.string(),
  type: z.literal('markdown'),
});

const InlineQuizBlockSchema = z.object({
  quiz: LessonQuizSchema,
  type: z.literal('inline-quiz'),
});

const PreviousInlineQuizBlockSchema = z.object({
  ...InlineQuizBlockSchema.shape,
  quiz: PreviousLessonQuizSchema,
});

const YouTubeClipsBlockSchema = z.object({
  clips: z.array(
    z.object({
      endSeconds: z.number().nonnegative(),
      sourceIndex: z.number().int().nonnegative(),
      startSeconds: z.number().nonnegative(),
      title: z.string(),
    })
  ),
  type: z.literal('youtube-clips'),
});

const GeneratedVisualSlotSchema = z.object({
  slotId: LessonIdentifierSchema,
  type: z.literal('generated-visual'),
});

const LessonDraftBlockSchema = z.union([
  MarkdownBlockSchema,
  InlineQuizBlockSchema,
  YouTubeClipsBlockSchema,
  GeneratedVisualSlotSchema,
]);

export const LessonLearningAidSchema = z.object({
  anchorHeading: LessonIdentifierSchema.optional(),
  content: LessonIdentifierSchema,
  id: LessonIdentifierSchema,
  kind: z.enum(['analogy', 'definition', 'formula', 'symbol']),
  title: LessonIdentifierSchema,
});

const GeneratedVisualResultBlockSchema = z.object({
  slotId: LessonIdentifierSchema,
  type: z.literal('generated-visual'),
  visualId: LessonIdentifierSchema,
});

/**
 * Builds every durable schema that carries a visual plan or a stored visual. Historical workflow
 * definitions use the legacy contract (pre-scene types and kinds) so their definition hashes stay
 * identical; current definitions accept lesson scenes.
 */
const createLessonVisualContractSchemas = ({
  includeScene,
  visualTypes,
  sceneSchema = LessonSceneSchema,
  useOrderedSceneSelection = false,
  useClosedLoopSelection = false,
  stackStageLimit,
  requireWhiteboardValue = false,
  useVisualBank = false,
  preservePlaybackPassage = false,
}: {
  includeScene: boolean;
  visualTypes: readonly [string, ...string[]];
  sceneSchema?: typeof LessonSceneSchema;
  useOrderedSceneSelection?: boolean;
  useClosedLoopSelection?: boolean;
  stackStageLimit?: number;
  requireWhiteboardValue?: boolean;
  useVisualBank?: boolean;
  preservePlaybackPassage?: boolean;
}) => {
  const LessonVisualPlanSchema = z.object({
    altText: z.string(),
    anchorHeading: z.string(),
    complexity: z.enum(['complex', 'moderate', 'simple']),
    concept: LessonIdentifierSchema,
    coverage: z.enum(['all_elements', 'complete_synthesis', 'none', 'single_complex']),
    coverageRationale: z.string(),
    factualRequirements: z.array(z.string()),
    interactionLevel: z.enum(['high', 'low', 'none']),
    pedagogicalGoal: z.string(),
    reason: z.string(),
    requiresDepiction: z.boolean(),
    slotId: LessonIdentifierSchema,
    title: z.string(),
    visualDirection: z.string(),
    visualType: z.enum(visualTypes as typeof LESSON_VISUAL_TYPES),
  });

  const LessonVisualRetryPlanSchema = LessonVisualPlanSchema.extend({
    altText: z.string().optional(),
    anchorHeading: z.string().optional(),
    title: z.string().optional(),
  });

  const LessonContentDraftSchema = z.object({
    contentBlocks: z.array(LessonDraftBlockSchema),
    generatedVisuals: z.array(LessonVisualPlanSchema),
    imageRefs: z.array(LessonDraftImageReferenceSchema),
  });

  const PreviousLessonContentDraftSchema = z.object({
    ...LessonContentDraftSchema.shape,
    contentBlocks: z.array(
      z.union([
        MarkdownBlockSchema,
        PreviousInlineQuizBlockSchema,
        YouTubeClipsBlockSchema,
        GeneratedVisualSlotSchema,
      ])
    ),
  });

  const RasterVisualSchema = z.object({ asset: ProjectAssetRefSchema, kind: z.literal('image') });
  const legacyProjectVisualMembers = [
    useVisualBank
      ? RasterVisualSchema.extend({ provenance: ImageProvenanceSchema.optional() })
      : RasterVisualSchema,
    z.object({
      code: LessonIdentifierSchema,
      embeddedAssets: z.array(ProjectAssetRefSchema),
      kind: z.literal('html'),
    }),
    z.object({ code: LessonIdentifierSchema, kind: z.literal('svg') }),
    z.object({ code: LessonIdentifierSchema, kind: z.literal('mermaid') }),
  ] as const;
  const sceneProjectVisualMember = z.object({ kind: z.literal('scene'), scene: sceneSchema });
  const ProjectVisualSchema = includeScene
    ? z.union([...legacyProjectVisualMembers, sceneProjectVisualMember])
    : (z.union(legacyProjectVisualMembers) as unknown as z.ZodUnion<
        [...typeof legacyProjectVisualMembers, typeof sceneProjectVisualMember]
      >);

  const baseProjectLessonVisualSchema = z.object({
    altText: LessonIdentifierSchema.optional(),
    anchorHeading: LessonIdentifierSchema.optional(),
    createdAt: TimestampSchema,
    id: LessonIdentifierSchema,
    render: ProjectVisualSchema,
    slotId: LessonIdentifierSchema,
    title: LessonIdentifierSchema.optional(),
  });

  const ProjectLessonVisualSchema: z.ZodType<ProjectLessonVisual> = preservePlaybackPassage
    ? baseProjectLessonVisualSchema.extend({ playbackPassage: PlaybackPassageSchema.optional() })
    : baseProjectLessonVisualSchema;

  const GeneratedVisualRetryBlockSchema = z.object({
    retryPlan: LessonVisualRetryPlanSchema,
    slotId: LessonIdentifierSchema,
    type: z.literal('generated-visual'),
  });

  const LessonResultBlockSchema = z.union([
    MarkdownBlockSchema,
    InlineQuizBlockSchema,
    YouTubeClipsBlockSchema,
    GeneratedVisualResultBlockSchema,
    GeneratedVisualRetryBlockSchema,
  ]);

  const PreviousLessonResultBlockSchema = z.union([
    MarkdownBlockSchema,
    PreviousInlineQuizBlockSchema,
    YouTubeClipsBlockSchema,
    GeneratedVisualResultBlockSchema,
    GeneratedVisualRetryBlockSchema,
  ]);

  const LessonVisualPlanningPlanSchema = z.object({
    anchorExcerpt: z.string().nullable().optional(),
    anchorHeading: z.string().nullable(),
    concept: LessonIdentifierSchema,
    pedagogicalGoal: z.string(),
    reason: z.string(),
    visualType: z.enum(visualTypes as typeof LESSON_VISUAL_TYPES),
  });

  const LessonVisualPlanningPassSchema = z.object({
    outcome: z.enum(['failed', 'none', 'visuals']),
    plans: z.array(LessonVisualPlanningPlanSchema),
    rationale: z.string(),
  });

  const LessonVisualPlanningDecisionSchema = z.object({
    initial: LessonVisualPlanningPassSchema,
    reviewed: LessonVisualPlanningPassSchema,
    reviewedAt: TimestampSchema,
  });

  const allowedGeometryStudios = includeScene ? sceneGeometryStudioIds(sceneSchema) : [];
  return {
    LessonContentDraftSchema,
    LessonResultBlockSchema,
    LessonVisualPlanningDecisionSchema,
    LessonVisualRetryPlanSchema,
    PreviousLessonContentDraftSchema,
    PreviousLessonResultBlockSchema,
    ProjectLessonVisualSchema,
    ProjectVisualSchema,
    sceneRelationKinds: sceneSchema.shape.relation.unwrap().shape.kind.options,
    sceneTypes: sceneSchema.shape.type.options,
    supportsStudioGeneration: includeScene && sceneSchema.shape.type.options.includes('algorithm'),
    enginePlansStudioBeats: Boolean(sceneSchema.shape.studioCues?.unwrap().element.shape.targets),
    expandedStudioMechanisms: Boolean(
      sceneSchema.shape.geometryStudio
        ?.unwrap()
        .options.some(
          option =>
            option.shape.spec === GraphSpecSchema || option.shape.spec === PreBankGraphSpecSchema
        )
    ),
    supportsBankGraphForms: sceneSupportsBankGraphForms(sceneSchema),
    allowedGeometryStudios,
    supportsImageAnnotate: allowedGeometryStudios.includes('image-annotate'),
    supportsStaticImageAnnotations:
      includeScene && sceneSupportsStaticImageAnnotations(sceneSchema),
    supportsConceptLayout: 'conceptLayout' in sceneSchema.shape,
    useOrderedSceneSelection,
    useClosedLoopSelection,
    stackStageLimit,
    requireWhiteboardValue,
    useVisualBank,
    supportsScenes: includeScene,
  };
};

export type LessonVisualContractSchemas = ReturnType<typeof createLessonVisualContractSchemas>;

export const LegacyLessonVisualContractSchemas = createLessonVisualContractSchemas({
  includeScene: false,
  visualTypes: LEGACY_LESSON_VISUAL_TYPES,
});

const isStoredSceneVisual = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  (value as { render?: { kind?: unknown } }).render?.kind === 'scene';

/** Drops stored scene visuals and the content blocks that place them. */
const withoutStoredScenes = (value: Record<string, unknown>): Record<string, unknown> => {
  const visuals = value.generatedVisuals;
  if (!Array.isArray(visuals) || !visuals.some(isStoredSceneVisual)) return value;
  const removedSlots = new Set(
    visuals.filter(isStoredSceneVisual).map(visual => (visual as { slotId: unknown }).slotId)
  );
  const blocks = value.contentBlocks;
  return {
    ...value,
    ...(Array.isArray(blocks)
      ? {
          contentBlocks: blocks.filter(
            block =>
              (block as { type?: unknown }).type !== 'generated-visual' ||
              !removedSlots.has((block as { slotId?: unknown }).slotId)
          ),
        }
      : {}),
    generatedVisuals: visuals.filter(visual => !isStoredSceneVisual(visual)),
  };
};

/**
 * Historical definitions reject `lesson_scene`, which shared planning services now produce. Runs
 * resumed on those definitions map it to the pre-scene abstract type and keep their old pipeline.
 * Stored scene visuals have no legacy form: a resumed run that reads a section already completed
 * by a current run omits them, and the content blocks that place them, from its result, as the
 * completed-lesson readback already omits entries its schema cannot parse. The persisted section
 * is unchanged.
 */
export const toLegacyLessonVisualTypes = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map(toLegacyLessonVisualTypes) as T;
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(withoutStoredScenes(value as Record<string, unknown>)).map(([key, entry]) => [
      key,
      key === 'visualType' && entry === 'lesson_scene'
        ? 'structural_svg'
        : toLegacyLessonVisualTypes(entry),
    ])
  ) as T;
};

export const createSceneLessonVisualContractSchemas = (
  sceneSchema = LessonSceneSchema,
  useOrderedSceneSelection = false,
  useClosedLoopSelection = false,
  stackStageLimit?: number,
  requireWhiteboardValue = false,
  { useVisualBank = false, preservePlaybackPassage = false } = {}
) =>
  createLessonVisualContractSchemas({
    includeScene: true,
    visualTypes: LESSON_VISUAL_TYPES,
    sceneSchema,
    useOrderedSceneSelection,
    useClosedLoopSelection,
    stackStageLimit,
    requireWhiteboardValue,
    useVisualBank,
    preservePlaybackPassage,
  });

export const CurrentLessonVisualContractSchemas = createSceneLessonVisualContractSchemas(
  LessonSceneSchema,
  true,
  true,
  undefined,
  false,
  { useVisualBank: true, preservePlaybackPassage: true }
);

export const {
  LessonContentDraftSchema,
  LessonResultBlockSchema,
  LessonVisualPlanningDecisionSchema,
  ProjectLessonVisualSchema,
  ProjectVisualSchema,
} = CurrentLessonVisualContractSchemas;

export const LessonDocumentAssetsSchema = z.object({
  imageCount: z.number().int().nonnegative(),
  kind: z.literal('pdf'),
  parsedAt: TimestampSchema,
  sourceHash: Sha256HexSchema.optional(),
  usedImages: z.array(LessonPdfImageMetadataSchema),
});

export const normalizeStoredLessonDocumentAssets = (assets: unknown): unknown => {
  if (!isRecord(assets)) return assets;
  const { usedImages } = assets;
  return {
    ...assets,
    sourceHash: Sha256HexSchema.safeParse(assets.sourceHash).data,
    usedImages: Array.isArray(usedImages)
      ? usedImages.filter(
          image => !(isRecord(image) && typeof image.dataUrl === 'string' && image.asset == null)
        )
      : usedImages,
  };
};

type LessonResultImageContent = {
  content: string;
  contentBlocks: z.infer<typeof LessonResultBlockSchema>[];
  imageRefs: z.infer<typeof LessonPdfImageReferenceSchema>[];
};

/** Project snapshots retain embedded images. Durable lesson results can carry only asset references. */
export const projectLessonResultImages = (
  lesson: LessonResultImageContent,
  assets: z.infer<typeof LessonDocumentAssetsSchema> | null | undefined,
  lessonTitle: string
): LessonResultImageContent => {
  const imageIds = new Set(assets?.usedImages.map(image => image.id));
  const prunePlaceholders = (markdown: string) =>
    rewritePdfImagePlaceholders(markdown, ({ assetId, fullMatch }) =>
      imageIds.has(assetId.trim()) ? fullMatch : ''
    );
  const content = prunePlaceholders(lesson.content);
  return {
    content: content.trim() ? content : lessonTitle,
    contentBlocks: lesson.contentBlocks.flatMap<LessonResultImageContent['contentBlocks'][number]>(
      block => {
        if (block.type !== 'markdown') return [block];
        const markdown = prunePlaceholders(block.markdown);
        return markdown.trim() ? [{ ...block, markdown }] : [];
      }
    ),
    imageRefs: lesson.imageRefs.filter(reference => imageIds.has(reference.assetId)),
  };
};

export const LessonGenerationInputDataSchema = z.object({
  coverageGaps: z.array(z.string()).optional(),
  description: z.string(),
  generationNotes: z.string().optional(),
  imageCandidates: z.array(LessonImageCandidateSchema),
  instructionPacks: z.array(z.enum(LESSON_INSTRUCTION_PACK_IDS)),
  language: LessonIdentifierSchema,
  pedagogicalContext: z.string(),
  previousLessonTitles: z.array(z.string()),
  sectionTitle: LessonIdentifierSchema,
  sourceContext: z.string(),
});

export const LessonGenerationWarningSchema = z.object({
  code: z.enum([
    'lesson_learning_aids_unavailable',
    'lesson_pdf_image_extraction_incomplete',
    'lesson_visual_generation_incomplete',
    'lesson_youtube_research_unavailable',
  ]),
  pageNumber: z.number().int().positive().optional(),
  sourceId: LessonIdentifierSchema.optional(),
  stage: z.enum(['aids', 'sources', 'visuals', 'youtube']),
  subjectId: LessonIdentifierSchema.optional(),
});

export const LessonYouTubePlanningSchema = z.object({
  context: z.string().optional(),
  courseTitle: z.string(),
  keyConcepts: z.array(z.string()),
  practicalTask: z.string().optional(),
});

export type LessonPdfImageMetadata = z.infer<typeof LessonPdfImageMetadataSchema>;
