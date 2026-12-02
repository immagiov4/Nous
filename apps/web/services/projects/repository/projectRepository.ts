import type { LibraryExportProgress } from '@shared/project/libraryExportContract';
import type { DecodedProjectSnapshotWire } from '@shared/project/projectSnapshotWire';
import type { SourcePreparationProgress } from '@shared/source/sourcePreparation';

import type {
  FileData,
  LibraryFolder,
  LibraryPlacement,
  ProjectId,
  ProjectPatch,
  ProjectRevisionEvent,
  ProjectSnapshot,
  ProjectSourceWarning,
  ProjectWriteOptions,
  SavedProjectMeta,
  StoredProjectSourceFile,
} from '../../../types';

export const PROJECT_SYNC_ERROR_MESSAGE =
  'Sincronizzazione server non disponibile. Verifica che il backend sia acceso e raggiungibile.';
export const PROJECT_REVISION_CONFLICT_MESSAGE =
  "Il progetto è stato modificato in un'altra sessione. Ricaricalo prima di salvare.";
export const PROJECT_COVER_REVISION_CONFLICT_MESSAGE =
  'Il corso è cambiato prima del salvataggio della cover.';
export const PROJECT_SOURCE_ARCHIVE_CHANGED_MESSAGE =
  'L’archivio sorgente è cambiato. Ricarica il progetto e riprova.';
export const PROJECT_REQUEST_TOO_LARGE_MESSAGE =
  'La richiesta supera il limite di dimensione del server (HTTP 413).';
export const REMOTE_PROJECT_DELETED_MESSAGE = 'Questo corso è stato cancellato';

export class ProjectStorageError extends Error {
  code:
    | 'persistence-failed'
    | 'project-deleted'
    | 'cover-revision-conflict'
    | 'quota-exceeded'
    | 'revision-conflict'
    | 'source-preparation-conflict'
    | 'source-preparation-cancelled'
    | 'scanned-page-limit'
    | 'source-preparation-failed'
    | 'source-staging-unavailable'
    | 'source-ingestion-required'
    | 'source-preparation-interrupted'
    | 'source-archive-busy'
    | 'source-archive-changed'
    | 'source-archive-invalid'
    | 'source-archive-unusable'
    | 'unknown';
  readonly httpStatus?: number;
  readonly responseContentType?: string;
  readonly sourceWarnings?: ProjectSourceWarning[];
  readonly sourceDocuments?: { id: string; name: string; state: 'error' }[];

  constructor(
    message: string,
    code: ProjectStorageError['code'] = 'unknown',
    response?: {
      contentType?: string;
      sourceWarnings?: ProjectSourceWarning[];
      sourceDocuments?: { id: string; name: string; state: 'error' }[];
      status?: number;
    }
  ) {
    super(message);
    this.name = 'ProjectStorageError';
    this.code = code;
    this.httpStatus = response?.status;
    this.responseContentType = response?.contentType;
    this.sourceWarnings = response?.sourceWarnings;
    this.sourceDocuments = response?.sourceDocuments;
  }
}

/** Content-free metadata for project-operation failure logs. */
export const getProjectStorageErrorDiagnostic = (error: unknown) => ({
  errorType: error instanceof Error ? error.name : typeof error,
  code: error instanceof ProjectStorageError ? error.code : 'unknown',
  httpStatus: error instanceof ProjectStorageError ? error.httpStatus : undefined,
});

export interface ProjectSaveResult {
  meta: SavedProjectMeta;
  snapshot: ProjectSnapshot;
}

export type ProjectBatchReadView = 'sources' | 'outline';

export interface ProjectSnapshotWithRevision {
  revision: number;
  snapshot: ProjectSnapshot;
}

export interface LibraryExportResult {
  projectCount: number;
}

export type LibraryExportProgressListener = (progress: LibraryExportProgress) => void;

export interface ProjectSaveOptions extends ProjectWriteOptions {
  archiveFile?: File;
  sourceFiles?: readonly File[];
  signal?: AbortSignal;
  onSourceProgress?: (progress: SourcePreparationProgress) => void;
}

export type ProjectPersistenceOptions = Pick<
  ProjectSaveOptions,
  'archiveFile' | 'sourceFiles' | 'signal' | 'onSourceProgress'
> & { throwOnError?: boolean };

export interface ProjectRepository {
  createFolder: (args: { name: string; parentFolderId?: string | null }) => Promise<LibraryFolder>;
  deleteFolder: (folderId: string) => Promise<void>;
  listFolders: () => Promise<LibraryFolder[]>;
  listPlacements: () => Promise<LibraryPlacement[]>;
  listProjects: () => Promise<SavedProjectMeta[]>;
  loadProject: (
    id: ProjectId,
    options?: Pick<ProjectSaveOptions, 'onSourceProgress'>
  ) => Promise<ProjectSnapshot | null>;
  loadProjectWithRevision: (
    id: ProjectId,
    options?: Pick<ProjectSaveOptions, 'onSourceProgress'>
  ) => Promise<ProjectSnapshotWithRevision | null>;
  loadProjectCover: (id: ProjectId) => Promise<FileData | null>;
  loadProjectSource: (id: ProjectId) => Promise<FileData | null>;
  loadProjectSourceById: (id: ProjectId, sourceId: string) => Promise<FileData | null>;
  loadProjectSources: (id: ProjectId) => Promise<StoredProjectSourceFile[]>;
  loadProjectsById: (ids: ProjectId[], view?: ProjectBatchReadView) => Promise<ProjectSnapshot[]>;
  moveFolder: (
    folderId: string,
    parentFolderId: string | null,
    targetIndex?: number
  ) => Promise<LibraryFolder | null>;
  moveProjects: (
    projectIds: ProjectId[],
    folderId: string | null,
    targetIndex?: number
  ) => Promise<LibraryPlacement[]>;
  renameFolder: (folderId: string, name: string) => Promise<LibraryFolder | null>;
  saveProject: (
    snapshot: ProjectSnapshot,
    options?: ProjectSaveOptions
  ) => Promise<ProjectSaveResult>;
  saveProjectCover: (
    id: ProjectId,
    cover: FileData,
    options?: ProjectWriteOptions
  ) => Promise<SavedProjectMeta>;
  setProjectFavorite: (
    id: ProjectId,
    isFavorite: boolean,
    options?: ProjectWriteOptions
  ) => Promise<SavedProjectMeta>;
  patchProject: (
    id: ProjectId,
    patch: ProjectPatch,
    options?: ProjectWriteOptions
  ) => Promise<SavedProjectMeta>;
  subscribeToProjectRevisions: (
    listener: (event: ProjectRevisionEvent) => void,
    requestCatchUp: () => void
  ) => () => void;
  deleteProject: (id: ProjectId) => Promise<void>;
  exportLibraryBackup: (onProgress?: LibraryExportProgressListener) => Promise<LibraryExportResult>;
  importProject: (data: unknown) => Promise<{ meta: SavedProjectMeta; snapshot: ProjectSnapshot }>;
  importProjectArchive: (
    archive: Blob,
    targetProjectId: ProjectId
  ) => Promise<{ meta: SavedProjectMeta; snapshot: ProjectSnapshot }>;
  exportProject: (id: ProjectId) => Promise<DecodedProjectSnapshotWire | null>;
  touchProject: (id: ProjectId) => Promise<void>;
}
