import { getProjectStore } from '../../../projects/persistence/projectStore.js';
import type { ProjectStore } from '../../../projects/persistence/types.js';
import { timestampIso } from '../../../utils/time.js';
import type { PostgresDiagnosticSnapshotStore } from '../../persistence/postgresDiagnosticSnapshotStore.js';
import { createCourseExercisePlanningStage } from '../planning/courseExercisePlanning.js';
import { createCourseArchiveOpener } from '../planning/courseGenerationArchiveAccess.js';
import { createCourseArchivePlanningStages } from '../planning/courseGenerationArchivePlanning.js';
import { createCoursePlanningStages } from '../planning/courseGenerationPlanning.js';
import { createCourseSourceMaterialReader } from '../planning/courseGenerationSources.js';
import {
  createCoursePlanVerificationMaterialLoader,
  createCoursePlanVerificationStage,
  createCoursePlanVerifier,
} from '../planning/coursePlanVerification.js';
import { createCourseSourceFinalizationServices } from '../planning/courseSourceFinalization.js';
import { buildCourseDocumentIndex } from '../planning/courseSourceIndex.js';
import { createCourseLessonChunkBatchMapper } from './courseChunkMapping.js';
import {
  createCoursePersistenceStage,
  createCourseResultFinalizer,
} from './courseGenerationPersistence.js';
import { createCoursePreparationStage } from './courseGenerationPreparation.js';
import { createCourseResearchServices } from './courseGenerationResearch.js';
import type { CourseGenerationWorkflowServices } from './courseGenerationWorkflow.js';

type CourseWorkflowStore = {
  readonly diagnosticSnapshots?: Pick<PostgresDiagnosticSnapshotStore, 'load'>;
  readonly courseGenerationPersistence: Pick<
    CourseGenerationWorkflowServices,
    'persistCourse' | 'undoCourse'
  >;
};

type CoursePlanStrategyStages = Pick<
  CourseGenerationWorkflowServices,
  'draftCoursePlan' | 'refineCoursePlan'
>;

export const createCoursePlanStrategyStages = ({
  archive,
  standard,
}: {
  readonly archive: CoursePlanStrategyStages;
  readonly standard: CoursePlanStrategyStages;
}): CoursePlanStrategyStages => ({
  draftCoursePlan: context =>
    context.input.strategy === 'archive'
      ? archive.draftCoursePlan(context)
      : standard.draftCoursePlan(context),
  refineCoursePlan: context =>
    context.input.strategy === 'archive'
      ? archive.refineCoursePlan(context)
      : standard.refineCoursePlan(context),
});

export const createProductionCourseGenerationServices = (
  workflowStore: CourseWorkflowStore,
  projectStore: ProjectStore = getProjectStore()
): CourseGenerationWorkflowServices => {
  const loadProjectSources: ProjectStore['loadProjectSources'] = (userId, projectId) =>
    projectStore.loadProjectSources(userId, projectId, { includeData: false });
  const loadProjectWithRevision = projectStore.loadProjectWithRevision.bind(projectStore);
  const readSourceMaterials = createCourseSourceMaterialReader({
    loadProjectSourceById: projectStore.loadProjectSourceById.bind(projectStore),
    loadProjectSources,
    loadProjectWithRevision,
  });
  const openArchive = createCourseArchiveOpener({
    loadProjectSourceArchiveEntry: projectStore.loadProjectSourceArchiveEntry.bind(projectStore),
    loadProjectSourceArchiveEntryRange:
      projectStore.loadProjectSourceArchiveEntryRange.bind(projectStore),
    loadProjectSourceArchiveIndex: projectStore.loadProjectSourceArchiveIndex.bind(projectStore),
    loadProjectWithRevision,
  });
  const loadVerificationMaterial = createCoursePlanVerificationMaterialLoader({
    openArchive,
    readSourceMaterials,
  });
  const verifyRefinedPlan = createCoursePlanVerifier({ loadVerificationMaterial });
  const planning = createCoursePlanningStages({
    now: timestampIso,
    readSourceMaterials,
    verifyRefinedPlan,
  });
  const archivePlanning = createCourseArchivePlanningStages({
    now: timestampIso,
    openArchive,
    verifyRefinedPlan,
  });
  const verifyCoursePlan = createCoursePlanVerificationStage({
    loadVerificationMaterial,
  });
  const strategyPlanning = createCoursePlanStrategyStages({
    archive: archivePlanning,
    standard: planning,
  });
  const persistence = workflowStore.courseGenerationPersistence;

  return {
    buildCoursePersistence: createCoursePersistenceStage({
      loadProjectWithRevision,
      now: timestampIso,
    }),
    ...strategyPlanning,
    finalizeCourse: createCourseResultFinalizer({ loadProjectWithRevision }),
    ...createCourseSourceFinalizationServices({
      buildDocumentIndex: buildCourseDocumentIndex,
      mapBatch: createCourseLessonChunkBatchMapper(),
      now: timestampIso,
      readSourceMaterials,
    }),
    ...createCourseResearchServices({ openArchive, readSourceMaterials }),
    persistCourse: persistence.persistCourse,
    placeApplicationExercises: createCourseExercisePlanningStage({ now: timestampIso }),
    prepareCourse: createCoursePreparationStage({
      loadDiagnostic: workflowStore.diagnosticSnapshots?.load.bind(
        workflowStore.diagnosticSnapshots
      ),
      loadProjectSources,
      loadProjectWithRevision,
    }),
    undoCourse: persistence.undoCourse,
    verifyCoursePlan,
  };
};
