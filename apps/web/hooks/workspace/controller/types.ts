import type { SourcePreparationProgress } from '@shared/source/sourcePreparation';
import type { GenerationProgressSnapshot } from '../../../services/openrouter/course/generationProgress.ts';
import type {
  ProjectPersistenceOptions,
  ProjectSaveResult,
  ProjectSnapshotWithRevision,
} from '../../../services/projects/repository/projectRepository.ts';
import type {
  WorkspaceWorkflowId,
  WorkspaceWorkflowState,
} from '../../../services/workspace/workflow.ts';
import type {
  ApplicationExerciseNode,
  AppState,
  CourseSourceDescriptor,
  ExerciseAttachment,
  FileData,
  HomeChatToolPreferences,
  LearningPlan,
  LessonNode,
  LibraryFolder,
  LibraryPlacement,
  LibraryTree,
  Message,
  PdfDocumentAssets,
  PdfTextIndex,
  ProjectSnapshot,
  ProjectSource,
  ProjectSourceWarning,
  QuizQuestion,
  ResearchCoursePlan,
  ResearchDossiersBySectionId,
  ResearchLessonDossier,
  SavedProjectMeta,
  StoredProjectSourceFile,
  SyllabusItem,
  UserProfile,
  WorkspaceDomainState,
} from '../../../types.ts';
import type { ArchiveRollbackDeleteOptions } from '../../library/useProjectLibrary.ts';
import type { AssessmentSessionState } from './assessmentSession.ts';
import type { useWorkspaceControllerState } from './state.ts';

type OpenRouterServiceModule = typeof import('../../../services/openrouter/index.ts');

export interface TextSourceInput {
  name: string;
  text: string;
}

export interface AssessmentSourceInput {
  initialMessage?: string;
  file?: FileData | null;
  source?: ProjectSource | null;
  sources?: CourseSourceDescriptor[];
  textSource?: TextSourceInput | null;
}

export type WorkspaceGenerationKind = 'exercise' | 'lesson';

export interface WorkspaceDomainControllerAdapter {
  activeSection: LessonNode | null;
  activeSectionId: string | null;
  documentAssets: PdfDocumentAssets | null;
  documentIndex: PdfTextIndex | null;
  domainState: WorkspaceDomainState;
  file: FileData | null;
  generationNotes: string;
  getDomainState: () => WorkspaceDomainState;
  hydrateSnapshot: (snapshot: ProjectSnapshot) => void;
  isLearnMode: boolean;
  learningPlan: LearningPlan | null;
  musicUrl: string;
  needsSourceFile: boolean;
  quiz: QuizQuestion[];
  researchCoursePlan: ResearchCoursePlan | null;
  researchDossiersBySectionId: ResearchDossiersBySectionId;
  resetDomain: () => void;
  sectionContent: string;
  setActiveSectionId: (sectionId: string | null) => void;
  setDocumentAssets: (documentAssets: PdfDocumentAssets | null) => void;
  setDocumentIndex: (documentIndex: PdfTextIndex | null) => void;
  setGenerationNotes: (notes: string) => void;
  setIsLearnMode: (isLearnMode: boolean) => void;
  setLearningPlan: (learningPlan: LearningPlan | null) => void;
  setMusicUrl: (musicUrl: string) => void;
  setResearchCoursePlan: (researchCoursePlan: ResearchCoursePlan | null) => void;
  setResearchDossiers: (dossiers: ResearchDossiersBySectionId) => void;
  setResearchLessonDossier: (dossier: ResearchLessonDossier) => void;
  setSource: (source: ProjectSource | null) => void;
  setSyllabus: (syllabus: SyllabusItem[]) => void;
  setUserProfile: (userProfile: UserProfile | null) => void;
  source: ProjectSource | null;
  syllabus: SyllabusItem[];
  updateActiveSectionContent: (content: string) => void;
  updateSection: (sectionId: string, updater: (section: LessonNode) => LessonNode) => void;
  userProfile: UserProfile | null;
}

export interface WorkspaceProjectLibraryAdapter {
  applyPersistedProjectRevision: (args: {
    acceptNewerRevision?: boolean;
    projectId: string;
    revision: number;
  }) => Promise<boolean>;
  completeProjectHydration: (project: ProjectSnapshotWithRevision) => void;
  createFolder: (args: { name: string; parentFolderId?: string | null }) => Promise<LibraryFolder>;
  currentProjectId: string | null;
  getCurrentActiveSectionId: () => string | null;
  getCurrentProjectId: () => string | null;
  deleteStoredProject: (
    projectId: string,
    rollback?: ArchiveRollbackDeleteOptions
  ) => Promise<void>;
  deleteFolder: (folderId: string) => Promise<void>;
  downloadProject: (projectId?: string) => Promise<void>;
  importProjectData: (
    data: unknown
  ) => Promise<{ meta: SavedProjectMeta; snapshot: ProjectSnapshot }>;
  importProjectArchive: (
    archive: Blob,
    targetProjectId: string
  ) => Promise<{ meta: SavedProjectMeta; snapshot: ProjectSnapshot }>;
  isLibraryLoading: boolean;
  libraryFolders: LibraryFolder[];
  libraryPlacements: LibraryPlacement[];
  libraryTree: LibraryTree;
  loadProjectsById: (ids: string[]) => Promise<ProjectSnapshot[]>;
  loadStoredProject: (
    projectId: string,
    onSourceProgress?: (
      progress: import('@shared/source/sourcePreparation').SourcePreparationProgress
    ) => void
  ) => Promise<ProjectSnapshot | null>;
  loadStoredProjectWithRevision: (projectId: string) => Promise<ProjectSnapshotWithRevision | null>;
  validateStoredProjectForOpen: (
    projectId: string,
    onSourceProgress?: (
      progress: import('@shared/source/sourcePreparation').SourcePreparationProgress
    ) => void
  ) => Promise<ProjectSnapshotWithRevision | null>;
  loadStoredProjectSource: (projectId: string) => Promise<FileData | null>;
  loadStoredProjectSourceById: (projectId: string, sourceId: string) => Promise<FileData | null>;
  loadStoredProjectSources: (projectId: string) => Promise<StoredProjectSourceFile[]>;
  moveFolder: (
    folderId: string,
    parentFolderId: string | null,
    targetIndex?: number
  ) => Promise<LibraryFolder | null>;
  moveProjects: (
    projectIds: string[],
    folderId: string | null,
    targetIndex?: number
  ) => Promise<LibraryPlacement[]>;
  persistSnapshot: (
    snapshot: ProjectSnapshot,
    options?: ProjectPersistenceOptions
  ) => Promise<ProjectSaveResult | null>;
  refreshLibraryOrganization: () => Promise<void>;
  refreshLibraryState: (options?: { afterImport?: boolean }) => Promise<void>;
  refreshSavedProjects: () => Promise<void>;
  renameFolder: (folderId: string, name: string) => Promise<LibraryFolder | null>;
  saveCurrentProject: (
    overrides?: Partial<ProjectSnapshot>,
    options?: ProjectPersistenceOptions
  ) => Promise<ProjectSaveResult | null>;
  patchCurrentProject: (
    overrides?: Partial<ProjectSnapshot>,
    originatingProjectId?: string | null
  ) => Promise<SavedProjectMeta | null>;
  patchSectionAnnotations: (
    sectionId: string,
    annotations: unknown,
    content?: string,
    generatedVisuals?: LessonNode['generatedVisuals']
  ) => Promise<boolean>;
  patchSectionLessonContent: (
    sectionId: string,
    patch: Partial<
      Pick<
        LessonNode,
        | 'content'
        | 'contentBlocks'
        | 'generationWarnings'
        | 'generatedVisuals'
        | 'imageRefs'
        | 'learningAids'
        | 'quiz'
        | 'visualPlanningDecision'
      >
    >,
    projectPatch?: Partial<ProjectSnapshot>
  ) => Promise<boolean>;
  savedProjects: SavedProjectMeta[];
  setCurrentProjectId: (projectId: string | null) => void;
  setProjectHydrated: (value: boolean) => void;
  storageError: string | null;
  touchStoredProject: (projectId: string) => Promise<void>;
}

export interface WorkspaceControllerStateAdapter {
  beginOpenSectionRequest: () => number;
  beginWorkflow: (workflowId: WorkspaceWorkflowId, message?: string) => number;
  failWorkflow: (workflowId: WorkspaceWorkflowId, requestId: number, errorMessage: string) => void;
  finishGeneration: (projectId: string | null, token: number) => void;
  getAssessmentMessages: () => Message[];
  getCourseProposal: () => UserProfile | null;
  getGeneratingSectionId: (projectId: string | null) => string | null;
  hasMissingSource: (projectId: string | null) => boolean;
  getOpeningProjectId: () => string | null;
  getScreenState: () => AppState;
  getWorkflowState: () => WorkspaceWorkflowState;
  invalidateGeneration: (projectId: string) => void;
  invalidateOpenSectionRequests: () => void;
  invalidateWorkflows: (workflowIds: WorkspaceWorkflowId[]) => void;
  isGenerationActive: (projectId: string | null) => boolean;
  isGenerationCurrent: (projectId: string | null, token: number) => boolean;
  isLessonGenerationActive: (projectId: string | null) => boolean;
  isOpenSectionRequestCurrent: (requestId: number) => boolean;
  isWorkflowCurrent: (workflowId: WorkspaceWorkflowId, requestId: number) => boolean;
  reattachLessonGeneration: (projectId: string | null, sectionId: string) => boolean;
  reattachSublessonGeneration: (projectId: string | null, parentSectionId: string) => boolean;
  resetSessionState: () => void;
  setAssessmentMessages: (
    nextMessages: Message[] | ((previousMessages: Message[]) => Message[])
  ) => void;
  setCourseProposal: (proposal: UserProfile | null) => void;
  setDiagnosticAdapter?: (
    adapter:
      | import('../../../components/library/diagnostic/diagnosticFlow.ts').DiagnosticAdapter
      | undefined
  ) => void;
  setSupportsCoursePreferences?: (supported: boolean) => void;
  setOpeningProjectId: (projectId: string | null) => void;
  setScreenState: (screenState: AppState) => void;
  setGeneratingSectionId: (projectId: string | null, token: number, sectionId: string) => void;
  setLessonGenerationReattachHandler: (
    projectId: string | null,
    token: number,
    onReattach: () => boolean,
    parentSectionId?: string
  ) => void;
  setProjectMissingSource: (projectId: string, missing: boolean) => void;
  setWorkflowMessage: (
    workflowId: WorkspaceWorkflowId,
    requestId: number,
    message: string,
    sourcePreparation?: SourcePreparationProgress
  ) => void;
  setWorkflowReasoning: (
    workflowId: WorkspaceWorkflowId,
    requestId: number,
    reasoning: string
  ) => void;
  setWorkflowProgress: (
    workflowId: WorkspaceWorkflowId,
    requestId: number,
    progress: GenerationProgressSnapshot
  ) => void;
  succeedWorkflow: (workflowId: WorkspaceWorkflowId, requestId: number, message?: string) => void;
  tryBeginGeneration: (projectId: string | null, kind: WorkspaceGenerationKind) => number | null;
}

export interface CreateWorkspaceControllerArgs {
  assessmentSession: AssessmentSessionState;
  domain: WorkspaceDomainControllerAdapter;
  openRouter?: OpenRouterServiceModule;
  projectLibrary: WorkspaceProjectLibraryAdapter;
  scheduleHydration?: (callback: () => void) => void;
  sleep?: (ms: number) => Promise<void>;
  state: WorkspaceControllerStateAdapter;
  stopAudio: (reset?: boolean) => void;
}

export type OpenSectionOutcome =
  | 'failed'
  | 'loaded'
  | 'reopened-generating'
  | 'reused-cached'
  | 'blocked-missing-source'
  | 'ignored-busy';

export type CreateLessonOutcome = 'created' | 'blocked-missing-source' | 'failed' | 'ignored-busy';
export type CompleteSectionOutcome = 'opened-next' | 'journey-complete' | 'noop';
export type AdvanceSectionOutcome = 'opened-next' | 'journey-complete' | 'noop';

export interface OpenSectionOptions {
  allowWhileBlocking?: boolean;
  forceRegenerate?: boolean;
}

export interface OpenProjectOptions {
  activeSectionId?: string;
}

export interface WorkspaceControllerContext {
  assessmentSession: AssessmentSessionState;
  domain: WorkspaceDomainControllerAdapter;
  openRouter: OpenRouterServiceModule;
  persistHydratedSnapshot: (snapshot: ProjectSnapshot, revision?: number) => void;
  projectLibrary: WorkspaceProjectLibraryAdapter;
  scheduleHydration: (callback: () => void) => void;
  sleep: (ms: number) => Promise<void>;
  state: WorkspaceControllerStateAdapter;
  stopAudio: (reset?: boolean) => void;
}

export interface WorkspaceControllerCommands {
  cancelAssessment: () => Promise<void>;
  cancelProjectOpen: () => void;
  advanceActiveSection: () => Promise<AdvanceSectionOutcome>;
  completeActiveSection: () => Promise<CompleteSectionOutcome>;
  createLessonFromSelection: (args: {
    annotationNote?: string;
    contextAfter?: string;
    contextBefore?: string;
    instructions: string;
    selectedText: string;
  }) => Promise<{ errorMessage?: string; outcome: CreateLessonOutcome }>;
  deleteProject: (projectId: string) => Promise<void>;
  exportProject: (projectId?: string) => Promise<void>;
  goToLibrary: () => Promise<void>;
  handleRemoteProjectDeleted: (projectId: string, wasActive: boolean) => void;
  handleSourceUpload: (
    selectedFiles: File | File[],
    options?: { mode?: 'new-project' | 'reattach-source' }
  ) => Promise<{
    errorMessage?: string;
    outcome: 'failed' | 'imported' | 'started-assessment' | 'reattached';
    sourceWarnings?: ProjectSourceWarning[];
  }>;
  importProjectFile: (
    selectedFile: File
  ) => Promise<{ errorMessage?: string; outcome: 'failed' | 'imported' }>;
  openProject: (
    projectId: string,
    options?: OpenProjectOptions
  ) => Promise<{ errorMessage?: string; outcome: 'failed' | 'missing' | 'opened' | 'stale' }>;
  attachExerciseFiles: (exerciseId: string, attachments: ExerciseAttachment[]) => Promise<void>;
  evaluateApplicationExercise: (
    exerciseId: string,
    internalText: string
  ) => Promise<{ errorMessage?: string; outcome: 'evaluated' | 'failed' | 'noop' }>;
  openExercise: (exercise: ApplicationExerciseNode) => Promise<void>;
  openSection: (section: LessonNode, options?: OpenSectionOptions) => Promise<OpenSectionOutcome>;
  repairApplicationExercises: () => Promise<{ outcome: 'noop' | 'repaired' }>;
  regenerateActiveSection: () => Promise<OpenSectionOutcome>;
  confirmPlanGeneration: (
    preferences?: import('@shared/course/coursePlanningControls').CoursePlanningPreferences
  ) => Promise<{ errorMessage?: string; outcome: 'failed' | 'planned' | 'diagnostic' }>;
  startHomeChat: (args: {
    input: string;
    selectedFile?: File | null;
    selectedFiles?: File[];
    toolPreferences?: HomeChatToolPreferences;
  }) => Promise<{
    errorMessage?: string;
    outcome:
      | 'abandoned'
      | 'assessment-complete'
      | 'continued'
      | 'failed'
      | 'imported'
      | 'noop'
      | 'planned';
    sourceWarnings?: ProjectSourceWarning[];
    terminalSourceDocuments?: { id: string; name: string; state: 'error' }[];
  }>;
  submitAssessment: (
    input: string,
    toolPreferences?: HomeChatToolPreferences
  ) => Promise<{
    errorMessage?: string;
    outcome: 'abandoned' | 'assessment-complete' | 'continued' | 'failed' | 'noop' | 'planned';
    sourceWarnings?: ProjectSourceWarning[];
    terminalSourceDocuments?: { id: string; name: string; state: 'error' }[];
  }>;
  updateApplicationExercise: (
    exerciseId: string,
    updater: (exercise: ApplicationExerciseNode) => ApplicationExerciseNode
  ) => Promise<void>;
}

export interface UseWorkspaceControllerArgs {
  controllerState: ReturnType<typeof useWorkspaceControllerState>;
  domain: WorkspaceDomainControllerAdapter;
  openRouter?: OpenRouterServiceModule;
  projectLibrary: WorkspaceProjectLibraryAdapter;
  stopAudio: (reset?: boolean) => void;
}
