import { normalizeLessonStructure } from '../../services/lesson-generation/lessonGenerationNormalization.js';
import { collectProjectLessonVisualAssetIds } from '../visuals/lessonVisualPersistence.js';
import type { LessonGenerationStageContext } from './lessonGenerationWorkflow.js';
import type {
  LessonVisualFanOutState,
  LessonVisualsState,
} from './lessonGenerationWorkflowContract.js';

interface LessonNormalizationStageDependencies {
  readonly now: () => string;
}

type CompletedVisualResult = Extract<
  LessonVisualFanOutState['visualResults'][number],
  { status: 'completed' }
>;

const collectReferencedVisualAssetOwners = (
  completedVisuals: CompletedVisualResult[],
  referencedVisualIds: ReadonlySet<string>
): LessonVisualsState['visualAssetOwners'] =>
  completedVisuals.flatMap(result => {
    if (!referencedVisualIds.has(result.visual.id)) return [];
    const referencedAssetIds = new Set(collectProjectLessonVisualAssetIds(result.visual));
    return result.assetOwners.flatMap(owner => {
      const assetIds = owner.assetIds.filter(assetId => referencedAssetIds.has(assetId));
      return assetIds.length ? [{ assetIds, nodeInstanceId: owner.nodeInstanceId }] : [];
    });
  });

export const createLessonNormalizationStage =
  ({ now }: LessonNormalizationStageDependencies) =>
  async (
    context: LessonGenerationStageContext<LessonVisualFanOutState>
  ): Promise<LessonVisualsState> => {
    const { lesson, visualResults } = context.input;
    const completedVisuals = visualResults.flatMap(result =>
      result.status === 'completed' ? [result] : []
    );
    const editorialTextSlots = new Set(
      visualResults.flatMap(result =>
        result.status === 'failed' &&
        (result.failure.code === 'lesson_visual_bank_dropped' ||
          result.failure.code === 'lesson_visual_bank_text_fallback')
          ? [result.slotId]
          : []
      )
    );
    const visualWarnings = visualResults.flatMap(result =>
      result.status === 'failed' && !editorialTextSlots.has(result.slotId)
        ? [
            {
              code: 'lesson_visual_generation_incomplete' as const,
              stage: 'visuals' as const,
              subjectId: result.slotId,
            },
          ]
        : []
    );
    const visualsBySlotId = new Map(completedVisuals.map(result => [result.slotId, result.visual]));
    const candidateIds = new Set(lesson.lessonInputData.imageCandidates.map(image => image.id));
    const candidateImages = lesson.pdfImages.filter(image => candidateIds.has(image.id));
    const generatedAt = now();
    const normalized = normalizeLessonStructure({
      availableImages: candidateImages,
      draft: {
        ...lesson.draft,
        contentBlocks: lesson.draft.contentBlocks.filter(
          block => block.type !== 'generated-visual' || !editorialTextSlots.has(block.slotId)
        ),
      },
      generatedAt,
      sectionDescription: lesson.lessonInputData.description,
      sectionTitle: lesson.lessonInputData.sectionTitle,
      sources: lesson.lessonSources,
      visualsBySlotId,
    });
    const referencedVisualIds = new Set(normalized.generatedVisuals.map(visual => visual.id));
    const selectedImageIds = new Set(normalized.imageRefs.map(reference => reference.assetId));
    const usedImages = lesson.pdfImages.filter(image => selectedImageIds.has(image.id));
    return {
      ...lesson,
      ...normalized,
      documentAssets:
        lesson.pdfImages.length > 0
          ? {
              imageCount: lesson.pdfImages.length,
              kind: 'pdf',
              parsedAt: generatedAt,
              ...(lesson.documentSourceHash ? { sourceHash: lesson.documentSourceHash } : {}),
              usedImages,
            }
          : null,
      learningAids: lesson.learningAids,
      stage: 'visuals',
      visualAssetOwners: collectReferencedVisualAssetOwners(completedVisuals, referencedVisualIds),
      warnings: [...lesson.warnings, ...visualWarnings],
    };
  };
