import type { LessonInstructionPackId } from './lessonInstructionPacks';
import type { LessonPlayback } from './lessonPlayback';
import type { LessonQuizState } from './lessonQuizState';

// Contract types shared between the frontend (apps/web) and the backend
// (apps/backend). These shapes travel over the network and through the
// repository / store interfaces. They are intentionally permissive where the
// rich domain model lives only on the frontend.
//
// What is shared:
//   - Identifier and enum aliases (ProjectId, ProjectSourceKind)
//   - Library tree wire shapes (LibraryFolder, LibraryPlacement)
//   - Project listing wire shape (SavedProjectMeta)
//   - The PATCH contract used by the repository / store (ProjectPatch, SectionPatch)
//
// What is NOT shared:
//   - ProjectSnapshot. The frontend models it strictly with rich domain types
//     (LearningPlan, ProjectSource, PdfDocumentAssets, …). The backend treats
//     it as a wire/JSON shape with permissive fields. The two definitions
//     diverge by design; sharing them would either force the backend to
//     depend on frontend domain types or weaken the frontend domain model.

export type ProjectId = string;

export type ProjectSourceKind = 'document' | 'codebase' | 'learn-mode' | 'imported-json';

export interface LibraryFolder {
  id: string;
  name: string;
  parentFolderId: string | null;
  createdAt: string;
  updatedAt: string;
  order: number;
}

export interface LibraryPlacement {
  projectId: ProjectId;
  folderId: string | null;
  order: number;
  updatedAt: string;
}

export interface SavedProjectMeta {
  id: ProjectId;
  title: string;
  sourceKind: ProjectSourceKind;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string;
  lessonCount: number;
  completedCount: number;
  exerciseCount: number;
  completedExercises: number;
  hasSourceFile: boolean;
  coverLabel: string;
  isFavorite?: boolean;
  sourcePreparationStatus?: 'finalizing' | 'failed';
  /** Server identity that changes when a deleted project is recreated under the same ID. */
  incarnationId?: string;
  /** Monotonic server-side version used for optimistic concurrency and cross-session sync. */
  revision?: number;
}

export interface ProjectRevisionEvent {
  deleted?: boolean;
  incarnationId?: string;
  projectId: ProjectId;
  revision: number;
}

export const PROJECT_REVISION_RESYNC_EVENT = 'project-revision-resync';

export const PROJECT_API_ERROR_CODE = {
  coverRevisionConflict: 'project_cover_revision_conflict',
  revisionConflict: 'project_revision_conflict',
  sourceArchiveChanged: 'project_source_archive_changed',
  sourceArchiveBusy: 'project_source_archive_busy',
  sourceArchiveUnusable: 'project_source_archive_unusable',
  sourceArchiveInvalid: 'project_source_archive_invalid',
} as const;

export const PROJECT_PATCH_REBASE_MODE = {
  navigation: 'navigation',
  quiz: 'quiz',
  annotations: 'annotations',
} as const;

export type ProjectPatchRebaseMode =
  (typeof PROJECT_PATCH_REBASE_MODE)[keyof typeof PROJECT_PATCH_REBASE_MODE];

export interface ProjectWriteOptions {
  expectedRevision?: number;
  rebaseMode?: ProjectPatchRebaseMode;
  expectedLessonGenerationRunId?: string | null;
  expectedQuizState?: LessonQuizState | null;
  expectedAnnotationState?: ProjectAnnotationWriteState;
}

export interface ProjectAnnotationWriteState {
  annotations: unknown;
  content: unknown;
  contentBlocks: unknown;
  generatedVisuals: unknown;
  lastGenerationRunId: unknown;
}

/** The exact annotation replacement context; playback preparation is independent of it. */
export const buildProjectAnnotationWriteState = (
  section: Partial<ProjectAnnotationWriteState> | Record<string, unknown>
): ProjectAnnotationWriteState => ({
  annotations: section.annotations ?? null,
  content: section.content ?? null,
  contentBlocks: section.contentBlocks ?? null,
  generatedVisuals: section.generatedVisuals ?? null,
  lastGenerationRunId: section.lastGenerationRunId ?? null,
});

export interface SectionPatch {
  sectionId: string;
  playback?: LessonPlayback | null;
  annotations?: unknown[] | null;
  quizState?: LessonQuizState | null;
  content?: string | null;
  contentBlocks?: unknown[] | null;
  generationWarnings?: unknown[] | null;
  generatedVisuals?: unknown[] | null;
  imageRefs?: unknown[] | null;
  isCompleted?: boolean;
  instructionPacks?: LessonInstructionPackId[];
  learningAids?: unknown[] | null;
  lastGenerationRunId?: string | null;
  quiz?: unknown[] | null;
  visualPlanningDecision?: unknown;
}

export interface ProjectPatch {
  title?: string;
  activeSectionId?: string | null;
  state?: string;
  isLearnMode?: boolean;
  learningPlan?: Record<string, unknown> | null;
  userProfile?: Record<string, unknown> | null;
  syllabus?: unknown[];
  researchCoursePlan?: Record<string, unknown> | null;
  researchDossiersBySectionId?: Record<string, unknown>;
  /** Internal ownership marker for an atomic course-generation commit. */
  lastCourseGenerationRunId?: string | null;
  documentAssets?: Record<string, unknown> | null;
  documentIndex?: Record<string, unknown> | null;
  section?: SectionPatch;
  updatedAt?: string;
}
