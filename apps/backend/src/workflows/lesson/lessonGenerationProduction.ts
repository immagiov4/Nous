import type { GlobalModelConfig } from '../../config/modelConfig.js';
import { findProjectLessonSection } from '../../projects/lessons/projectLesson.js';
import { getProjectStore } from '../../projects/persistence/projectStore.js';
import type { ProjectStore } from '../../projects/persistence/types.js';
import { generateLessonLearningAids } from '../../services/lesson-generation/lessonGenerationAids.js';
import { selectLessonSourceCoverage } from '../../services/lesson-generation/lessonGenerationCoverage.js';
import {
  generateLessonContent,
  generateResearchSummary,
  reviewLessonContentDraftStrict,
} from '../../services/lesson-generation/lessonGenerationModel.js';
import { resolveLessonSourceMaterials } from '../../services/lesson-generation/lessonGenerationPreparation.js';
import { extractStoredPdfImageAssets } from '../../services/lesson-generation/lessonGenerationSources.js';
import { planLessonYouTubeSearch } from '../../services/lesson-generation/lessonYouTubePlanning.js';
import { selectLessonEvidence } from '../../services/lesson-review/lessonEvidenceModel.js';
import { generateLessonScene } from '../../services/lessonScenes/lessonSceneGeneration.js';
import { captionPdfImage } from '../../services/pdf/pdfImageCaption.js';
import { extractPdfImages } from '../../services/pdf/pdfImageExtractor.js';
import {
  buildYouTubeResearchOutcome,
  isYouTubeResearchConfigured,
} from '../../services/sources/youtubeResearch.js';
import {
  generateEmbeddedLessonVisualImage,
  generateLessonVisualArtifact,
  generateLessonVisualRaster,
  planLessonArtifactDraft,
  reviseLessonVisualArtifact,
} from '../../services/visuals/lessonGenerationVisuals.js';
import { timestampIso } from '../../utils/time.js';
import type { ArtifactDraftWorkflowServices } from '../artifacts/artifactDraftWorkflow.js';
import type { PostgresWorkflowStore } from '../persistence/postgresWorkflowStore.js';
import { failPermanently } from '../runtime/retryPolicy.js';
import { createLessonVisualRetryFinalizer } from '../visuals/lessonVisualPersistence.js';
import { createLessonDocumentSourceStage } from './lessonGenerationDocumentStage.js';
import { createLessonNormalizationStage } from './lessonGenerationNormalizationStage.js';
import {
  createLessonPersistenceStage,
  createLessonResultFinalizer,
} from './lessonGenerationPersistence.js';
import {
  createLessonGenerationStageServices,
  readCompletedResult,
} from './lessonGenerationStageServices.js';
import type { LessonGenerationWorkflowServices } from './lessonGenerationWorkflow.js';
import { createLessonSublessonStages } from './lessonSublesson.js';

type LessonWorkflowStore = Pick<
  PostgresWorkflowStore,
  'lessonGenerationPersistence' | 'lessonVisualPersistence' | 'projectAssets'
>;

const mutableModelConfig = (value: unknown): GlobalModelConfig => value as GlobalModelConfig;

export const createProductionLessonGenerationServices = (
  workflowStore: LessonWorkflowStore,
  projectStore: ProjectStore = getProjectStore()
): LessonGenerationWorkflowServices & ArtifactDraftWorkflowServices => {
  const generation = createLessonGenerationStageServices({
    availableResearchChannels: isYouTubeResearchConfigured() ? ['web', 'youtube'] : ['web'],
    generateAids: generateLessonLearningAids,
    generateContent: generateLessonContent,
    generateResearch: generateResearchSummary,
    loadProject: projectStore.loadProject.bind(projectStore),
    loadProjectWithRevision: projectStore.loadProjectWithRevision.bind(projectStore),
    planYouTube: planLessonYouTubeSearch,
    researchYouTube: (query, language, signal) =>
      buildYouTubeResearchOutcome(query, language, { includeEngagementMetadata: false, signal }),
    resolveSourceMaterials: resolveLessonSourceMaterials,
    reviewContent: reviewLessonContentDraftStrict,
    selectCoverage: selectLessonSourceCoverage,
    selectEvidence: selectLessonEvidence,
    store: projectStore,
  });
  const persistence = workflowStore.lessonGenerationPersistence;
  const visualPersistence = workflowStore.lessonVisualPersistence;
  const sublesson = createLessonSublessonStages({ projectStore });
  return {
    ...generation,
    ...sublesson,
    assets: workflowStore.projectAssets,
    buildLessonPersistence: createLessonPersistenceStage({
      loadProject: projectStore.loadProject.bind(projectStore),
      now: timestampIso,
    }),
    finalizeLesson: createLessonResultFinalizer({
      loadProjectWithRevision: projectStore.loadProjectWithRevision.bind(projectStore),
    }),
    finalizeRetryResult: createLessonVisualRetryFinalizer({
      loadProjectWithRevision: projectStore.loadProjectWithRevision.bind(projectStore),
    }),
    generateArtifact: generateLessonVisualArtifact,
    generateEmbeddedImage: generateEmbeddedLessonVisualImage,
    generateRaster: generateLessonVisualRaster,
    generateScene: generateLessonScene,
    normalizeLesson: createLessonNormalizationStage({ now: timestampIso }),
    now: timestampIso,
    planArtifactDraft: planLessonArtifactDraft,
    persistLesson: persistence.persistLesson,
    persistLessonVisuals: persistence.persistLessonVisuals,
    finalizeSavedLesson: async ({ input, execution }) => {
      const record = await projectStore.loadProjectWithRevision(input.userId, input.projectId);
      const section = record && findProjectLessonSection(record.snapshot, input.sectionId);
      const saved =
        record && readCompletedResult(record.snapshot, input.sectionId, record.revision);
      if (!saved || section?.lastGenerationRunId !== execution.runId) {
        throw failPermanently({
          code: 'lesson_generation_commit_changed',
          message: 'The saved lesson changed before finalization.',
        });
      }
      return { ...saved.result, alreadyCompleted: undefined };
    },
    persistSublesson: persistence.persistSublesson,
    persistRetryResult: visualPersistence.persistRetryResult,
    reviseArtifact: reviseLessonVisualArtifact,
    stageDocumentSources: createLessonDocumentSourceStage({
      assets: workflowStore.projectAssets,
      captionImage: ({ context, image }) =>
        captionPdfImage(image, mutableModelConfig(context.config.models), context.signal),
      extractImages: ({ context, project, section }) =>
        extractStoredPdfImageAssets({
          extractImages: extractPdfImages,
          project,
          section,
          signal: context.signal,
          store: projectStore,
          userId: context.input.request.userId,
        }),
      loadProject: projectStore.loadProject.bind(projectStore),
    }),
    undoLesson: persistence.undoLesson,
    undoSublesson: persistence.undoSublesson,
    undoRetryResult: visualPersistence.undoRetryResult,
  };
};
