import type { ProjectWriteOptions, SectionPatch } from '@shared/projectContract';
import {
  buildProjectAnnotationWriteState,
  PROJECT_PATCH_REBASE_MODE,
} from '@shared/projectContract';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IMPORT_REFRESH_WARNING, translateUiMessage as t } from '../../i18n/uiMessages.ts';
import {
  getSupabaseSessionGeneration,
  readSupabaseSession,
  subscribeToSupabaseSession,
} from '../../services/auth/supabaseAuth.ts';
import { pushNousDebugTrace } from '../../services/core/debugTrace.ts';
import { getErrorMessage } from '../../services/core/errorMessage.ts';
import { ensureProjectCover } from '../../services/projects/courseCover.ts';
import { releaseDocumentText } from '../../services/projects/documentText';
import {
  getProjectRequestId,
  HttpProjectRepository,
} from '../../services/projects/httpProjectRepository.ts';
import { recoverLegacyAnnotations } from '../../services/projects/legacyAnnotationRecovery.ts';
import { LibraryArchivePartialImportError } from '../../services/projects/libraryArchive.ts';
import { warnImportRefreshFailed } from '../../services/projects/libraryArchiveDiagnostics.ts';
import {
  importLibraryArchive,
  type LibraryBackupImportResult,
} from '../../services/projects/libraryArchiveImport.ts';
import {
  acknowledgeSectionPatch,
  buildAutosaveSignature,
} from '../../services/projects/persistenceSignature';
import {
  createProjectArchiveBlob,
  getProjectArchiveExtension,
} from '../../services/projects/projectArchive.ts';
import { downloadProjectAssetBytes } from '../../services/projects/projectAssetClient.ts';
import {
  expectProjectImageRevision,
  hasProjectImagesBeforeRevision,
  invalidateProjectImageUrls,
  reconcileProjectImageUrls,
} from '../../services/projects/projectImageUrls.ts';
import {
  type LibraryExportProgressListener,
  type ProjectPersistenceOptions,
  type ProjectSaveResult,
  type ProjectSnapshotWithRevision,
  ProjectStorageError,
  REMOTE_PROJECT_DELETED_MESSAGE,
} from '../../services/projects/projectRepository';
import {
  createProjectSnapshot,
  normalizeStoredProject,
} from '../../services/projects/projectSnapshot';
import { markSyncError, markSyncSaved, markSyncSaving } from '../../services/projects/syncState.ts';
import { prepareSnapshotForHydration } from '../../services/workspace/controller/snapshotHydration.ts';
import { resolvePersistedAppState } from '../../services/workspace/persistence';
import type {
  FileData,
  LearningSection,
  LibraryFolder,
  LibraryPlacement,
  LibraryTree,
  ProjectPatch,
  ProjectRevisionEvent,
  ProjectSnapshot,
  ProjectSource,
  SavedProjectMeta,
  SectionAnnotationArtifactRef,
  StoredLessonVisual,
  WorkspaceDomainState,
} from '../../types';
import { replaceGeneratedVisualPreservingId } from '../../utils/learning/artifacts.ts';
import { findPathNodeById } from '../../utils/learning/pathNodes.ts';
import { createLessonSectionAnnotation } from '../../utils/learning/sectionAnnotations.ts';
import { buildLibraryTree } from '../../utils/library/tree.ts';
import { timestampIso } from '../../utils/time.ts';

const quizWriteOptions = (
  sectionId: string,
  changes: Pick<SectionPatch, 'quizState'>,
  domain: WorkspaceDomainState
): ProjectWriteOptions => {
  if (!changes.quizState) return {};
  const section = findPathNodeById(domain.learningPlan?.modules, sectionId);
  return {
    rebaseMode: PROJECT_PATCH_REBASE_MODE.quiz,
    expectedLessonGenerationRunId:
      section?.kind === 'lesson' ? (section.lastGenerationRunId ?? null) : null,
    expectedQuizState: section?.kind === 'lesson' ? (section.quizState ?? null) : null,
  };
};

interface UseProjectLibraryArgs {
  domainState: WorkspaceDomainState;
  getDomainState?: () => WorkspaceDomainState;
  hydrateSnapshot: (snapshot: ProjectSnapshot) => void;
  setSource: (source: ProjectSource | null) => void;
}

/** Archive rollback requires an acknowledged deletion and handles later reload failures separately. */
export interface ArchiveRollbackDeleteOptions {
  onRefreshError: (error: unknown) => void;
}

interface LibraryRefreshOptions {
  afterImport?: boolean;
  onRefreshError?: ArchiveRollbackDeleteOptions['onRefreshError'];
}

const getStorageErrorMessage = (error: unknown, { logUnexpectedError = true } = {}): string => {
  if (error instanceof ProjectStorageError) return error.message;
  if (logUnexpectedError) console.warn('[Nous] Project storage operation failed', error);
  return t('Operazione non riuscita. Riprova.');
};

const isNavigationOnlyProjectOverride = (overrides: Partial<ProjectSnapshot>): boolean =>
  overrides.activeSectionId !== undefined &&
  Object.keys(overrides).every(key => key === 'activeSectionId' || key === 'state');

const didRebaseOverRemoteRevision = (
  expectedRevision: number | undefined,
  savedRevision: number | undefined
): savedRevision is number =>
  expectedRevision !== undefined &&
  savedRevision !== undefined &&
  savedRevision > expectedRevision + 1;

type PatchableProjectField =
  | 'activeSectionId'
  | 'state'
  | 'isLearnMode'
  | 'source'
  | 'learningPlan'
  | 'userProfile'
  | 'syllabus'
  | 'researchCoursePlan'
  | 'researchDossiersBySectionId'
  | 'documentAssets';

const PATCHABLE_PROJECT_FIELDS: readonly PatchableProjectField[] = [
  'activeSectionId',
  'state',
  'isLearnMode',
  'source',
  'learningPlan',
  'userProfile',
  'syllabus',
  'researchCoursePlan',
  'researchDossiersBySectionId',
  'documentAssets',
];

const buildCurrentProjectPatch = (
  overrides: Partial<ProjectSnapshot>,
  currentDocumentIndex: WorkspaceDomainState['documentIndex'],
  projectId: string
): Record<string, unknown> => {
  const patch: Record<string, unknown> = {};
  for (const field of PATCHABLE_PROJECT_FIELDS) {
    if (overrides[field] !== undefined) patch[field] = overrides[field];
  }
  if (overrides.documentIndex !== undefined) {
    if (overrides.documentIndex === null && currentDocumentIndex != null) {
      console.warn(
        '[Nous][patchCurrentProject] Skipping documentIndex:null patch because in-memory documentIndex is non-null.',
        { projectId }
      );
    } else {
      patch.documentIndex = overrides.documentIndex;
    }
  }
  patch.updatedAt = timestampIso();
  return patch;
};

type PersistSnapshotOptions = ProjectPersistenceOptions;

interface ProjectWriteState {
  batchFailed: boolean;
  batchNeedsAutosave: boolean;
  expectedRevision?: number;
  deletion?: Promise<void>;
  pendingCount: number;
  rebasedRevision?: number;
  reconciliation?: Promise<boolean>;
  queue: Promise<void>;
}

export type ProjectSyncState =
  | { kind: 'idle' }
  | { kind: 'load' | 'write' | 'import'; phase: 'failed' | 'pending'; message?: string }
  | { kind: 'conflict'; message: string }
  | { kind: 'remoteDeleted'; message: string; projectId: string; wasActive: boolean }
  | { kind: 'realtimeDegraded' };

const sortProjects = (projects: SavedProjectMeta[]) =>
  projects
    .slice()
    .sort((a, b) => new Date(b.lastOpenedAt).getTime() - new Date(a.lastOpenedAt).getTime());

const haveSameProjectMetadata = (left: SavedProjectMeta, right: SavedProjectMeta): boolean => {
  const leftKeys = Object.keys(left) as Array<keyof SavedProjectMeta>;
  const rightKeys = Object.keys(right) as Array<keyof SavedProjectMeta>;
  return leftKeys.length === rightKeys.length && leftKeys.every(key => left[key] === right[key]);
};

const haveSameProjectList = (
  left: readonly SavedProjectMeta[],
  right: readonly SavedProjectMeta[]
): boolean =>
  left.length === right.length &&
  left.every((project, index) => haveSameProjectMetadata(project, right[index]));

const isSameStoredProject = (previous: SavedProjectMeta, current?: SavedProjectMeta): boolean => {
  if (!current) return false;
  if (previous.incarnationId && current.incarnationId) {
    return previous.incarnationId === current.incarnationId;
  }
  return (
    current.revision === undefined ||
    previous.revision === undefined ||
    current.revision >= previous.revision
  );
};

export const useProjectLibrary = ({
  domainState,
  getDomainState,
  hydrateSnapshot,
  setSource,
}: UseProjectLibraryArgs) => {
  const [currentProjectId, setCurrentProjectId] = useState<string | null>(null);
  const [libraryFolders, setLibraryFolders] = useState<LibraryFolder[]>([]);
  const [libraryPlacements, setLibraryPlacements] = useState<LibraryPlacement[]>([]);
  const [savedProjects, setSavedProjects] = useState<SavedProjectMeta[]>([]);
  const [isLibraryLoading, setIsLibraryLoading] = useState(true);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [importRefreshWarning, setImportRefreshWarning] = useState<string | null>(null);
  const [projectSyncState, setProjectSyncState] = useState<ProjectSyncState>({
    kind: 'load',
    phase: 'pending',
  });
  const [writeFailureVersion, setWriteFailureVersion] = useState(0);
  const autosaveTimeoutRef = useRef<number | null>(null);
  const attemptedAutosaveSignatureRef = useRef<string | null>(null);
  const handledWriteFailureVersionRef = useRef(0);
  const isProjectHydratedRef = useRef(false);
  const persistentStorageRequestedRef = useRef(false);
  const didLoadInitialStateRef = useRef(false);
  const libraryRefreshVersionRef = useRef(0);
  const committedImportVersionRef = useRef(0);
  const lastPersistedSignatureRef = useRef<string>('');
  const projectWritesRef = useRef(new Map<string, ProjectWriteState>());
  const deletedProjectsRef = useRef(new Map<string, string | undefined>());
  const pendingRemoteRevisionRef = useRef<ProjectRevisionEvent | null>(null);
  const isApplyingRemoteRevisionRef = useRef(false);
  const isRevisionCatchUpActiveRef = useRef(false);
  const revisionCatchUpRequestedRef = useRef(false);
  const requestRevisionCatchUpRef = useRef<() => void>(() => {});
  const processPendingRemoteRevisionRef = useRef<() => Promise<void>>(async () => {});
  const domainStateRef = useRef<WorkspaceDomainState>(domainState);
  const hydrateSnapshotRef = useRef(hydrateSnapshot);
  const setSourceRef = useRef(setSource);
  const savedProjectsRef = useRef<SavedProjectMeta[]>([]);
  const projectListRequestRef = useRef({
    started: 0,
    applied: 0,
    generation: getSupabaseSessionGeneration(),
    projects: [] as SavedProjectMeta[],
  });
  const projectMetadataRef = useRef(
    new Map<string, Pick<ProjectSnapshot, 'title' | 'extensions'>>()
  );
  const pendingImageReconciliationsRef = useRef(
    new Map<
      string,
      {
        controller: AbortController;
        generation: number;
        revision: number;
        inFlight: boolean;
        retryAfterCatchUp: boolean;
      }
    >()
  );
  const loadedProjectRevisionRef = useRef<{ projectId: string | null; revision?: number }>({
    projectId: null,
  });
  const currentProjectIdRef = useRef<string | null>(null);
  useEffect(() => () => releaseDocumentText(currentProjectIdRef.current), []);

  const cancelImageReconciliation = useCallback((projectId: string) => {
    const pending = pendingImageReconciliationsRef.current;
    const reconciliation = pending.get(projectId);
    pending.delete(projectId);
    reconciliation?.controller.abort();
  }, []);

  const retireProjectImages = useCallback(
    (projectId: string) => {
      invalidateProjectImageUrls(projectId);
      cancelImageReconciliation(projectId);
    },
    [cancelImageReconciliation]
  );

  useEffect(() => {
    const pending = pendingImageReconciliationsRef.current;
    const unsubscribe = subscribeToSupabaseSession(() => {
      const generation = getSupabaseSessionGeneration();
      for (const [projectId, reconciliation] of pending) {
        if (reconciliation.generation !== generation) cancelImageReconciliation(projectId);
      }
    });
    return () => {
      unsubscribe();
      for (const projectId of pending.keys()) cancelImageReconciliation(projectId);
    };
  }, [cancelImageReconciliation]);

  const rememberProjectMetadata = useCallback(
    (project: Pick<ProjectSnapshot, 'id' | 'title' | 'extensions'>) => {
      projectMetadataRef.current.set(project.id, {
        title: project.title,
        extensions: project.extensions,
      });
    },
    []
  );

  const projectRepository = useMemo(() => new HttpProjectRepository(), []);
  const projectRepositoryRef = useRef(projectRepository);

  useEffect(() => {
    domainStateRef.current = domainState;
  }, [domainState]);

  useEffect(() => {
    hydrateSnapshotRef.current = hydrateSnapshot;
  }, [hydrateSnapshot]);

  useEffect(() => {
    setSourceRef.current = setSource;
  }, [setSource]);

  useEffect(() => {
    projectRepositoryRef.current = projectRepository;
  }, [projectRepository]);

  const currentProjectMeta = useMemo(
    () => savedProjects.find(project => project.id === currentProjectId) || null,
    [currentProjectId, savedProjects]
  );

  const storeSavedProjects = useCallback((projects: SavedProjectMeta[]) => {
    const sortedProjects = sortProjects(projects);
    if (haveSameProjectList(savedProjectsRef.current, sortedProjects)) {
      return;
    }
    savedProjectsRef.current = sortedProjects;
    setSavedProjects(sortedProjects);
  }, []);

  const libraryTree = useMemo<LibraryTree>(
    () =>
      buildLibraryTree({
        folders: libraryFolders,
        placements: libraryPlacements,
        projects: savedProjects,
      }),
    [libraryFolders, libraryPlacements, savedProjects]
  );

  const getExpectedRevision = useCallback((projectId: string): number | undefined => {
    const writes = projectWritesRef.current.get(projectId);
    if (writes && writes.pendingCount > 0) return writes.expectedRevision;
    if (loadedProjectRevisionRef.current.projectId === projectId) {
      return loadedProjectRevisionRef.current.revision;
    }
    return savedProjectsRef.current.find(project => project.id === projectId)?.revision;
  }, []);

  const reconcileCurrentProjectImages = useCallback(
    (
      projectId: string,
      project: {
        revision: number | undefined;
        snapshot: ProjectSnapshot;
        incarnationId?: string;
      } | null,
      generation: number,
      minimumRevision = 0
    ): boolean => {
      const metadata = savedProjectsRef.current.find(candidate => candidate.id === projectId);
      const knownRevision = Math.max(
        minimumRevision,
        getExpectedRevision(projectId) ?? 0,
        metadata?.revision ?? 0
      );
      if (
        project?.revision === undefined ||
        project.revision < knownRevision ||
        (project.incarnationId &&
          metadata?.incarnationId &&
          project.incarnationId !== metadata.incarnationId) ||
        deletedProjectsRef.current.has(projectId) ||
        generation !== getSupabaseSessionGeneration()
      ) {
        return false;
      }
      reconcileProjectImageUrls(projectId, project.revision, project.snapshot, {
        generation,
        incarnationId: project.incarnationId,
      });
      return true;
    },
    [getExpectedRevision]
  );

  const reconcileImagesAfterProjectWrite = useCallback(
    function reconcileImagesAfterWrite(
      projectId: string,
      savedRevision: number | undefined,
      generation = getSupabaseSessionGeneration()
    ) {
      if (generation !== getSupabaseSessionGeneration()) return;
      const pending = pendingImageReconciliationsRef.current;
      const previous = pending.get(projectId);
      const minimumRevision = savedRevision ?? 0;
      const matching = previous?.generation === generation ? previous : undefined;
      if (matching?.inFlight && matching.revision >= minimumRevision) return;
      expectProjectImageRevision(projectId, minimumRevision, generation);
      const reconciliation = {
        controller: new AbortController(),
        generation,
        revision: Math.max(minimumRevision, matching?.revision ?? 0),
        inFlight: true,
        retryAfterCatchUp: false,
      };
      cancelImageReconciliation(projectId);
      pending.set(projectId, reconciliation);
      const { signal } = reconciliation.controller;
      void projectRepositoryRef.current
        .loadProjectWithRevision(projectId, { signal, waitForSourcePreparation: false })
        .then(project => {
          if (
            pending.get(projectId) === reconciliation &&
            reconcileCurrentProjectImages(projectId, project, generation, reconciliation.revision)
          ) {
            pending.delete(projectId);
          }
        })
        .catch(() => {
          if (!signal.aborted)
            console.warn('[ProjectImage] Could not read the saved image references.');
        })
        .finally(() => {
          reconciliation.inFlight = false;
          if (
            pending.get(projectId) === reconciliation &&
            reconciliation.retryAfterCatchUp &&
            generation === getSupabaseSessionGeneration()
          ) {
            reconcileImagesAfterWrite(projectId, reconciliation.revision, generation);
          }
        });
    },
    [cancelImageReconciliation, reconcileCurrentProjectImages]
  );

  const selectCurrentProject = useCallback((projectId: string | null) => {
    if (currentProjectIdRef.current !== projectId) releaseDocumentText(currentProjectIdRef.current);
    currentProjectIdRef.current = projectId;
    const meta = savedProjectsRef.current.find(project => project.id === projectId);
    loadedProjectRevisionRef.current = { projectId, revision: meta?.revision };
    pendingRemoteRevisionRef.current = null;
    setCurrentProjectId(projectId);
  }, []);

  const invalidateRemoteDeletedProject = useCallback(
    (projectId: string, { recreated = false }: { recreated?: boolean } = {}) => {
      if (deletedProjectsRef.current.has(projectId)) return;

      if (!recreated) {
        const deleted = savedProjectsRef.current.find(project => project.id === projectId);
        deletedProjectsRef.current.set(projectId, deleted?.incarnationId);
      }
      retireProjectImages(projectId);
      const wasActive = currentProjectIdRef.current === projectId;
      if (wasActive) {
        if (autosaveTimeoutRef.current !== null) {
          globalThis.clearTimeout(autosaveTimeoutRef.current);
          autosaveTimeoutRef.current = null;
        }
        attemptedAutosaveSignatureRef.current = null;
        isProjectHydratedRef.current = false;
        pendingRemoteRevisionRef.current = null;
      }
      projectMetadataRef.current.delete(projectId);
      storeSavedProjects(savedProjectsRef.current.filter(project => project.id !== projectId));
      setLibraryPlacements(placements =>
        placements.filter(placement => placement.projectId !== projectId)
      );
      if (wasActive) {
        selectCurrentProject(null);
      }

      const message = t(REMOTE_PROJECT_DELETED_MESSAGE);
      setStorageError(message);
      setProjectSyncState({ kind: 'remoteDeleted', message, projectId, wasActive });
      markSyncError();
    },
    [retireProjectImages, selectCurrentProject, storeSavedProjects]
  );

  const reconcileCachedImageMembership = useCallback(
    (previousProjects: SavedProjectMeta[], projects: SavedProjectMeta[], generation: number) => {
      const currentProjects = new Map(projects.map(project => [project.id, project]));
      for (const previous of previousProjects) {
        const current = currentProjects.get(previous.id);
        if (isSameStoredProject(previous, current)) continue;
        if (current && previous.id === currentProjectIdRef.current) {
          invalidateRemoteDeletedProject(previous.id, { recreated: true });
        } else retireProjectImages(previous.id);
      }
      for (const [projectId, pending] of [...pendingImageReconciliationsRef.current]) {
        if (!currentProjects.has(projectId) || pending.generation !== generation) {
          cancelImageReconciliation(projectId);
        } else if (pending.inFlight) {
          pending.retryAfterCatchUp = true;
        } else {
          reconcileImagesAfterProjectWrite(projectId, pending.revision, generation);
        }
      }
    },
    [
      cancelImageReconciliation,
      invalidateRemoteDeletedProject,
      reconcileImagesAfterProjectWrite,
      retireProjectImages,
    ]
  );

  const acceptListedProject = useCallback(({ id, incarnationId }: SavedProjectMeta) => {
    const deleted = deletedProjectsRef.current;
    if (!deleted.has(id)) return true;
    const deletedIncarnation = deleted.get(id);
    if (!deletedIncarnation || !incarnationId || deletedIncarnation === incarnationId) return false;
    deleted.delete(id);
    return true;
  }, []);

  const refreshProjectList = useCallback(async () => {
    const refreshVersion = libraryRefreshVersionRef.current;
    const generation = getSupabaseSessionGeneration();
    const projectsAtRequest = savedProjectsRef.current;
    const requests = projectListRequestRef.current;
    const request = ++requests.started;
    const listedProjects = await projectRepositoryRef.current.listProjects();
    if (
      refreshVersion !== libraryRefreshVersionRef.current ||
      generation !== getSupabaseSessionGeneration() ||
      request < requests.applied
    ) {
      return;
    }
    const projects = listedProjects.filter(acceptListedProject);
    const previousProjects = new Map(projectsAtRequest.map(project => [project.id, project]));
    if (requests.generation === generation) {
      for (const project of requests.projects) previousProjects.set(project.id, project);
    }
    requests.applied = request;
    requests.generation = generation;
    requests.projects = projects;
    reconcileCachedImageMembership([...previousProjects.values()], projects, generation);
    storeSavedProjects(projects);
    for (const { id, revision } of projects) {
      if (
        id !== currentProjectIdRef.current &&
        revision !== undefined &&
        hasProjectImagesBeforeRevision(id, revision)
      ) {
        reconcileImagesAfterProjectWrite(id, revision, generation);
      }
    }
    return { projects, refreshVersion, generation, request };
  }, [
    acceptListedProject,
    reconcileCachedImageMembership,
    reconcileImagesAfterProjectWrite,
    storeSavedProjects,
  ]);

  const refreshSavedProjects = useCallback(async (): Promise<void> => {
    const refreshed = await refreshProjectList();
    if (
      refreshed?.refreshVersion !== libraryRefreshVersionRef.current ||
      refreshed.generation !== getSupabaseSessionGeneration() ||
      refreshed.request !== projectListRequestRef.current.applied
    ) {
      return;
    }
    setProjectSyncState(current =>
      current.kind === 'realtimeDegraded' ? { kind: 'idle' } : current
    );
    const { projects } = refreshed;
    const projectId = currentProjectIdRef.current;
    if (!projectId) {
      setStorageError(current => (current === t(REMOTE_PROJECT_DELETED_MESSAGE) ? current : null));
      return;
    }

    const remoteMeta = projects.find(project => project.id === projectId);
    const loadedRevision = loadedProjectRevisionRef.current.revision;
    if (!remoteMeta) {
      if (loadedRevision !== undefined) {
        if (projectWritesRef.current.get(projectId)?.deletion !== undefined) {
          setStorageError(null);
          return;
        }
        invalidateRemoteDeletedProject(projectId);
        return;
      }
    } else if (
      remoteMeta.revision !== undefined &&
      (loadedRevision === undefined || remoteMeta.revision > loadedRevision)
    ) {
      const pendingRevision = pendingRemoteRevisionRef.current?.revision || 0;
      if (remoteMeta.revision > pendingRevision) {
        pendingRemoteRevisionRef.current = {
          projectId,
          revision: remoteMeta.revision,
        };
      }
    }
    setStorageError(null);
    await processPendingRemoteRevisionRef.current();
  }, [invalidateRemoteDeletedProject, refreshProjectList]);

  const refreshLibraryOrganization = useCallback(async () => {
    const refreshVersion = libraryRefreshVersionRef.current;
    const [folders, placements] = await Promise.all([
      projectRepositoryRef.current.listFolders(),
      projectRepositoryRef.current.listPlacements(),
    ]);
    if (refreshVersion !== libraryRefreshVersionRef.current) return;
    setLibraryFolders(folders);
    setLibraryPlacements(placements);
  }, []);

  const refreshLibraryState = useCallback(
    async (options?: LibraryRefreshOptions) => {
      const refreshVersion = ++libraryRefreshVersionRef.current;
      if (options?.afterImport) {
        setStorageError(null);
        setImportRefreshWarning(t(IMPORT_REFRESH_WARNING));
      }
      if (options?.afterImport !== undefined) {
        setProjectSyncState(current =>
          current.kind === 'import'
            ? {
                kind: 'load',
                phase: 'pending',
                message: options.afterImport ? t(IMPORT_REFRESH_WARNING) : undefined,
              }
            : current
        );
      }
      try {
        const reads = await Promise.allSettled([
          refreshSavedProjects(),
          refreshLibraryOrganization(),
        ]);
        const failedRead = reads.find(read => read.status === 'rejected');
        if (failedRead) throw failedRead.reason;
        if (refreshVersion !== libraryRefreshVersionRef.current) return;
        setImportRefreshWarning(null);
        setProjectSyncState(current => (current.kind === 'load' ? { kind: 'idle' } : current));
      } catch (error) {
        // Rollback diagnostics belong to this read even when a newer refresh owns the state.
        const reportRefreshError = options?.onRefreshError;
        reportRefreshError?.(error);
        if (refreshVersion !== libraryRefreshVersionRef.current) return;
        if (options?.afterImport) {
          const message = t(IMPORT_REFRESH_WARNING);
          setImportRefreshWarning(message);
          setProjectSyncState({ kind: 'load', message, phase: 'failed' });
        } else {
          const message = getStorageErrorMessage(error, {
            logUnexpectedError: !reportRefreshError,
          });
          setProjectSyncState(current =>
            current.kind === 'load' && current.phase === 'pending'
              ? { ...current, message: current.message ?? message, phase: 'failed' }
              : current
          );
        }
        if (!reportRefreshError) throw error;
      }
    },
    [refreshLibraryOrganization, refreshSavedProjects]
  );

  const syncProjectMeta = useCallback(
    (meta: SavedProjectMeta) => {
      const previousProjects = savedProjectsRef.current;
      const previous = previousProjects.find(project => project.id === meta.id);
      if (!previous && meta.revision !== undefined) {
        // A list requested before the first save cannot establish whether this course exists.
        const lists = projectListRequestRef.current;
        lists.applied = ++lists.started;
        if (isRevisionCatchUpActiveRef.current) requestRevisionCatchUpRef.current();
      }
      const incarnationId = meta.incarnationId ?? previous?.incarnationId;
      const nextProjects = previousProjects.filter(project => project.id !== meta.id);
      nextProjects.push(incarnationId === undefined ? meta : { ...meta, incarnationId });
      storeSavedProjects(nextProjects);
      const writes = projectWritesRef.current.get(meta.id);
      if (writes && !didRebaseOverRemoteRevision(writes.expectedRevision, meta.revision)) {
        writes.expectedRevision = meta.revision;
      }
      // A narrow rebased write does not make the local snapshot include remote edits.
      // Keep its optimistic concurrency baseline until those edits are hydrated.
      if (
        loadedProjectRevisionRef.current.projectId === meta.id &&
        !didRebaseOverRemoteRevision(loadedProjectRevisionRef.current.revision, meta.revision)
      ) {
        loadedProjectRevisionRef.current = { projectId: meta.id, revision: meta.revision };
      }
    },
    [storeSavedProjects]
  );

  const completeProjectHydration = useCallback(
    ({ revision, snapshot }: ProjectSnapshotWithRevision) => {
      if (currentProjectIdRef.current !== snapshot.id) return;

      const currentMeta = savedProjectsRef.current.find(project => project.id === snapshot.id);
      loadedProjectRevisionRef.current = { projectId: snapshot.id, revision };
      if (
        pendingRemoteRevisionRef.current?.projectId === snapshot.id &&
        pendingRemoteRevisionRef.current.revision <= revision
      ) {
        pendingRemoteRevisionRef.current = null;
      }
      if (currentMeta && (currentMeta.revision === undefined || revision > currentMeta.revision)) {
        syncProjectMeta({ ...currentMeta, revision });
      }
      lastPersistedSignatureRef.current = buildAutosaveSignature(snapshot);
      isProjectHydratedRef.current = true;
      setStorageError(null);
      void processPendingRemoteRevisionRef.current();
    },
    [syncProjectMeta]
  );

  const getProjectWriteState = useCallback((projectId: string): ProjectWriteState => {
    const existing = projectWritesRef.current.get(projectId);
    if (existing) return existing;

    const created: ProjectWriteState = {
      batchFailed: false,
      batchNeedsAutosave: false,
      pendingCount: 0,
      queue: Promise.resolve(),
    };
    projectWritesRef.current.set(projectId, created);
    return created;
  }, []);

  const runDeletionAwareProjectAction = useCallback(
    async <T>(projectId: string, operation: () => Promise<T>): Promise<T> => {
      try {
        return await operation();
      } catch (error) {
        if (error instanceof ProjectStorageError && error.code === 'project-deleted') {
          invalidateRemoteDeletedProject(projectId);
          throw new ProjectStorageError(t(REMOTE_PROJECT_DELETED_MESSAGE), 'project-deleted');
        }
        throw error;
      }
    },
    [invalidateRemoteDeletedProject]
  );

  const applyPersistedProjectRevision = useCallback(
    async ({
      projectId,
      revision,
      acceptNewerRevision = false,
    }: {
      projectId: string;
      revision: number;
      acceptNewerRevision?: boolean;
    }): Promise<boolean> => {
      const adopt = async (attempt: number): Promise<boolean> => {
        const generation = getSupabaseSessionGeneration();
        const queuedAt = performance.now();
        await getProjectWriteState(projectId).queue;
        const queueWaitMs = performance.now() - queuedAt;
        if (currentProjectIdRef.current !== projectId) return false;

        const localSignature = buildAutosaveSignature(domainStateRef.current);
        if (localSignature !== lastPersistedSignatureRef.current) {
          throw new ProjectStorageError(
            'Il corso contiene modifiche locali non ancora sincronizzate. Attendi il salvataggio e riprova.',
            'revision-conflict'
          );
        }

        const persisted = await projectRepositoryRef.current.loadProjectWithRevision(projectId);
        if (
          generation !== getSupabaseSessionGeneration() ||
          currentProjectIdRef.current !== projectId
        ) {
          return false;
        }
        if (!persisted) {
          invalidateRemoteDeletedProject(projectId);
          return false;
        }
        pushNousDebugTrace('project:queue', {
          requestId: getProjectRequestId(persisted.snapshot),
          queueWaitMs,
        });
        if (persisted.revision < revision) {
          throw new ProjectStorageError(
            'La lezione è stata salvata, ma non è stato possibile ricaricare la revisione aggiornata.',
            'persistence-failed'
          );
        }
        if (buildAutosaveSignature(domainStateRef.current) !== localSignature) {
          // The learner edited while the snapshot loaded, so the write that moved the signature
          // belongs to this session. Drain it and adopt again instead of reporting a conflict.
          if (attempt === 0) return adopt(1);
          throw new ProjectStorageError(
            'Il corso è cambiato durante la sincronizzazione. Attendi il salvataggio e riprova.',
            'revision-conflict'
          );
        }

        const currentMeta = savedProjectsRef.current.find(project => project.id === projectId);
        const latestKnownRevision = Math.max(
          loadedProjectRevisionRef.current.projectId === projectId
            ? loadedProjectRevisionRef.current.revision || 0
            : 0,
          currentMeta?.revision || 0,
          pendingRemoteRevisionRef.current?.projectId === projectId
            ? pendingRemoteRevisionRef.current.revision
            : 0
        );
        if (persisted.revision < latestKnownRevision) return false;

        const hydrateStarted = performance.now();
        const hydratedSnapshot = prepareSnapshotForHydration(persisted.snapshot);
        rememberProjectMetadata(hydratedSnapshot);
        reconcileCurrentProjectImages(projectId, persisted, generation);
        if (
          currentMeta &&
          (currentMeta.revision === undefined || persisted.revision > currentMeta.revision)
        ) {
          syncProjectMeta({ ...currentMeta, revision: persisted.revision });
        }
        loadedProjectRevisionRef.current = { projectId, revision: persisted.revision };
        if (
          pendingRemoteRevisionRef.current?.projectId === projectId &&
          pendingRemoteRevisionRef.current.revision <= persisted.revision
        ) {
          pendingRemoteRevisionRef.current = null;
        }
        lastPersistedSignatureRef.current = buildAutosaveSignature(hydratedSnapshot);
        hydrateSnapshotRef.current(hydratedSnapshot);
        pushNousDebugTrace('project:hydrate', {
          requestId: getProjectRequestId(persisted.snapshot),
          durationMs: performance.now() - hydrateStarted,
        });
        setStorageError(null);
        // Course recovery may open newer work; lesson results still require their exact revision.
        return acceptNewerRevision || persisted.revision === revision;
      };
      return adopt(0);
    },
    [
      getProjectWriteState,
      invalidateRemoteDeletedProject,
      reconcileCurrentProjectImages,
      rememberProjectMetadata,
      syncProjectMeta,
    ]
  );

  const reconcileRebasedProjectWrites = useCallback(
    async (projectId: string): Promise<void> => {
      const writeState = getProjectWriteState(projectId);
      if (writeState.reconciliation !== undefined) await writeState.reconciliation;
      const revision = writeState.rebasedRevision;
      if (writeState.pendingCount > 0 || writeState.batchFailed || revision === undefined) return;
      if ((getExpectedRevision(projectId) ?? 0) < revision) {
        const reconciliation = applyPersistedProjectRevision({ projectId, revision });
        writeState.reconciliation = reconciliation;
        try {
          await reconciliation;
        } finally {
          delete writeState.reconciliation;
        }
      }
      if ((getExpectedRevision(projectId) ?? 0) >= (writeState.rebasedRevision ?? revision))
        delete writeState.rebasedRevision;
    },
    [applyPersistedProjectRevision, getExpectedRevision, getProjectWriteState]
  );

  const runTrackedProjectWrite = useCallback(
    async (
      projectId: string,
      operation: () => Promise<SavedProjectMeta>,
      retryFullSnapshotOnFailure = true
    ) => {
      const writeState = getProjectWriteState(projectId);
      const pendingDeletion = writeState.deletion;
      if (pendingDeletion !== undefined) {
        try {
          await pendingDeletion;
          return null;
        } catch {
          if (deletedProjectsRef.current.has(projectId)) return null;
          // The project still exists, so the queued write can continue.
        }
      }
      const assertProjectNotDeleted = () => {
        if (deletedProjectsRef.current.has(projectId)) {
          throw new ProjectStorageError(t(REMOTE_PROJECT_DELETED_MESSAGE), 'project-deleted');
        }
      };
      assertProjectNotDeleted();

      if (writeState.pendingCount === 0) {
        // Queued snapshots retain this baseline even if another course becomes selected.
        writeState.expectedRevision = getExpectedRevision(projectId);
        writeState.batchFailed = false;
        writeState.batchNeedsAutosave = false;
      }
      writeState.pendingCount += 1;
      setProjectSyncState({ kind: 'write', phase: 'pending' });
      const queuedAt = performance.now();
      const queuedWrite = writeState.queue.then(async () => {
        const queueWaitMs = performance.now() - queuedAt;
        try {
          assertProjectNotDeleted();
          const meta = await operation();
          pushNousDebugTrace('project:queue', {
            requestId: getProjectRequestId(meta),
            queueWaitMs,
          });
          assertProjectNotDeleted();
          syncProjectMeta(meta);
          return meta;
        } catch (error) {
          writeState.batchFailed = true;
          if (error instanceof ProjectStorageError && error.code === 'project-deleted') {
            writeState.batchNeedsAutosave = false;
            invalidateRemoteDeletedProject(projectId);
            throw new ProjectStorageError(t(REMOTE_PROJECT_DELETED_MESSAGE), 'project-deleted');
          }
          if (retryFullSnapshotOnFailure) {
            writeState.batchNeedsAutosave = true;
          }
          const message = getStorageErrorMessage(error);
          setProjectSyncState(
            error instanceof ProjectStorageError && error.code === 'revision-conflict'
              ? { kind: 'conflict', message }
              : { kind: 'write', message, phase: 'failed' }
          );
          throw error;
        } finally {
          writeState.pendingCount -= 1;
          if (
            writeState.pendingCount === 0 &&
            writeState.batchFailed &&
            writeState.batchNeedsAutosave
          ) {
            setWriteFailureVersion(version => version + 1);
          }
          if (writeState.pendingCount === 0 && !writeState.batchFailed) {
            setProjectSyncState(current =>
              current.kind === 'remoteDeleted' ? current : { kind: 'idle' }
            );
          }
          globalThis.setTimeout(() => {
            void processPendingRemoteRevisionRef.current();
          }, 0);
        }
      });
      writeState.queue = queuedWrite.then(
        () => undefined,
        () => undefined
      );
      return queuedWrite;
    },
    [getExpectedRevision, getProjectWriteState, invalidateRemoteDeletedProject, syncProjectMeta]
  );

  const saveStoredProjectCover = useCallback(
    async (projectId: string, cover: FileData): Promise<void> => {
      if (deletedProjectsRef.current.has(projectId)) return;
      await runTrackedProjectWrite(
        projectId,
        () =>
          projectRepositoryRef.current.saveProjectCover(projectId, cover, {
            expectedRevision: getExpectedRevision(projectId),
          }),
        false
      );
    },
    [getExpectedRevision, runTrackedProjectWrite]
  );

  const requestPersistentStorage = useCallback(async () => {
    if (persistentStorageRequestedRef.current) {
      return;
    }

    persistentStorageRequestedRef.current = true;

    if (
      globalThis.window === undefined ||
      !globalThis.isSecureContext ||
      !navigator.storage?.persist
    ) {
      return;
    }

    try {
      await navigator.storage.persist();
    } catch {
      // Best effort only.
    }
  }, []);

  const buildSnapshotFromDomain = useCallback(
    (overrides?: Partial<ProjectSnapshot>): ProjectSnapshot | null => {
      const projectId = overrides?.id || currentProjectId;
      if (!projectId) {
        return null;
      }

      const extensions = projectMetadataRef.current.get(projectId)?.extensions;
      return createProjectSnapshot({
        id: projectId,
        title: overrides?.title ?? projectMetadataRef.current.get(projectId)?.title,
        extensions:
          extensions || overrides?.extensions
            ? { ...extensions, ...overrides?.extensions }
            : undefined,
        version: overrides?.version,
        sourceKind: overrides?.sourceKind || currentProjectMeta?.sourceKind || undefined,
        state: overrides?.state || resolvePersistedAppState(domainState),
        source: overrides?.source !== undefined ? overrides.source : domainState.source,
        learningPlan:
          overrides?.learningPlan !== undefined ? overrides.learningPlan : domainState.learningPlan,
        documentAssets:
          overrides?.documentAssets !== undefined
            ? overrides.documentAssets
            : domainState.documentAssets,
        documentIndex:
          overrides?.documentIndex !== undefined
            ? overrides.documentIndex
            : domainState.documentIndex,
        isLearnMode: overrides?.isLearnMode ?? domainState.isLearnMode,
        userProfile:
          overrides?.userProfile !== undefined ? overrides.userProfile : domainState.userProfile,
        syllabus: overrides?.syllabus ?? domainState.syllabus,
        researchCoursePlan:
          overrides?.researchCoursePlan !== undefined
            ? overrides.researchCoursePlan
            : domainState.researchCoursePlan,
        researchDossiersBySectionId:
          overrides?.researchDossiersBySectionId ?? domainState.researchDossiersBySectionId,
        activeSectionId:
          overrides?.activeSectionId !== undefined
            ? overrides.activeSectionId
            : domainState.activeSectionId,
        createdAt: overrides?.createdAt || currentProjectMeta?.createdAt,
        updatedAt: overrides?.updatedAt || timestampIso(),
        lastOpenedAt: overrides?.lastOpenedAt || currentProjectMeta?.lastOpenedAt,
      });
    },
    [currentProjectId, currentProjectMeta, domainState]
  );

  // Records a completed save of the selected project as its persisted baseline, adopting
  // the server's detached source when the workspace still shows the saved source.
  const adoptSavedSnapshotBaseline = useCallback(
    (snapshot: ProjectSnapshot, detachedSnapshot: ProjectSnapshot | undefined) => {
      let savedBaseline = snapshot;
      if (detachedSnapshot && domainStateRef.current.source === snapshot.source) {
        savedBaseline = { ...snapshot, source: detachedSnapshot.source };
        lastPersistedSignatureRef.current = buildAutosaveSignature(savedBaseline);
        setSourceRef.current(detachedSnapshot.source);
      }
      const writeState = getProjectWriteState(snapshot.id);
      if (writeState.pendingCount === 0 && !writeState.batchFailed) {
        setStorageError(null);
        lastPersistedSignatureRef.current = buildAutosaveSignature(savedBaseline);
      }
    },
    [getProjectWriteState]
  );

  const persistSnapshot = useCallback(
    async (snapshot: ProjectSnapshot, options: PersistSnapshotOptions = {}) => {
      // Anti-data-loss guard: se è uno scrivimento di un progetto già esistente con
      // sourceFile registrata in meta ma lo snapshot ha source nullo, evitiamo di
      // sovrascrivere il PDF persistito. (Non blocca il primo salvataggio: se non c'è
      // ancora una meta, non c'è nulla da proteggere.)
      const matchingMeta = savedProjectsRef.current.find(project => project.id === snapshot.id);
      if (matchingMeta?.hasSourceFile && snapshot.source == null) {
        console.warn(
          '[Nous][persistSnapshot] Aborted: snapshot.source is null but stored meta reports a source. Refusing to overwrite stored source.',
          { projectId: snapshot.id, sourceKind: matchingMeta.sourceKind }
        );
        return null;
      }

      // A save that settles after the user selected another project must not touch that
      // project. Saves for a project not yet selected (backup import) still report errors.
      const selectedAtStart = currentProjectIdRef.current;
      const imageCacheGeneration = getSupabaseSessionGeneration();
      const isSupersededBySelection = () =>
        currentProjectIdRef.current !== selectedAtStart &&
        currentProjectIdRef.current !== snapshot.id;
      try {
        let detachedSnapshot: ProjectSnapshot | undefined;
        const meta = await runTrackedProjectWrite(
          snapshot.id,
          async () => {
            const saved = await projectRepositoryRef.current.saveProject(snapshot, {
              archiveFile: options.archiveFile,
              sourceFiles: options.sourceFiles,
              signal: options.signal,
              onSourceProgress: options.onSourceProgress,
              expectedRevision: getExpectedRevision(snapshot.id),
            });
            detachedSnapshot = saved.snapshot;
            return saved.meta;
          },
          false
        );
        if (!meta) return null;
        rememberProjectMetadata(detachedSnapshot || snapshot);
        reconcileCurrentProjectImages(
          snapshot.id,
          {
            incarnationId: meta.incarnationId,
            revision: meta.revision,
            snapshot: detachedSnapshot || snapshot,
          },
          imageCacheGeneration
        );
        if (currentProjectIdRef.current === snapshot.id) {
          adoptSavedSnapshotBaseline(snapshot, detachedSnapshot);
        }
        if (!matchingMeta) {
          void ensureProjectCover({
            loadCover: projectId => projectRepositoryRef.current.loadProjectCover(projectId),
            projectId: meta.id,
            saveCover: saveStoredProjectCover,
            title: meta.title,
          }).catch(error => {
            console.warn('[Nous] Course cover generation deferred.', error);
          });
        }
        void requestPersistentStorage();
        return {
          meta,
          snapshot: detachedSnapshot || snapshot,
        } satisfies ProjectSaveResult;
      } catch (error) {
        if (!isSupersededBySelection()) {
          const message = getStorageErrorMessage(error);
          setStorageError(message);
          markSyncError();
        }
        if (options.throwOnError) {
          throw error;
        }
        return null;
      }
    },
    [
      adoptSavedSnapshotBaseline,
      reconcileCurrentProjectImages,
      rememberProjectMetadata,
      getExpectedRevision,
      requestPersistentStorage,
      runTrackedProjectWrite,
      saveStoredProjectCover,
    ]
  );

  const saveCurrentProject = useCallback(
    async (overrides?: Partial<ProjectSnapshot>, options?: PersistSnapshotOptions) => {
      const snapshot = buildSnapshotFromDomain(overrides);
      if (!snapshot) {
        return null;
      }

      // Anti-data-loss guard: se la meta dice che il progetto HA un source ma lo
      // snapshot in memoria è null (e l'override non sta ricollegando esplicitamente),
      // abortiamo. Meglio uno scrivimento mancato che un PUT che azzera il PDF in DB.
      if (
        currentProjectMeta?.hasSourceFile &&
        snapshot.source == null &&
        overrides?.source === undefined
      ) {
        console.warn(
          '[Nous][saveCurrentProject] Aborted: snapshot.source is null but project meta reports a source. Refusing to overwrite stored source.',
          { projectId: snapshot.id, sourceKind: currentProjectMeta.sourceKind }
        );
        return null;
      }

      const saved = await persistSnapshot(snapshot, options);
      return saved;
    },
    [buildSnapshotFromDomain, currentProjectMeta, persistSnapshot]
  );

  /**
   * patchCurrentProject — sends a granular PATCH instead of a full snapshot PUT.
   * Use this for small targeted saves from controllers (section completion, active
   * section change). Async workflows can pass the project they started from so
   * a later selection change cannot redirect their write. Requires overrides —
   * calling without overrides is an error. No sync indicator (background).
   */
  const patchCurrentProject = useCallback(
    async (
      overrides?: Partial<ProjectSnapshot>,
      originatingProjectId: string | null = currentProjectIdRef.current
    ): Promise<SavedProjectMeta | null> => {
      const selectedProjectId = originatingProjectId;
      if (!selectedProjectId || !overrides) {
        return null;
      }

      const patch = buildCurrentProjectPatch(
        overrides,
        domainStateRef.current.documentIndex,
        selectedProjectId
      );

      let expectedRevision: number | undefined;
      const rebaseMode = isNavigationOnlyProjectOverride(overrides)
        ? PROJECT_PATCH_REBASE_MODE.navigation
        : undefined;
      const persistedSignature = buildAutosaveSignature({
        ...domainStateRef.current,
        ...overrides,
      });
      try {
        const meta = await runTrackedProjectWrite(selectedProjectId, async () => {
          expectedRevision = getExpectedRevision(selectedProjectId);
          const saved = await projectRepositoryRef.current.patchProject(selectedProjectId, patch, {
            expectedRevision,
            ...(rebaseMode === undefined ? {} : { rebaseMode }),
          });
          if (
            currentProjectIdRef.current === selectedProjectId &&
            rebaseMode &&
            lastPersistedSignatureRef.current
          ) {
            lastPersistedSignatureRef.current = JSON.stringify({
              ...JSON.parse(lastPersistedSignatureRef.current),
              activeSectionId: overrides.activeSectionId,
            });
          }
          return saved;
        });
        if (!meta) return null;
        const writeState = getProjectWriteState(selectedProjectId);
        if (
          currentProjectIdRef.current === selectedProjectId &&
          writeState.pendingCount === 0 &&
          !writeState.batchFailed
        ) {
          setStorageError(null);
          if (!rebaseMode) lastPersistedSignatureRef.current = persistedSignature;
        }
        const savedRevision = meta.revision;
        if (rebaseMode && didRebaseOverRemoteRevision(expectedRevision, savedRevision)) {
          writeState.rebasedRevision = savedRevision;
        }
        await reconcileRebasedProjectWrites(selectedProjectId);
        void requestPersistentStorage();
        return meta;
      } catch (error) {
        if (currentProjectIdRef.current === selectedProjectId) {
          const message = getStorageErrorMessage(error);
          setStorageError(message);
        }
        return null;
      }
    },
    [
      getExpectedRevision,
      getProjectWriteState,
      reconcileRebasedProjectWrites,
      requestPersistentStorage,
      runTrackedProjectWrite,
    ]
  );

  /** Persists learner edits through the project's ordered revision stream. */
  const patchSectionLearnerState = useCallback(
    async (
      sectionId: string,
      changes: Pick<SectionPatch, 'annotations' | 'quizState' | 'content' | 'generatedVisuals'>,
      domainChange?: { before: WorkspaceDomainState; after: WorkspaceDomainState }
    ): Promise<boolean> => {
      if (!currentProjectId) return false;
      const selectedProjectId = currentProjectId;
      const generation = getSupabaseSessionGeneration();
      const patch: ProjectPatch = {
        section: { sectionId, ...changes },
        updatedAt: timestampIso(),
      };

      const before = domainChange?.before ?? domainStateRef.current;
      const after = domainChange?.after ?? domainStateRef.current;
      const previousSignature = buildAutosaveSignature(before);
      const persistedSignature = buildAutosaveSignature(after);
      const section = findPathNodeById(before.learningPlan?.modules, sectionId);
      const annotationRebase =
        changes.annotations !== undefined &&
        changes.content === undefined &&
        changes.quizState === undefined &&
        previousSignature === lastPersistedSignatureRef.current &&
        section?.kind === 'lesson' &&
        getDomainState !== undefined &&
        buildAutosaveSignature(getDomainState()) ===
          acknowledgeSectionPatch(lastPersistedSignatureRef.current, { sectionId, ...changes });
      const writeOptions: ProjectWriteOptions = annotationRebase
        ? {
            rebaseMode: PROJECT_PATCH_REBASE_MODE.annotations,
            expectedAnnotationState: buildProjectAnnotationWriteState(section),
          }
        : quizWriteOptions(sectionId, changes, before);
      let expectedRevision: number | undefined;
      let annotationCommitted = false;
      try {
        markSyncSaving();
        const meta = await runTrackedProjectWrite(selectedProjectId, async () => {
          expectedRevision = getExpectedRevision(selectedProjectId);
          const saved = await projectRepositoryRef.current.patchProject(selectedProjectId, patch, {
            expectedRevision,
            ...writeOptions,
          });
          if (
            currentProjectIdRef.current === selectedProjectId &&
            (domainChange === undefined || lastPersistedSignatureRef.current === previousSignature)
          ) {
            lastPersistedSignatureRef.current = domainChange
              ? persistedSignature
              : acknowledgeSectionPatch(lastPersistedSignatureRef.current, {
                  sectionId,
                  ...changes,
                });
          }
          return saved;
        });
        if (!meta) return false;
        if (changes.generatedVisuals !== undefined) {
          reconcileImagesAfterProjectWrite(selectedProjectId, meta.revision, generation);
        }
        annotationCommitted = annotationRebase;
        if (currentProjectIdRef.current !== selectedProjectId) return true;

        const writeState = getProjectWriteState(selectedProjectId);
        const savedRevision = meta.revision;
        if (
          writeOptions.rebaseMode &&
          didRebaseOverRemoteRevision(expectedRevision, savedRevision)
        ) {
          writeState.rebasedRevision = savedRevision;
        }
        if (writeState.pendingCount === 0 && !writeState.batchFailed) {
          setStorageError(null);
          await reconcileRebasedProjectWrites(selectedProjectId);
          markSyncSaved();
        } else {
          markSyncError();
        }
        return true;
      } catch (error) {
        if (currentProjectIdRef.current === selectedProjectId) {
          const message = getStorageErrorMessage(error);
          setStorageError(message);
          markSyncError();
        }
        // A failed catch-up must not turn a committed annotation into a failed Save.
        return annotationCommitted;
      }
    },
    [
      currentProjectId,
      getExpectedRevision,
      getDomainState,
      getProjectWriteState,
      reconcileImagesAfterProjectWrite,
      reconcileRebasedProjectWrites,
      runTrackedProjectWrite,
    ]
  );

  const patchSectionAnnotations = useCallback(
    (
      sectionId: string,
      annotations: unknown,
      content?: string,
      generatedVisuals?: LearningSection['generatedVisuals']
    ) =>
      patchSectionLearnerState(sectionId, {
        annotations: annotations as unknown[],
        content,
        generatedVisuals,
      }),
    [patchSectionLearnerState]
  );

  const patchSectionLessonContent = useCallback(
    async (
      sectionId: string,
      patchValue: Partial<
        Pick<
          LearningSection,
          | 'content'
          | 'contentBlocks'
          | 'generationWarnings'
          | 'generatedVisuals'
          | 'imageRefs'
          | 'instructionPacks'
          | 'learningAids'
          | 'quiz'
          | 'visualPlanningDecision'
        >
      >,
      projectPatch: Partial<ProjectSnapshot> = {}
    ): Promise<boolean> => {
      if (!currentProjectId) return true;
      const selectedProjectId = currentProjectId;
      const generation = getSupabaseSessionGeneration();

      const patch: ProjectPatch = {
        ...(projectPatch as ProjectPatch),
        section: { sectionId, ...patchValue },
        updatedAt: timestampIso(),
      };

      const persistedSignature = buildAutosaveSignature(domainStateRef.current);
      try {
        const meta = await runTrackedProjectWrite(selectedProjectId, () =>
          projectRepositoryRef.current.patchProject(selectedProjectId, patch, {
            expectedRevision: getExpectedRevision(selectedProjectId),
          })
        );
        if (!meta) return false;
        if (
          patchValue.generatedVisuals !== undefined ||
          projectPatch.documentAssets !== undefined
        ) {
          reconcileImagesAfterProjectWrite(selectedProjectId, meta.revision, generation);
        }
        const writeState = getProjectWriteState(selectedProjectId);
        if (
          currentProjectIdRef.current === selectedProjectId &&
          writeState.pendingCount === 0 &&
          !writeState.batchFailed
        ) {
          setStorageError(null);
          lastPersistedSignatureRef.current = persistedSignature;
        }
        void requestPersistentStorage();
        return true;
      } catch (error) {
        if (currentProjectIdRef.current === selectedProjectId) {
          const message = getStorageErrorMessage(error);
          setStorageError(message);
        }
        return false;
      }
    },
    [
      currentProjectId,
      getExpectedRevision,
      getProjectWriteState,
      reconcileImagesAfterProjectWrite,
      requestPersistentStorage,
      runTrackedProjectWrite,
    ]
  );

  const saveLessonArtifactNote = useCallback(
    async ({
      generatedVisuals,
      lessonId,
      note,
      projectId,
      artifactRefs,
    }: {
      artifactRefs?: SectionAnnotationArtifactRef[];
      generatedVisuals?: LearningSection['generatedVisuals'];
      lessonId: string;
      note: string;
      projectId: string;
    }): Promise<{ annotationId?: string; error?: string; saved: boolean }> => {
      let annotationId: string | undefined;
      try {
        const generation = getSupabaseSessionGeneration();
        const meta = await runTrackedProjectWrite(projectId, async () => {
          const persisted = await projectRepositoryRef.current.loadProjectWithRevision(projectId);
          if (!persisted) {
            invalidateRemoteDeletedProject(projectId);
            throw new ProjectStorageError(t(REMOTE_PROJECT_DELETED_MESSAGE), 'project-deleted');
          }
          const learningPlan = persisted.snapshot.learningPlan;
          const sectionNode = learningPlan
            ? findPathNodeById(learningPlan.modules, lessonId)
            : null;
          const section = sectionNode?.kind === 'lesson' ? sectionNode : null;
          if (!learningPlan || !section) {
            throw new Error(t('Non ho trovato la lezione target in questo corso.'));
          }

          const annotationResult = createLessonSectionAnnotation({
            annotations: section.annotations,
            artifactRefs,
            note,
          });
          annotationId = annotationResult.annotationId;
          const visualById = new Map(
            (section.generatedVisuals || []).map(visual => [visual.id, visual])
          );
          (generatedVisuals || []).forEach(visual => {
            if (!visualById.has(visual.id)) {
              visualById.set(visual.id, visual);
            }
          });

          return projectRepositoryRef.current.patchProject(
            projectId,
            {
              section: {
                sectionId: lessonId,
                annotations: annotationResult.annotations,
                generatedVisuals: Array.from(visualById.values()),
              },
              updatedAt: timestampIso(),
            },
            { expectedRevision: persisted.revision }
          );
        });
        if (!meta) return { saved: false };
        if (generatedVisuals?.length)
          reconcileImagesAfterProjectWrite(projectId, meta.revision, generation);
        return { annotationId, saved: true };
      } catch (error) {
        return { saved: false, error: getErrorMessage(error) };
      }
    },
    [invalidateRemoteDeletedProject, reconcileImagesAfterProjectWrite, runTrackedProjectWrite]
  );

  const replaceLessonGeneratedVisual = useCallback(
    async ({
      artifactId,
      lessonId,
      projectId,
      visual,
    }: {
      artifactId: string;
      lessonId: string;
      projectId: string;
      visual: StoredLessonVisual;
    }): Promise<{ error?: string; replaced: boolean }> => {
      try {
        const generation = getSupabaseSessionGeneration();
        const meta = await runTrackedProjectWrite(projectId, async () => {
          const persisted = await projectRepositoryRef.current.loadProjectWithRevision(projectId);
          if (!persisted) {
            invalidateRemoteDeletedProject(projectId);
            throw new ProjectStorageError(t(REMOTE_PROJECT_DELETED_MESSAGE), 'project-deleted');
          }
          const learningPlan = persisted.snapshot.learningPlan;
          const sectionNode = learningPlan
            ? findPathNodeById(learningPlan.modules, lessonId)
            : null;
          const section = sectionNode?.kind === 'lesson' ? sectionNode : null;
          if (!learningPlan || !section) {
            throw new Error(t('Non ho trovato la lezione target in questo corso.'));
          }

          const nextGeneratedVisuals = replaceGeneratedVisualPreservingId({
            artifactId,
            contentBlocks: section.contentBlocks,
            replacementVisual: visual,
            visuals: section.generatedVisuals,
          });
          if (!nextGeneratedVisuals) {
            throw new Error(t("Non ho trovato l'artefatto da sostituire."));
          }

          reconcileCurrentProjectImages(projectId, persisted, generation);
          return projectRepositoryRef.current.patchProject(
            projectId,
            {
              section: {
                sectionId: lessonId,
                generatedVisuals: nextGeneratedVisuals,
              },
              updatedAt: timestampIso(),
            },
            { expectedRevision: persisted.revision }
          );
        });
        if (!meta) return { replaced: false };
        reconcileImagesAfterProjectWrite(projectId, meta.revision, generation);
        return { replaced: true };
      } catch (error) {
        return { replaced: false, error: getErrorMessage(error) };
      }
    },
    [
      invalidateRemoteDeletedProject,
      reconcileCurrentProjectImages,
      reconcileImagesAfterProjectWrite,
      runTrackedProjectWrite,
    ]
  );

  const downloadBlob = useCallback((blob: Blob, filename: string) => {
    const objectUrl = URL.createObjectURL(blob);
    const downloadAnchorNode = document.createElement('a');
    downloadAnchorNode.setAttribute('href', objectUrl);
    downloadAnchorNode.setAttribute('download', filename);
    document.body.appendChild(downloadAnchorNode);
    downloadAnchorNode.click();
    downloadAnchorNode.remove();
    globalThis.setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
    }, 0);
  }, []);

  const downloadProject = useCallback(
    async (projectId?: string) => {
      const targetProjectId = projectId || currentProjectId;
      if (!targetProjectId) {
        throw new Error('No project is available for export.');
      }

      await getProjectWriteState(targetProjectId).queue;
      const exportData = await projectRepositoryRef.current.exportProject(targetProjectId);

      if (!exportData) {
        throw new Error('The selected project could not be exported.');
      }

      const [cover, snapshot] = await Promise.all([
        projectRepositoryRef.current.loadProjectCover(targetProjectId),
        Promise.resolve(normalizeStoredProject(exportData)),
      ]);
      const archive = await createProjectArchiveBlob(snapshot, {
        cover,
        loadAsset: ref => downloadProjectAssetBytes(targetProjectId, ref),
      });
      downloadBlob(
        archive,
        `nous-backup-${timestampIso().slice(0, 10)}${getProjectArchiveExtension()}`
      );
    },
    [currentProjectId, downloadBlob, getProjectWriteState]
  );

  const downloadLibraryBackup = useCallback(
    async (onProgress?: LibraryExportProgressListener): Promise<number> => {
      await Promise.all([...projectWritesRef.current.values()].map(write => write.queue));
      const { projectCount } = await projectRepositoryRef.current.exportLibraryBackup(onProgress);
      return projectCount;
    },
    []
  );

  const importLibraryBackup = useCallback(
    async (file: File): Promise<LibraryBackupImportResult> => {
      setProjectSyncState({ kind: 'import', phase: 'pending' });
      let outcome: Awaited<ReturnType<typeof importLibraryArchive>>;
      try {
        outcome = await importLibraryArchive({
          file,
          refreshLibraryState: (hasImportedProjects = true) => {
            if (hasImportedProjects) committedImportVersionRef.current += 1;
            return refreshLibraryState({ afterImport: hasImportedProjects });
          },
          repository: projectRepositoryRef.current,
        });
      } catch (error) {
        if (
          !(
            error instanceof LibraryArchivePartialImportError &&
            error.refreshFailed &&
            error.result.importedProjects.length > 0
          )
        ) {
          setProjectSyncState({ kind: 'import', message: getErrorMessage(error), phase: 'failed' });
        }
        throw error;
      }
      const refreshFailed = outcome.kind === 'refresh-failed';
      if (outcome.kind === 'refresh-failed') warnImportRefreshFailed(outcome.error);
      return { importedProjectCount: outcome.importedProjectCount, refreshFailed };
    },
    [refreshLibraryState]
  );

  const reconcileImagesDuringLocalEdits = useCallback(
    ({ projectId, revision }: ProjectRevisionEvent, hasLocalChanges: boolean) => {
      if (hasLocalChanges && hasProjectImagesBeforeRevision(projectId, revision)) {
        reconcileImagesAfterProjectWrite(projectId, revision);
      }
    },
    [reconcileImagesAfterProjectWrite]
  );

  const processPendingRemoteRevision = useCallback(async (): Promise<void> => {
    const pendingEvent = pendingRemoteRevisionRef.current;
    if (pendingEvent?.projectId !== currentProjectIdRef.current) {
      return;
    }
    const writeState = getProjectWriteState(pendingEvent.projectId);
    if (pendingEvent.deleted) {
      if (writeState.deletion !== undefined) {
        return;
      }
      invalidateRemoteDeletedProject(pendingEvent.projectId);
      return;
    }
    const loadedProject = loadedProjectRevisionRef.current;
    if (
      loadedProject.projectId === pendingEvent.projectId &&
      loadedProject.revision !== undefined &&
      pendingEvent.revision <= loadedProject.revision
    ) {
      pendingRemoteRevisionRef.current = null;
      return;
    }

    const hasLocalChanges =
      writeState.pendingCount > 0 ||
      autosaveTimeoutRef.current !== null ||
      (isProjectHydratedRef.current &&
        buildAutosaveSignature(domainStateRef.current) !== lastPersistedSignatureRef.current);
    if (!isProjectHydratedRef.current || hasLocalChanges || isApplyingRemoteRevisionRef.current) {
      reconcileImagesDuringLocalEdits(pendingEvent, hasLocalChanges);
      return;
    }

    isApplyingRemoteRevisionRef.current = true;
    const importVersion = committedImportVersionRef.current;
    const generation = getSupabaseSessionGeneration();
    const projectId = pendingEvent.projectId;
    const incarnationId = savedProjectsRef.current.find(
      project => project.id === projectId
    )?.incarnationId;
    try {
      const persisted = await projectRepositoryRef.current.loadProjectWithRevision(projectId, {
        waitForSourcePreparation: false,
      });
      const currentIncarnation = savedProjectsRef.current.find(
        project => project.id === projectId
      )?.incarnationId;
      if (
        importVersion !== committedImportVersionRef.current ||
        generation !== getSupabaseSessionGeneration() ||
        incarnationId !== currentIncarnation
      ) {
        return;
      }
      if (!persisted) {
        invalidateRemoteDeletedProject(pendingEvent.projectId);
        return;
      }
      const latestPendingEvent = pendingRemoteRevisionRef.current;
      const minimumRevision =
        latestPendingEvent?.projectId === projectId
          ? latestPendingEvent.revision
          : pendingEvent.revision;
      reconcileCurrentProjectImages(pendingEvent.projectId, persisted, generation, minimumRevision);
      if (
        writeState.pendingCount > 0 ||
        buildAutosaveSignature(domainStateRef.current) !== lastPersistedSignatureRef.current ||
        latestPendingEvent?.projectId !== pendingEvent.projectId ||
        persisted.revision < latestPendingEvent.revision
      ) {
        return;
      }
      rememberProjectMetadata(persisted.snapshot);
      const hydrateStarted = performance.now();
      const hydratedSnapshot = prepareSnapshotForHydration(persisted.snapshot);
      pendingRemoteRevisionRef.current = null;
      loadedProjectRevisionRef.current = {
        projectId: pendingEvent.projectId,
        revision: persisted.revision,
      };
      lastPersistedSignatureRef.current = buildAutosaveSignature(hydratedSnapshot);
      hydrateSnapshotRef.current(hydratedSnapshot);
      pushNousDebugTrace('project:hydrate', {
        requestId: getProjectRequestId(persisted.snapshot),
        durationMs: performance.now() - hydrateStarted,
      });
      setStorageError(null);
      setProjectSyncState({ kind: 'idle' });
    } catch (error) {
      console.warn('[Nous] Remote project revision could not be applied', error);
      setProjectSyncState(current =>
        importVersion === committedImportVersionRef.current ? { kind: 'realtimeDegraded' } : current
      );
    } finally {
      isApplyingRemoteRevisionRef.current = false;
      if (importVersion !== committedImportVersionRef.current && pendingRemoteRevisionRef.current) {
        requestRevisionCatchUpRef.current();
      }
    }
  }, [
    getProjectWriteState,
    invalidateRemoteDeletedProject,
    reconcileCurrentProjectImages,
    reconcileImagesDuringLocalEdits,
    rememberProjectMetadata,
  ]);

  useEffect(() => {
    processPendingRemoteRevisionRef.current = processPendingRemoteRevision;
  }, [processPendingRemoteRevision]);

  const requestRevisionCatchUp = useCallback(() => {
    revisionCatchUpRequestedRef.current = true;
    if (isRevisionCatchUpActiveRef.current) return;
    isRevisionCatchUpActiveRef.current = true;
    void (async () => {
      while (revisionCatchUpRequestedRef.current) {
        revisionCatchUpRequestedRef.current = false;
        const refreshVersion = libraryRefreshVersionRef.current;
        try {
          await refreshSavedProjects();
        } catch (error) {
          console.warn('[Nous] Project revision catch-up failed', error);
          if (refreshVersion === libraryRefreshVersionRef.current)
            setProjectSyncState(current =>
              current.kind === 'remoteDeleted' ? current : { kind: 'realtimeDegraded' }
            );
        } finally {
          if (
            refreshVersion !== libraryRefreshVersionRef.current &&
            pendingRemoteRevisionRef.current
          ) {
            revisionCatchUpRequestedRef.current = true;
          }
        }
      }
      isRevisionCatchUpActiveRef.current = false;
    })();
  }, [refreshSavedProjects]);

  useEffect(() => {
    requestRevisionCatchUpRef.current = requestRevisionCatchUp;
  }, [requestRevisionCatchUp]);

  useEffect(() => {
    const unsubscribe = projectRepository.subscribeToProjectRevisions(event => {
      const project = savedProjectsRef.current.find(candidate => candidate.id === event.projectId);
      if (
        event.deleted &&
        project?.incarnationId &&
        event.incarnationId !== project.incarnationId
      ) {
        requestRevisionCatchUp();
        return;
      }
      if (event.deleted && event.projectId !== currentProjectIdRef.current) {
        const knownRevision = getExpectedRevision(event.projectId) ?? 0;
        if (event.revision >= knownRevision) retireProjectImages(event.projectId);
      }
      if (event.projectId === currentProjectIdRef.current) {
        const pendingRevision = pendingRemoteRevisionRef.current?.revision || 0;
        if (event.revision > pendingRevision) {
          pendingRemoteRevisionRef.current = event;
          if (event.deleted) void processPendingRemoteRevisionRef.current();
        }
      }
      requestRevisionCatchUp();
    }, requestRevisionCatchUp);
    return unsubscribe;
  }, [getExpectedRevision, projectRepository, requestRevisionCatchUp, retireProjectImages]);

  useEffect(() => {
    if (globalThis.window === undefined) {
      return;
    }
    const catchUp = () => {
      if (document.visibilityState === 'visible' && navigator.onLine !== false) {
        requestRevisionCatchUp();
      }
    };
    document.addEventListener('visibilitychange', catchUp);
    globalThis.addEventListener('online', catchUp);
    return () => {
      document.removeEventListener('visibilitychange', catchUp);
      globalThis.removeEventListener('online', catchUp);
    };
  }, [requestRevisionCatchUp]);

  useEffect(() => {
    if (didLoadInitialStateRef.current) {
      return;
    }

    didLoadInitialStateRef.current = true;

    const loadInitialState = async () => {
      const refreshVersion = libraryRefreshVersionRef.current + 1;
      try {
        await refreshLibraryState();
      } catch (error) {
        if (refreshVersion === libraryRefreshVersionRef.current) {
          const message = getStorageErrorMessage(error);
          setStorageError(message);
          setProjectSyncState({ kind: 'load', message, phase: 'failed' });
        }
      } finally {
        setIsLibraryLoading(false);
      }

      const userId = readSupabaseSession()?.user?.id;
      if (!userId) {
        return;
      }

      try {
        const recoveredCount = await recoverLegacyAnnotations({
          isUserActive: () => readSupabaseSession()?.user?.id === userId,
          projectMetas: savedProjectsRef.current,
          repository: projectRepositoryRef.current,
          userId,
        });
        if (recoveredCount > 0) {
          await refreshSavedProjects();
        }
      } catch (error) {
        console.warn('[Nous] Legacy annotations could not be recovered.', error);
      }
    };

    void loadInitialState();
  }, [refreshLibraryState, refreshSavedProjects]);

  const currentPersistenceSignature = useMemo(
    () => buildAutosaveSignature(domainState),
    [domainState]
  );

  const loadProjectsById = useCallback(
    async (ids: string[]) => {
      const projects = await projectRepositoryRef.current.loadProjectsById(ids);
      for (const project of projects) {
        rememberProjectMetadata(project);
      }
      return projects;
    },
    [rememberProjectMetadata]
  );
  const loadStoredProject = useCallback(
    async (
      projectId: string,
      onSourceProgress?: (
        progress: import('@shared/sourcePreparation').SourcePreparationProgress
      ) => void
    ) => {
      const queuedAt = performance.now();
      await getProjectWriteState(projectId).queue;
      const queueWaitMs = performance.now() - queuedAt;
      const project = await projectRepositoryRef.current.loadProject(projectId, {
        onSourceProgress,
      });
      if (project) {
        pushNousDebugTrace('project:queue', {
          requestId: getProjectRequestId(project),
          queueWaitMs,
        });
        rememberProjectMetadata(project);
      }
      return project;
    },
    [getProjectWriteState, rememberProjectMetadata]
  );
  const loadStoredProjectWithRevision = useCallback(
    async (projectId: string) => {
      const queuedAt = performance.now();
      await getProjectWriteState(projectId).queue;
      const queueWaitMs = performance.now() - queuedAt;
      const generation = getSupabaseSessionGeneration();
      const project = await projectRepositoryRef.current.loadProjectWithRevision(projectId);
      if (project) {
        pushNousDebugTrace('project:queue', {
          requestId: getProjectRequestId(project.snapshot),
          queueWaitMs,
        });
        rememberProjectMetadata(project.snapshot);
        reconcileCurrentProjectImages(projectId, project, generation);
      }
      return project;
    },
    [getProjectWriteState, reconcileCurrentProjectImages, rememberProjectMetadata]
  );
  const reconcileOpenedProjectImages = useCallback(
    (
      metadata: SavedProjectMeta | undefined,
      project: ProjectSnapshotWithRevision,
      generation: number
    ) => {
      if (
        !metadata?.incarnationId ||
        !project.incarnationId ||
        metadata.incarnationId === project.incarnationId
      ) {
        reconcileCurrentProjectImages(project.snapshot.id, project, generation);
        return;
      }

      const replacement = {
        ...metadata,
        incarnationId: project.incarnationId,
        revision: project.revision,
      };
      retireProjectImages(metadata.id);
      const replaceMetadata = (previous: SavedProjectMeta) =>
        previous.id === metadata.id ? replacement : previous;
      storeSavedProjects(savedProjectsRef.current.map(replaceMetadata));
      const lists = projectListRequestRef.current;
      lists.applied = ++lists.started;
      lists.projects = lists.projects.map(replaceMetadata);
      if (isRevisionCatchUpActiveRef.current) requestRevisionCatchUpRef.current();
      reconcileProjectImageUrls(metadata.id, project.revision, project.snapshot, {
        generation,
        incarnationId: project.incarnationId,
      });
    },
    [reconcileCurrentProjectImages, retireProjectImages, storeSavedProjects]
  );
  const validateStoredProjectForOpen = useCallback(
    async (
      projectId: string,
      onSourceProgress?: (
        progress: import('@shared/sourcePreparation').SourcePreparationProgress
      ) => void
    ) => {
      const writes = getProjectWriteState(projectId);
      const accountId = readSupabaseSession()?.user?.id;
      const canOpenProject = () => {
        if (accountId !== readSupabaseSession()?.user?.id) {
          throw new DOMException('Project open account changed.', 'AbortError');
        }
        return !deletedProjectsRef.current.has(projectId);
      };
      for (;;) {
        const queue = writes.queue;
        const queuedAt = performance.now();
        await queue;
        const queueWaitMs = performance.now() - queuedAt;
        if (queue !== writes.queue) continue;
        if (!canOpenProject()) return null;
        const metadata = savedProjectsRef.current.find(project => project.id === projectId);
        const generation = getSupabaseSessionGeneration();
        const project = await projectRepositoryRef.current.loadProjectWithRevision(projectId, {
          onSourceProgress,
        });
        if (!canOpenProject()) return null;
        pushNousDebugTrace('project:queue', {
          requestId: project && getProjectRequestId(project.snapshot),
          queueWaitMs,
        });
        const currentMetadata = savedProjectsRef.current.find(project => project.id === projectId);
        const metadataChanged =
          metadata && currentMetadata
            ? !haveSameProjectMetadata(metadata, currentMetadata)
            : metadata !== currentMetadata;
        // Writes, reimports and remote metadata changes invalidate the in-flight read.
        if (
          queue !== writes.queue ||
          metadataChanged ||
          generation !== getSupabaseSessionGeneration()
        )
          continue;
        if (!project) {
          invalidateRemoteDeletedProject(projectId);
          return null;
        }
        rememberProjectMetadata(project.snapshot);
        reconcileOpenedProjectImages(metadata, project, generation);
        return project;
      }
    },
    [
      getProjectWriteState,
      invalidateRemoteDeletedProject,
      reconcileOpenedProjectImages,
      rememberProjectMetadata,
    ]
  );
  const loadStoredProjectCover = useCallback(
    (projectId: string) => projectRepositoryRef.current.loadProjectCover(projectId),
    []
  );
  const loadStoredProjectSource = useCallback(
    (projectId: string) => projectRepositoryRef.current.loadProjectSource(projectId),
    []
  );
  const loadStoredProjectSourceById = useCallback(
    (projectId: string, sourceId: string) =>
      projectRepositoryRef.current.loadProjectSourceById(projectId, sourceId),
    []
  );
  const loadStoredProjectSources = useCallback(
    (projectId: string) => projectRepositoryRef.current.loadProjectSources(projectId),
    []
  );
  const renameProject = useCallback(
    async (projectId: string, title: string) => {
      const meta = await runTrackedProjectWrite(
        projectId,
        () =>
          projectRepositoryRef.current.patchProject(
            projectId,
            { title, updatedAt: timestampIso() },
            { expectedRevision: getExpectedRevision(projectId) }
          ),
        false
      );
      if (!meta) {
        throw new ProjectStorageError(t(REMOTE_PROJECT_DELETED_MESSAGE), 'project-deleted');
      }
      projectMetadataRef.current.set(projectId, {
        ...projectMetadataRef.current.get(projectId),
        title,
      });
      return meta;
    },
    [getExpectedRevision, runTrackedProjectWrite]
  );

  const setProjectFavorite = useCallback(
    async (projectId: string, isFavorite: boolean) => {
      const meta = await runTrackedProjectWrite(
        projectId,
        () =>
          projectRepositoryRef.current.setProjectFavorite(projectId, isFavorite, {
            expectedRevision: getExpectedRevision(projectId),
          }),
        false
      );
      if (!meta) {
        throw new ProjectStorageError(t(REMOTE_PROJECT_DELETED_MESSAGE), 'project-deleted');
      }
      return meta;
    },
    [getExpectedRevision, runTrackedProjectWrite]
  );

  // Autosave: full snapshot PUT — safety net for any domain change that wasn't
  // already handled by an explicit patch. No sync indicator (background work).
  // Hot paths (highlight, note) call patchSectionAnnotations first, which updates
  // lastPersistedSignature — suppressing this fallback.
  useEffect(() => {
    if (!currentProjectId || !isProjectHydratedRef.current) {
      return;
    }

    const hasNewFailedWriteBatch = writeFailureVersion > handledWriteFailureVersionRef.current;
    if (hasNewFailedWriteBatch) {
      handledWriteFailureVersionRef.current = writeFailureVersion;
    }

    if (currentPersistenceSignature === lastPersistedSignatureRef.current) {
      attemptedAutosaveSignatureRef.current = null;
      return;
    }

    if (getProjectWriteState(currentProjectId).pendingCount > 0) {
      return;
    }

    if (
      attemptedAutosaveSignatureRef.current === currentPersistenceSignature &&
      !hasNewFailedWriteBatch
    ) {
      return;
    }

    if (autosaveTimeoutRef.current) {
      globalThis.clearTimeout(autosaveTimeoutRef.current);
    }

    autosaveTimeoutRef.current = globalThis.window.setTimeout(() => {
      autosaveTimeoutRef.current = null;
      attemptedAutosaveSignatureRef.current = currentPersistenceSignature;
      void saveCurrentProject().then(meta => {
        if (meta) {
          attemptedAutosaveSignatureRef.current = null;
        }
      });
    }, 400);

    return () => {
      if (autosaveTimeoutRef.current) {
        globalThis.clearTimeout(autosaveTimeoutRef.current);
        autosaveTimeoutRef.current = null;
      }
    };
  }, [
    currentPersistenceSignature,
    currentProjectId,
    getProjectWriteState,
    saveCurrentProject,
    writeFailureVersion,
  ]);

  return {
    acknowledgeRemoteDeletion: (projectId: string) => {
      setProjectSyncState(current =>
        current.kind === 'remoteDeleted' && current.projectId === projectId
          ? { kind: 'idle' }
          : current
      );
      setStorageError(current => (current === t(REMOTE_PROJECT_DELETED_MESSAGE) ? null : current));
    },
    applyPersistedProjectRevision,
    completeProjectHydration,
    createFolder: async (args: { name: string; parentFolderId?: string | null }) => {
      const folder = await projectRepositoryRef.current.createFolder(args);
      await refreshLibraryOrganization();
      return folder;
    },
    currentProjectId,
    getCurrentActiveSectionId: () => domainStateRef.current.activeSectionId,
    getCurrentProjectId: () => currentProjectIdRef.current,
    deleteStoredProject: async (projectId: string, rollback?: ArchiveRollbackDeleteOptions) => {
      const writeState = getProjectWriteState(projectId);
      const generation = getSupabaseSessionGeneration();
      const assertDeletionSession = () => {
        if (generation !== getSupabaseSessionGeneration()) {
          throw new DOMException('Project deletion session changed.', 'AbortError');
        }
      };
      const deletion = writeState.queue.then(async () => {
        assertDeletionSession();
        try {
          await projectRepositoryRef.current.deleteProject(projectId);
        } catch (deletionError) {
          assertDeletionSession();
          // An import still finalizing may not be listed yet.
          if (rollback) throw deletionError;
          const projects = await projectRepositoryRef.current.listProjects().catch(() => null);
          if (!projects || projects.some(project => project.id === projectId)) {
            throw deletionError;
          }
        }
      });
      writeState.deletion = deletion;
      writeState.queue = deletion.then(
        () => undefined,
        () => undefined
      );
      try {
        await deletion;
        assertDeletionSession();
        const deleted = savedProjectsRef.current.find(project => project.id === projectId);
        deletedProjectsRef.current.set(projectId, deleted?.incarnationId);
        retireProjectImages(projectId);
        if (
          pendingRemoteRevisionRef.current?.projectId === projectId &&
          pendingRemoteRevisionRef.current.deleted
        ) {
          pendingRemoteRevisionRef.current = null;
        }
      } finally {
        if (writeState.deletion === deletion) {
          writeState.deletion = undefined;
          if (generation === getSupabaseSessionGeneration()) {
            void processPendingRemoteRevisionRef.current();
          }
        }
      }
      await refreshLibraryState(rollback);
    },
    deleteFolder: async (folderId: string) => {
      await projectRepositoryRef.current.deleteFolder(folderId);
      await refreshLibraryOrganization();
    },
    downloadProject,
    downloadLibraryBackup,
    importLibraryBackup,
    importProjectArchive: async (archive: Blob, targetProjectId: string) => {
      setProjectSyncState({ kind: 'import', phase: 'pending' });
      try {
        const generation = getSupabaseSessionGeneration();
        const imported = await projectRepositoryRef.current.importProjectArchive(
          archive,
          targetProjectId
        );
        libraryRefreshVersionRef.current += 1;
        committedImportVersionRef.current += 1;
        rememberProjectMetadata(imported.snapshot);
        reconcileCurrentProjectImages(
          imported.snapshot.id,
          {
            incarnationId: imported.meta.incarnationId,
            revision: imported.meta.revision,
            snapshot: imported.snapshot,
          },
          generation
        );
        setProjectSyncState({ kind: 'idle' });
        return imported;
      } catch (error) {
        setProjectSyncState({ kind: 'import', message: getErrorMessage(error), phase: 'failed' });
        throw error;
      }
    },
    importProjectData: async (data: unknown) => {
      setProjectSyncState({ kind: 'import', phase: 'pending' });
      try {
        const importedProjectId = normalizeStoredProject(data).id;
        const writeState = getProjectWriteState(importedProjectId);
        const generation = getSupabaseSessionGeneration();
        const importOperation = writeState.queue.then(() =>
          projectRepositoryRef.current.importProject(data)
        );
        writeState.queue = importOperation.then(
          () => undefined,
          () => undefined
        );
        const imported = await importOperation;
        libraryRefreshVersionRef.current += 1;
        committedImportVersionRef.current += 1;
        rememberProjectMetadata(imported.snapshot);
        deletedProjectsRef.current.delete(imported.snapshot.id);
        reconcileCurrentProjectImages(
          imported.snapshot.id,
          {
            incarnationId: imported.meta.incarnationId,
            revision: imported.meta.revision,
            snapshot: imported.snapshot,
          },
          generation
        );
        try {
          await refreshLibraryState({ afterImport: true });
        } catch (refreshError) {
          warnImportRefreshFailed(refreshError);
        }
        return imported;
      } catch (error) {
        setProjectSyncState({ kind: 'import', message: getErrorMessage(error), phase: 'failed' });
        throw error;
      }
    },
    isLibraryLoading,
    libraryFolders,
    libraryPlacements,
    libraryTree,
    loadProjectsById,
    loadStoredProject,
    loadStoredProjectWithRevision,
    loadStoredProjectCover,
    loadStoredProjectSource,
    loadStoredProjectSourceById,
    loadStoredProjectSources,
    moveFolder: async (folderId: string, parentFolderId: string | null, targetIndex?: number) => {
      const nextFolder = await projectRepositoryRef.current.moveFolder(
        folderId,
        parentFolderId,
        targetIndex
      );
      await refreshLibraryOrganization();
      return nextFolder;
    },
    moveProjects: async (projectIds: string[], folderId: string | null, targetIndex?: number) => {
      const nextPlacements = await projectRepositoryRef.current.moveProjects(
        projectIds,
        folderId,
        targetIndex
      );
      await refreshLibraryOrganization();
      return nextPlacements;
    },
    persistSnapshot,
    refreshLibraryOrganization,
    refreshLibraryState,
    refreshSavedProjects,
    renameFolder: async (folderId: string, name: string) => {
      const nextFolder = await projectRepositoryRef.current.renameFolder(folderId, name);
      await refreshLibraryOrganization();
      return nextFolder;
    },
    renameProject,
    saveStoredProjectCover,
    saveCurrentProject,
    saveLessonArtifactNote,
    replaceLessonGeneratedVisual,
    patchCurrentProject,
    patchSectionLessonContent,
    patchSectionAnnotations,
    patchSectionLearnerState,
    projectSyncState,
    savedProjects,
    setProjectFavorite,
    setCurrentProjectId: selectCurrentProject,
    setProjectHydrated: (value: boolean) => {
      isProjectHydratedRef.current = value;
      if (value) {
        lastPersistedSignatureRef.current = currentPersistenceSignature;
        void processPendingRemoteRevisionRef.current();
      }
    },
    storageError: storageError ?? importRefreshWarning,
    touchStoredProject: (projectId: string) =>
      runDeletionAwareProjectAction(projectId, () =>
        projectRepositoryRef.current.touchProject(projectId)
      ),
    validateStoredProjectForOpen,
  };
};
