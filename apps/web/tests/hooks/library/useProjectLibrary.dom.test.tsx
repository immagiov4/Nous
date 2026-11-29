// @vitest-environment jsdom
import { createHash, webcrypto } from 'node:crypto';
import type { ProjectAssetRef } from '@shared/projectAsset';
import {
  buildProjectAnnotationWriteState,
  PROJECT_PATCH_REBASE_MODE,
} from '@shared/projectContract';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import JSZip from 'jszip';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ProjectRevisionConflictError } from '../../../../backend/src/projects/projectRevision.ts';
import type { ProjectSnapshot as StoredProjectSnapshot } from '../../../../backend/src/projects/types.ts';
import { InMemoryProjectStore } from '../../../../backend/tests/helpers/inMemoryProjectStore.ts';
import { preparedPlayback } from '../../../../backend/tests/helpers/lessonPlayback.ts';
import { useReaderShellProps } from '../../../app/useReaderShellProps.ts';
import AccountSettingsDialog from '../../../components/account/AccountSettingsDialog.tsx';
import { NewHomeView } from '../../../components/newHome/NewHomeView.tsx';
import { importProjectBackupFile } from '../../../hooks/workspace/controller/projectImport.ts';
import { useWorkspaceControllerState } from '../../../hooks/workspace/controller/state.ts';
import { useWorkspaceController } from '../../../hooks/workspace/useWorkspaceController.ts';
import { useWorkspaceDomain } from '../../../hooks/workspace/useWorkspaceDomain';
import { useWorkspaceReaderActions } from '../../../hooks/workspace/useWorkspaceReaderActions.ts';
import { clearSupabaseSession, saveSupabaseSession } from '../../../services/auth/supabaseAuth.ts';
import { applyApplicationExercisePlacements } from '../../../services/exercises/plan.ts';
import * as openRouter from '../../../services/openrouter/index.ts';
import { loadDocumentText } from '../../../services/projects/documentText';
import { createLibraryArchiveBlob } from '../../../services/projects/libraryArchive.ts';
import { createProjectArchiveBlob } from '../../../services/projects/projectArchive.ts';
import { acquireProjectImageUrl } from '../../../services/projects/projectImageUrls.ts';
import { ProjectStorageError } from '../../../services/projects/projectRepository.ts';
import { normalizeStoredProject } from '../../../services/projects/projectSnapshot.ts';
import { getSyncState, setSyncState } from '../../../services/projects/syncState.ts';
import { createEmptyWorkspaceDomainState } from '../../../services/workspace/domain.ts';
import { resolvePersistedAppState } from '../../../services/workspace/persistence.ts';
import {
  type ApplicationExerciseNode,
  AppState,
  type LessonLearningAid,
  type ProjectRevisionEvent,
  type ProjectSnapshot,
  type ProjectSource,
  type SavedProjectMeta,
  type WorkspaceDomainState,
} from '../../../types.ts';
import { buildConversationNoteCatalog } from '../../../utils/context/conversationNoteCatalog.ts';
import { findPathNodeById } from '../../../utils/learning/pathNodes.ts';
import { createDeferred } from '../../helpers/deferred.ts';
import { buildTestLearningPlan, buildTestLesson } from '../../helpers/learningPlan.ts';

const repositoryMocks = vi.hoisted(() => ({
  createFolder: vi.fn(),
  deleteProject: vi.fn(),
  deleteFolder: vi.fn(),
  exportLibraryBackup: vi.fn(),
  exportProject: vi.fn(),
  importProjectArchive: vi.fn(),
  importProject: vi.fn(),
  listFolders: vi.fn(),
  listPlacements: vi.fn(),
  listProjects: vi.fn(),
  loadProject: vi.fn(),
  loadProjectWithRevision: vi.fn(),
  loadProjectCover: vi.fn(),
  loadProjectSource: vi.fn(),
  loadProjectsById: vi.fn(),
  moveFolder: vi.fn(),
  moveProjects: vi.fn(),
  patchProject: vi.fn(),
  renameFolder: vi.fn(),
  saveProject: vi.fn(),
  saveProjectCover: vi.fn(),
  setProjectFavorite: vi.fn(),
  subscribeToProjectRevisions: vi.fn(),
  touchProject: vi.fn(),
}));

let revisionListener: ((event: ProjectRevisionEvent) => void) | null = null;
let revisionReconnect: (() => void) | null = null;

vi.mock('../../../services/projects/httpProjectRepository.ts', () => ({
  getProjectRequestId: () => undefined,
  HttpProjectRepository: vi.fn(function HttpProjectRepositoryMock() {
    return repositoryMocks;
  }),
}));

vi.mock('../../../services/projects/libraryArchiveDiagnostics.ts', async importOriginal => ({
  ...(await importOriginal<
    typeof import('../../../services/projects/libraryArchiveDiagnostics.ts')
  >()),
  reportLibraryArchiveImportFailure: vi.fn(async () => null),
}));

const { useProjectLibrary: useProjectLibraryHook } = await import(
  '../../../hooks/library/useProjectLibrary.ts'
);
type ProjectLibraryArgs = Parameters<typeof useProjectLibraryHook>[0];
const useProjectLibrary = (
  args: Omit<ProjectLibraryArgs, 'setSource'> & Partial<Pick<ProjectLibraryArgs, 'setSource'>>
) => useProjectLibraryHook({ ...args, setSource: args.setSource || vi.fn() });

const buildMeta = (id: string, lastOpenedAt: string, revision = 1): SavedProjectMeta => ({
  id,
  title: `Project ${id}`,
  sourceKind: 'document',
  createdAt: lastOpenedAt,
  updatedAt: lastOpenedAt,
  lastOpenedAt,
  lessonCount: 1,
  completedCount: 0,
  exerciseCount: 0,
  completedExercises: 0,
  hasSourceFile: true,
  coverLabel: 'PDF',
  revision,
});

const buildSnapshot = (id: string, overrides: Partial<ProjectSnapshot> = {}): ProjectSnapshot => ({
  id,
  version: '1',
  sourceKind: 'document',
  state: AppState.READING,
  source: null,
  learningPlan: null,
  isLearnMode: false,
  userProfile: null,
  syllabus: [],
  activeSectionId: null,
  createdAt: '2026-04-02T10:00:00.000Z',
  updatedAt: '2026-04-02T10:00:00.000Z',
  lastOpenedAt: '2026-04-02T10:00:00.000Z',
  ...overrides,
});

const useReaderSaveSession = () => {
  const domain = useWorkspaceDomain();
  const library = useProjectLibrary({
    domainState: domain.domainState,
    hydrateSnapshot: domain.hydrateSnapshot,
  });
  const [attachExerciseFiles] = useState(() => vi.fn(async () => undefined));
  type ShellArgs = Parameters<typeof useReaderShellProps>[0];
  const shell = useReaderShellProps({
    controller: {
      ...domain,
      ...library,
      attachExerciseFiles,
      workflowState: { loadSection: { requestId: 0 }, generateExercise: {}, evaluateExercise: {} },
    } as unknown as ShellArgs['controller'],
    readerState: {
      readerChrome: {},
      readerContext: {},
      ttsPlayer: { audioState: { chunks: [], currentChunkIndex: 0 } },
      ttsTextPicker: {},
    } as unknown as ShellArgs['readerState'],
    readerActions: {} as ShellArgs['readerActions'],
    handleAttachSourceFile: vi.fn(),
    handleBackToLibrary: vi.fn(),
    handleExportProject: vi.fn(),
    libraryAssistantDataSource: {} as ShellArgs['libraryAssistantDataSource'],
    notify: vi.fn(),
    onOpenLibraryReference: vi.fn(),
    pdfMappingWarning: null,
    syncState: 'saved',
  });
  return { domain, library, shell, attachExerciseFiles };
};

const useAnnotationSaveSession = () => {
  const domain = useWorkspaceDomain();
  const library = useProjectLibrary({
    domainState: domain.domainState,
    getDomainState: domain.getDomainState,
    hydrateSnapshot: domain.hydrateSnapshot,
    setSource: domain.setSource,
  });
  type ReaderArgs = Parameters<typeof useWorkspaceReaderActions>[0];
  const reader = useWorkspaceReaderActions({
    activeSectionId: domain.activeSectionId,
    advanceActiveSection: vi.fn(async () => 'noop' as const),
    closeContextMenu: vi.fn(),
    completeActiveSection: vi.fn(async () => 'noop' as const),
    contextMenu: {} as ReaderArgs['contextMenu'],
    contextMenuScrollTopRef: { current: null },
    createLessonFromSelection: vi.fn(async () => ({ outcome: 'failed' as const })),
    documentIndex: null,
    isMobileViewport: false,
    learningPlan: domain.learningPlan,
    notify: vi.fn(),
    openContextAnswer: vi.fn(),
    openExercise: vi.fn(async () => undefined),
    openSection: vi.fn(async () => undefined),
    patchSectionAnnotations: library.patchSectionAnnotations,
    projectId: library.currentProjectId,
    regenerateActiveSection: vi.fn(async () => 'loaded' as const),
    scrollContainerRef: { current: null },
    sectionContent: domain.sectionContent,
    setIsMobileSidebarOpen: vi.fn(),
    source: null,
    updateSection: domain.updateSection,
  });
  return { domain, library, reader };
};

const switchProjectDuringWrite = async ({
  failWrite,
  startWrite,
  writeMock,
}: {
  failWrite: boolean;
  startWrite: (library: ReturnType<typeof useProjectLibrary>) => Promise<unknown>;
  writeMock: typeof repositoryMocks.saveProject | typeof repositoryMocks.patchProject;
}) => {
  vi.useFakeTimers();
  // The sync indicator is module state shared across tests.
  setSyncState('saved');
  const firstMeta = {
    ...buildMeta('project-1', '2026-04-02T10:00:00.000Z', 4),
    hasSourceFile: false,
  };
  const secondMeta = buildMeta('project-2', '2026-04-02T11:00:00.000Z', 7);
  let settleWrite!: () => void;
  repositoryMocks.listProjects.mockResolvedValue([firstMeta, secondMeta]);
  writeMock.mockReturnValue(
    new Promise((resolve, reject) => {
      settleWrite = () => {
        if (failWrite) {
          reject(new Error('write failed'));
          return;
        }
        resolve(
          writeMock === repositoryMocks.saveProject
            ? { meta: { ...firstMeta, revision: 5 }, snapshot: buildSnapshot('project-1') }
            : { ...firstMeta, revision: 5 }
        );
      };
    }) as never
  );
  const { result } = renderHook(() =>
    useProjectLibrary({
      domainState: createEmptyWorkspaceDomainState(),
      hydrateSnapshot: vi.fn(),
    })
  );
  await act(async () => {
    await vi.runOnlyPendingTimersAsync();
  });
  act(() => {
    result.current.setCurrentProjectId('project-1');
    result.current.setProjectHydrated(true);
  });
  let writePromise!: Promise<unknown>;
  act(() => {
    writePromise = startWrite(result.current);
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(writeMock).toHaveBeenCalledOnce();

  act(() => {
    result.current.setCurrentProjectId('project-2');
    result.current.setProjectHydrated(true);
  });
  let syncStateAfterWrite!: ReturnType<typeof getSyncState>;
  await act(async () => {
    settleWrite();
    await writePromise;
    // Read before timers run: the indicator resets itself to "saved" after a delay.
    syncStateAfterWrite = getSyncState();
    vi.advanceTimersByTime(400);
    await vi.runOnlyPendingTimersAsync();
  });
  return { result, syncStateAfterWrite };
};

const useSession = () => {
  const domain = useWorkspaceDomain();
  const library = useProjectLibrary({
    domainState: domain.domainState,
    hydrateSnapshot: domain.hydrateSnapshot,
    setSource: domain.setSource,
  });
  return { domain, library };
};

describe('useProjectLibrary', () => {
  beforeEach(() => {
    if (typeof globalThis.window !== 'undefined') {
      const store = new Map<string, string>();
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => store.set(k, v),
          removeItem: (k: string) => store.delete(k),
          clear: () => store.clear(),
          key: () => null,
          length: 0,
        },
      });
    }

    repositoryMocks.createFolder.mockReset();
    repositoryMocks.deleteProject.mockReset();
    repositoryMocks.deleteFolder.mockReset();
    repositoryMocks.exportLibraryBackup.mockReset();
    repositoryMocks.exportProject.mockReset();
    repositoryMocks.importProjectArchive.mockReset();
    repositoryMocks.importProject.mockReset();
    repositoryMocks.listFolders.mockReset();
    repositoryMocks.listPlacements.mockReset();
    repositoryMocks.listProjects.mockReset();
    repositoryMocks.loadProject.mockReset();
    repositoryMocks.loadProjectWithRevision.mockReset();
    repositoryMocks.loadProjectCover.mockReset();
    repositoryMocks.loadProjectSource.mockReset();
    repositoryMocks.loadProjectsById.mockReset();
    repositoryMocks.moveFolder.mockReset();
    repositoryMocks.moveProjects.mockReset();
    repositoryMocks.renameFolder.mockReset();
    repositoryMocks.saveProject.mockReset();
    repositoryMocks.saveProjectCover.mockReset();
    repositoryMocks.setProjectFavorite.mockReset();
    repositoryMocks.patchProject.mockReset();
    repositoryMocks.subscribeToProjectRevisions.mockReset();
    repositoryMocks.touchProject.mockReset();

    repositoryMocks.createFolder.mockImplementation(
      async ({ name, parentFolderId }: { name: string; parentFolderId?: string | null }) => ({
        id: 'folder-1',
        name,
        parentFolderId: parentFolderId ?? null,
        createdAt: '2026-04-02T10:00:00.000Z',
        updatedAt: '2026-04-02T10:00:00.000Z',
        order: 1,
      })
    );
    repositoryMocks.listProjects.mockResolvedValue([]);
    repositoryMocks.listFolders.mockResolvedValue([]);
    repositoryMocks.listPlacements.mockResolvedValue([]);
    repositoryMocks.loadProjectsById.mockResolvedValue([]);
    repositoryMocks.moveFolder.mockResolvedValue(null);
    repositoryMocks.moveProjects.mockResolvedValue([]);
    repositoryMocks.renameFolder.mockResolvedValue(null);
    repositoryMocks.saveProject.mockImplementation(async (snapshot: ProjectSnapshot) => ({
      meta: buildMeta(snapshot.id, snapshot.updatedAt),
      snapshot,
    }));
    repositoryMocks.loadProject.mockResolvedValue(null);
    repositoryMocks.loadProjectWithRevision.mockResolvedValue(null);
    repositoryMocks.importProject.mockImplementation(async (project: ProjectSnapshot) => ({
      meta: buildMeta(project.id, '2026-04-02T10:00:00.000Z'),
      snapshot: buildSnapshot(project.id),
    }));
    repositoryMocks.importProjectArchive.mockImplementation(
      async (_archive: Blob, targetProjectId: string) => ({
        meta: buildMeta(targetProjectId, '2026-04-02T10:00:00.000Z'),
        snapshot: buildSnapshot(targetProjectId),
      })
    );
    revisionListener = null;
    revisionReconnect = null;
    repositoryMocks.subscribeToProjectRevisions.mockImplementation(
      (listener: typeof revisionListener, onReconnect: () => void) => {
        revisionListener = listener;
        revisionReconnect = onReconnect;
        return vi.fn();
      }
    );
  });

  test('releases fetched document text on project change, close and unmount', async () => {
    const index = { kind: 'pdf-text-index' as const, parsedAt: '2026-10-21', chunks: [] };
    const current = { documentIndex: { ...index, textDeferred: true as const }, source: null };
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 1,
      snapshot: buildSnapshot('text-lifecycle', { documentIndex: index }),
    });
    const { result, unmount } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => result.current.setCurrentProjectId('text-lifecycle'));
    await loadDocumentText('text-lifecycle', current);
    act(() => result.current.setCurrentProjectId('text-lifecycle'));
    await loadDocumentText('text-lifecycle', current);
    expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledTimes(1);
    act(() => result.current.setCurrentProjectId('other-course'));
    act(() => result.current.setCurrentProjectId('text-lifecycle'));
    await loadDocumentText('text-lifecycle', current);
    expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledTimes(2);
    act(() => result.current.setCurrentProjectId(null));
    act(() => result.current.setCurrentProjectId('text-lifecycle'));
    await loadDocumentText('text-lifecycle', current);
    expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledTimes(3);
    unmount();
    await loadDocumentText('text-lifecycle', current);
    expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledTimes(4);
  });

  describe('cached project images', () => {
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const asset: ProjectAssetRef = {
      id: hash,
      hash,
      byteSize: bytes.length,
      mediaType: 'image/png',
    };
    const revokeObjectURL = vi.fn();
    const projectId = 'project-with-image';
    const stored = buildSnapshot(projectId);
    const documentAssets = {
      kind: 'pdf' as const,
      parsedAt: stored.updatedAt,
      imageCount: 1,
      sourceHash: 'synthetic-source',
      usedImages: [{ asset, id: 'figure', sourceOrder: 1, textBefore: '', textAfter: '' }],
    };
    const metadata = (revision: number) => ({
      ...buildMeta(projectId, stored.lastOpenedAt, revision),
      hasSourceFile: false,
    });
    const loadImage = () => acquireProjectImageUrl(projectId, asset, new AbortController().signal);

    beforeEach(() => {
      revokeObjectURL.mockClear();
      vi.stubGlobal('crypto', webcrypto);
      vi.stubGlobal(
        'URL',
        Object.assign(class extends URL {}, {
          createObjectURL: () => 'blob:stored-figure',
          revokeObjectURL,
        })
      );
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(bytes, {
              headers: { 'Content-Type': asset.mediaType },
            })
        )
      );
      saveSupabaseSession({ accessToken: 'synthetic-session', user: { id: 'test-user' } });
      repositoryMocks.listProjects.mockResolvedValue([metadata(1)]);
    });

    afterEach(() => {
      clearSupabaseSession();
      vi.unstubAllGlobals();
    });

    test.each([
      'open',
      'closed',
      'recently saved',
    ])('a library refresh releases an image from a deleted %s project', async view => {
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toHaveLength(1));
      if (view === 'open') act(() => result.current.library.setCurrentProjectId(projectId));
      const image = await loadImage();
      image.release();

      const list = createDeferred<SavedProjectMeta[]>();
      repositoryMocks.listProjects.mockReturnValueOnce(list.promise);
      const refresh = result.current.library.refreshSavedProjects();
      if (view === 'recently saved') {
        repositoryMocks.saveProject.mockResolvedValueOnce({ meta: metadata(2), snapshot: stored });
        await act(async () => {
          await result.current.library.persistSnapshot(stored);
        });
        expect(result.current.library.savedProjects[0]?.revision).toBe(2);
      }
      await act(async () => {
        list.resolve([]);
        await refresh;
      });

      expect(result.current.library.savedProjects).toEqual([]);
      expect(revokeObjectURL).toHaveBeenCalledWith(image.url);
    });

    test('replacing a raster retires it even when its note save is still being reconciled', async () => {
      const visual = {
        id: 'visual',
        render: { kind: 'image' as const, asset },
        title: 'Persisted figure',
        slotId: 'visual-slot',
        createdAt: stored.updatedAt,
      };
      const snapshot = (generatedVisuals: (typeof visual)[]) => ({
        ...stored,
        learningPlan: buildTestLearningPlan([buildTestLesson({ id: 'lesson', generatedVisuals })]),
      });
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toHaveLength(1));
      const preview = await loadImage();
      const delayedRead = createDeferred<{ revision: number; snapshot: ProjectSnapshot }>();
      repositoryMocks.loadProjectWithRevision
        .mockResolvedValueOnce({ revision: 1, snapshot: snapshot([]) })
        .mockReturnValueOnce(delayedRead.promise);
      repositoryMocks.patchProject.mockResolvedValue(metadata(2));
      await act(async () => {
        expect(
          await result.current.library.saveLessonArtifactNote({
            note: 'Save this figure',
            lessonId: 'lesson',
            projectId,
            generatedVisuals: [visual],
          })
        ).toMatchObject({ saved: true });
      });
      const supersededRead = repositoryMocks.loadProjectWithRevision.mock.lastCall?.[1]?.signal;
      expect(supersededRead?.aborted).toBe(false);
      preview.release();
      repositoryMocks.loadProjectWithRevision
        .mockResolvedValueOnce({ revision: 2, snapshot: snapshot([visual]) })
        .mockResolvedValue({ revision: 3, snapshot: snapshot([]) });
      repositoryMocks.patchProject.mockResolvedValue(metadata(3));
      await act(async () => {
        expect(
          await result.current.library.replaceLessonGeneratedVisual({
            artifactId: `${projectId}:lesson:generated-visual:${visual.id}`,
            lessonId: 'lesson',
            projectId,
            visual: { ...visual, render: { kind: 'svg', code: '<svg />' } },
          })
        ).toEqual({ replaced: true });
      });
      delayedRead.resolve({ revision: 2, snapshot: snapshot([visual]) });

      expect(supersededRead?.aborted).toBe(true);
      expect(revokeObjectURL).toHaveBeenCalledWith(preview.url);
    });

    test('a late project deletion keeps another account’s copy intact', async () => {
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toHaveLength(1));
      const delayDeletion = createDeferred();
      repositoryMocks.deleteProject.mockReturnValueOnce(delayDeletion.promise);
      const deletion = result.current.library
        .deleteStoredProject(projectId)
        .catch((error: unknown) => error);
      await waitFor(() => expect(repositoryMocks.deleteProject).toHaveBeenCalledWith(projectId));

      saveSupabaseSession({ accessToken: 'replacement-session', user: { id: 'replacement-user' } });
      const image = await loadImage();
      await act(async () => {
        delayDeletion.resolve();
        expect(await deletion).toMatchObject({ name: 'AbortError' });
      });

      expect(revokeObjectURL).not.toHaveBeenCalled();
      expect((await loadImage()).url).toBe(image.url);
      image.release();
    });

    test.each([
      { previous: metadata(2), current: metadata(1), wasOpen: false },
      {
        previous: { ...metadata(1), incarnationId: 'original-project' },
        current: { ...metadata(1), incarnationId: 'replacement-project' },
        wasOpen: true,
      },
    ])('a recreated project releases images cached for its previous identity', async ({
      previous,
      current,
      wasOpen,
    }) => {
      repositoryMocks.listProjects.mockResolvedValue([previous]);
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toEqual([previous]));
      if (wasOpen) act(() => result.current.library.setCurrentProjectId(projectId));
      const image = await loadImage();
      image.release();

      repositoryMocks.listProjects.mockResolvedValue([current]);
      await act(async () => result.current.library.refreshSavedProjects());

      expect(result.current.library.savedProjects).toEqual([current]);
      expect(revokeObjectURL).toHaveBeenCalledWith(image.url);
      if (wasOpen) {
        expect(result.current.library.currentProjectId).toBeNull();
        expect(result.current.library.projectSyncState).toMatchObject({ kind: 'remoteDeleted' });
      }
    });

    test('a delayed library list keeps images opened in a replacement project', async () => {
      const original = { ...metadata(1), incarnationId: 'original-project' };
      const replacement = { ...metadata(1), incarnationId: 'replacement-project' };
      repositoryMocks.listProjects.mockResolvedValue([original]);
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toEqual([original]));
      const olderResponse = createDeferred<SavedProjectMeta[]>();
      repositoryMocks.listProjects.mockReturnValueOnce(olderResponse.promise);
      const olderRefresh = result.current.library.refreshSavedProjects();

      repositoryMocks.listProjects.mockResolvedValue([replacement]);
      await act(async () => result.current.library.refreshSavedProjects());
      const image = await loadImage();
      await act(async () => {
        olderResponse.resolve([]);
        await olderRefresh;
      });

      expect(result.current.library.savedProjects).toEqual([replacement]);
      expect(revokeObjectURL).not.toHaveBeenCalled();
      image.release();
    });

    test('two observations of the same replacement keep its reopened lesson active', async () => {
      const original = { ...metadata(1), incarnationId: 'original-project' };
      const replacement = { ...metadata(1), incarnationId: 'replacement-project' };
      repositoryMocks.listProjects.mockResolvedValue([original]);
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toEqual([original]));
      const first = createDeferred<SavedProjectMeta[]>();
      const second = createDeferred<SavedProjectMeta[]>();
      repositoryMocks.listProjects
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      const firstRefresh = result.current.library.refreshSavedProjects();
      const secondRefresh = result.current.library.refreshSavedProjects();
      await act(async () => {
        first.resolve([replacement]);
        await firstRefresh;
      });
      act(() => result.current.library.setCurrentProjectId(projectId));
      const image = await loadImage();

      await act(async () => {
        second.resolve([replacement]);
        await secondRefresh;
      });

      expect(result.current.library.currentProjectId).toBe(projectId);
      expect(revokeObjectURL).not.toHaveBeenCalled();
      image.release();
    });

    test('a replacement opened from stale metadata survives the old project’s deletion event', async () => {
      const original = { ...metadata(4), incarnationId: 'original-project' };
      const replacement = { ...metadata(1), incarnationId: 'replacement-project' };
      repositoryMocks.listProjects.mockResolvedValue([original]);
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toEqual([original]));
      repositoryMocks.loadProjectWithRevision.mockResolvedValue({
        incarnationId: replacement.incarnationId,
        revision: 1,
        snapshot: { ...stored, documentAssets },
      });
      await act(async () => {
        await result.current.library.validateStoredProjectForOpen(projectId);
      });
      act(() => result.current.library.setCurrentProjectId(projectId));
      const image = await loadImage();
      image.release();

      repositoryMocks.listProjects.mockResolvedValue([replacement]);
      await act(async () => {
        revisionListener?.({
          deleted: true,
          incarnationId: original.incarnationId,
          projectId,
          revision: 5,
        });
        await result.current.library.refreshSavedProjects();
      });

      expect(result.current.library.currentProjectId).toBe(projectId);
      expect(revokeObjectURL).not.toHaveBeenCalled();
    });

    test.each([
      'deleted',
      'recreated',
    ])('refreshing the library retires a newly saved project %s before its first listing', async change => {
      repositoryMocks.listProjects.mockResolvedValue([]);
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.isLibraryLoading).toBe(false));
      const beforeSave = createDeferred<SavedProjectMeta[]>();
      repositoryMocks.listProjects.mockReturnValueOnce(beforeSave.promise);
      const delayedList = result.current.library.refreshSavedProjects();
      const snapshot = { ...stored, documentAssets };
      repositoryMocks.saveProject.mockResolvedValueOnce({
        meta: { ...metadata(1), incarnationId: 'saved-project' },
        snapshot,
      });
      act(() => result.current.library.setCurrentProjectId(projectId));
      await act(async () => {
        await result.current.library.persistSnapshot(snapshot);
      });
      const image = await loadImage();
      image.release();

      await act(async () => {
        beforeSave.resolve([]);
        await delayedList;
      });
      expect(result.current.library.savedProjects).toHaveLength(1);
      expect(result.current.library.currentProjectId).toBe(projectId);
      expect(revokeObjectURL).not.toHaveBeenCalled();
      act(() => result.current.library.setCurrentProjectId(null));

      const latest =
        change === 'recreated' ? [{ ...metadata(1), incarnationId: 'recreated-project' }] : [];
      repositoryMocks.listProjects.mockResolvedValue(latest);
      await act(async () => result.current.library.refreshSavedProjects());

      expect(result.current.library.savedProjects).toEqual(latest);
      expect(revokeObjectURL).toHaveBeenCalledWith(image.url);
    });

    test('revisiting an image from a fallback revision reuses the saved download', async () => {
      repositoryMocks.loadProjectWithRevision.mockResolvedValue({ revision: 1, snapshot: stored });
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toHaveLength(1));
      await result.current.library.validateStoredProjectForOpen(projectId);
      repositoryMocks.loadProjectWithRevision.mockResolvedValue({
        revision: 2,
        snapshot: { ...stored, documentAssets },
      });
      await result.current.library.loadStoredProjectWithRevision(projectId);

      const first = await loadImage();
      first.release();
      await Promise.resolve();
      const revisited = await loadImage();

      expect(globalThis.fetch).toHaveBeenCalledOnce();
      expect(revokeObjectURL).not.toHaveBeenCalled();
      revisited.release();
    });

    test('opening a saved project retries under a new session for the same account', async () => {
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toHaveLength(1));
      const earlier = createDeferred<{ revision: number; snapshot: ProjectSnapshot }>();
      const current = { revision: 1, snapshot: stored };
      repositoryMocks.loadProjectWithRevision
        .mockReturnValueOnce(earlier.promise)
        .mockResolvedValue(current);
      const open = result.current.library.validateStoredProjectForOpen(projectId);
      await waitFor(() => expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledOnce());

      saveSupabaseSession({ accessToken: 'new-session-for-same-user', user: { id: 'test-user' } });
      earlier.resolve({ revision: 1, snapshot: { ...stored, title: 'Earlier cached title' } });

      expect(await open).toEqual(current);
      expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledTimes(2);
    });

    test.each([
      false,
      true,
    ])('a library refresh retires an image removed from a closed project (versioned view: %s)', async versioned => {
      repositoryMocks.loadProjectWithRevision.mockResolvedValue({
        revision: 1,
        snapshot: { ...stored, documentAssets },
      });
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toHaveLength(1));
      if (versioned) await result.current.library.validateStoredProjectForOpen(projectId);
      const image = await loadImage();
      image.release();

      repositoryMocks.listProjects.mockResolvedValue([metadata(2)]);
      repositoryMocks.loadProjectWithRevision.mockResolvedValue({ revision: 2, snapshot: stored });
      await act(async () => result.current.library.refreshSavedProjects());

      expect(result.current.library.currentProjectId).toBeNull();
      expect(revokeObjectURL).toHaveBeenCalledWith(image.url);
    });

    test('opening a recreated project preserves catch-up for other cached courses', async () => {
      const original = { ...metadata(1), incarnationId: 'original-project' };
      const recreated = { ...metadata(1), incarnationId: 'replacement-project' };
      const other = buildSnapshot('other-course', { documentAssets });
      const previous = { ...metadata(1), id: other.id };
      repositoryMocks.listProjects.mockResolvedValue([original, previous]);
      repositoryMocks.loadProjectWithRevision.mockResolvedValue({ revision: 1, snapshot: other });
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toHaveLength(2));
      await result.current.library.validateStoredProjectForOpen(other.id);
      const image = await acquireProjectImageUrl(other.id, asset, new AbortController().signal);
      image.release();

      const earlierList = createDeferred<SavedProjectMeta[]>();
      const latestProjects = [recreated, { ...previous, revision: 2 }];
      repositoryMocks.listProjects
        .mockReturnValueOnce(earlierList.promise)
        .mockResolvedValue(latestProjects);
      act(() => revisionReconnect?.());
      repositoryMocks.loadProjectWithRevision.mockImplementation(async id =>
        id === projectId
          ? { incarnationId: recreated.incarnationId, revision: 1, snapshot: stored }
          : { revision: 2, snapshot: { ...other, documentAssets: null } }
      );
      await act(async () => {
        await result.current.library.validateStoredProjectForOpen(projectId);
      });
      await act(async () => {
        earlierList.resolve(latestProjects);
      });

      expect(revokeObjectURL).toHaveBeenCalledWith(image.url);
    });

    test('a saved revision retires its removed image after the reader switches courses', async () => {
      const snapshot = { ...stored, documentAssets };
      repositoryMocks.loadProjectWithRevision.mockResolvedValue({ revision: 1, snapshot });
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toHaveLength(1));
      await result.current.library.validateStoredProjectForOpen(projectId);
      act(() => {
        result.current.library.setCurrentProjectId(projectId);
        result.current.domain.hydrateSnapshot(snapshot);
      });
      act(() => result.current.library.completeProjectHydration({ revision: 1, snapshot }));
      const image = await loadImage();

      const remote = createDeferred<{ revision: number; snapshot: ProjectSnapshot }>();
      repositoryMocks.listProjects.mockResolvedValue([metadata(2)]);
      repositoryMocks.loadProjectWithRevision.mockReturnValueOnce(remote.promise);
      act(() => revisionListener?.({ projectId, revision: 2 }));
      await waitFor(() => expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledTimes(2));
      expect(repositoryMocks.loadProjectWithRevision.mock.lastCall?.[1]).toMatchObject({
        waitForSourcePreparation: false,
      });
      act(() => result.current.library.setCurrentProjectId('other-project'));
      image.release();

      await act(async () => {
        remote.resolve({ revision: 2, snapshot: stored });
      });

      expect(result.current.library.currentProjectId).toBe('other-project');
      expect(revokeObjectURL).toHaveBeenCalledWith(image.url);
    });

    test('a late snapshot cannot revoke images from a replacement course', async () => {
      const original = { ...metadata(1), incarnationId: 'original-project' };
      const replacement = { ...metadata(1), incarnationId: 'replacement-project' };
      const snapshot = { ...stored, documentAssets };
      repositoryMocks.listProjects.mockResolvedValue([original]);
      repositoryMocks.loadProjectWithRevision.mockResolvedValue({ ...original, snapshot });
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toEqual([original]));
      await result.current.library.validateStoredProjectForOpen(projectId);
      act(() => {
        result.current.library.setCurrentProjectId(projectId);
        result.current.domain.hydrateSnapshot(snapshot);
      });
      act(() => result.current.library.completeProjectHydration({ revision: 1, snapshot }));

      const delayed = createDeferred<{
        incarnationId: string;
        revision: number;
        snapshot: ProjectSnapshot;
      }>();
      repositoryMocks.listProjects.mockResolvedValue([{ ...original, revision: 2 }]);
      repositoryMocks.loadProjectWithRevision.mockReturnValueOnce(delayed.promise);
      act(() => revisionListener?.({ projectId, revision: 2 }));
      await waitFor(() => expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledTimes(2));
      act(() => result.current.library.setCurrentProjectId(null));

      repositoryMocks.listProjects.mockResolvedValue([replacement]);
      repositoryMocks.loadProjectWithRevision.mockResolvedValue({ ...replacement, snapshot });
      await act(async () => {
        await result.current.library.validateStoredProjectForOpen(projectId);
      });
      act(() => result.current.library.setCurrentProjectId(projectId));
      const image = await loadImage();

      await act(async () => {
        delayed.resolve({ incarnationId: original.incarnationId, revision: 2, snapshot: stored });
      });

      expect(revokeObjectURL).not.toHaveBeenCalled();
      expect(result.current.library.currentProjectId).toBe(projectId);
      image.release();
    });

    test('an older snapshot does not discard an image retained by a newer remote revision', async () => {
      const snapshot = { ...stored, documentAssets };
      repositoryMocks.loadProjectWithRevision.mockResolvedValue({ revision: 1, snapshot });
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toHaveLength(1));
      await result.current.library.validateStoredProjectForOpen(projectId);
      act(() => {
        result.current.library.setCurrentProjectId(projectId);
        result.current.domain.hydrateSnapshot(snapshot);
      });
      act(() => result.current.library.completeProjectHydration({ revision: 1, snapshot }));
      const image = await loadImage();
      image.release();

      const older = createDeferred<{ revision: number; snapshot: ProjectSnapshot }>();
      repositoryMocks.listProjects.mockResolvedValue([metadata(2)]);
      repositoryMocks.loadProjectWithRevision
        .mockReturnValueOnce(older.promise)
        .mockResolvedValue({ revision: 3, snapshot });
      act(() => revisionListener?.({ projectId, revision: 2 }));
      await waitFor(() => expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledTimes(2));
      act(() => revisionListener?.({ projectId, revision: 3 }));
      await act(async () => {
        older.resolve({ revision: 2, snapshot: stored });
      });

      expect(revokeObjectURL).not.toHaveBeenCalled();
      expect((await loadImage()).url).toBe(image.url);
      expect(globalThis.fetch).toHaveBeenCalledOnce();
    });

    test('a confirmed remote deletion releases the active image when a list refresh fails', async () => {
      const original = { ...metadata(1), incarnationId: 'original-project' };
      repositoryMocks.listProjects.mockResolvedValue([original]);
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toEqual([original]));
      act(() => result.current.library.setCurrentProjectId(projectId));
      const image = await loadImage();

      repositoryMocks.listProjects.mockRejectedValueOnce(new Error('Synthetic list failure'));
      await act(async () => {
        revisionListener?.({
          deleted: true,
          incarnationId: original.incarnationId,
          projectId,
          revision: 2,
        });
      });

      expect(result.current.library.currentProjectId).toBeNull();
      expect(result.current.library.projectSyncState).toMatchObject({ kind: 'remoteDeleted' });
      expect(revokeObjectURL).toHaveBeenCalledWith(image.url);
      image.release();

      const replacement = { ...metadata(1), incarnationId: 'replacement-project' };
      repositoryMocks.listProjects.mockResolvedValue([replacement]);
      repositoryMocks.loadProjectWithRevision.mockResolvedValue({
        ...replacement,
        snapshot: stored,
      });
      await act(async () => result.current.library.refreshSavedProjects());

      expect(
        (await result.current.library.validateStoredProjectForOpen(projectId))?.incarnationId
      ).toBe(replacement.incarnationId);
    });

    test.each([
      false,
      true,
    ])('remote removal retires an image during local edits (open view: %s)', async viewOpen => {
      const snapshot = {
        ...stored,
        documentAssets,
        learningPlan: buildTestLearningPlan([], { title: 'Stored title' }),
      };
      repositoryMocks.loadProjectWithRevision.mockResolvedValue({ revision: 1, snapshot });
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toHaveLength(1));
      await result.current.library.validateStoredProjectForOpen(projectId);
      act(() => {
        result.current.library.setCurrentProjectId(projectId);
        result.current.domain.hydrateSnapshot(snapshot);
      });
      act(() => result.current.library.completeProjectHydration({ revision: 1, snapshot }));
      const image = await loadImage();
      if (!viewOpen) image.release();

      act(() =>
        result.current.domain.hydrateSnapshot({
          ...snapshot,
          learningPlan: { ...snapshot.learningPlan, title: 'Local edit' },
        })
      );
      repositoryMocks.listProjects.mockResolvedValue([metadata(2)]);
      repositoryMocks.loadProjectWithRevision.mockResolvedValue({
        revision: 2,
        snapshot: { ...snapshot, documentAssets: null },
      });
      if (viewOpen) await act(async () => result.current.library.refreshSavedProjects());
      else
        await act(async () => {
          revisionListener?.({ projectId, revision: 2 });
        });

      expect(result.current.domain.domainState.learningPlan?.title).toBe('Local edit');
      if (viewOpen) {
        expect(revokeObjectURL).not.toHaveBeenCalled();
        image.release();
        await Promise.resolve();
      }
      expect(revokeObjectURL).toHaveBeenCalledWith(image.url);
    });

    test.each([
      'removal',
      'legacy import',
      'removal overlapping catch-up',
    ])('%s retires an image first opened after it was saved', async operation => {
      const { result } = renderHook(useSession);
      await waitFor(() => expect(result.current.library.savedProjects).toHaveLength(1));
      act(() => result.current.library.setCurrentProjectId(projectId));
      repositoryMocks.patchProject.mockResolvedValue(metadata(2));
      repositoryMocks.loadProjectWithRevision.mockResolvedValue({
        revision: 2,
        snapshot: { ...stored, documentAssets },
      });
      await act(async () => {
        expect(
          await result.current.library.patchSectionLessonContent('lesson', {}, { documentAssets })
        ).toBe(true);
      });
      const image = await loadImage();
      image.release();

      repositoryMocks.listProjects.mockResolvedValue([metadata(3)]);
      if (operation === 'legacy import') {
        repositoryMocks.importProject.mockResolvedValue({ meta: metadata(3), snapshot: stored });
        await act(async () => {
          await result.current.library.importProjectData(stored);
        });
      } else {
        const delayedRead = createDeferred<{ revision: number; snapshot: ProjectSnapshot }>();
        repositoryMocks.patchProject.mockResolvedValue(metadata(3));
        repositoryMocks.loadProjectWithRevision.mockResolvedValue({
          revision: 3,
          snapshot: stored,
        });
        if (operation === 'removal overlapping catch-up') {
          repositoryMocks.loadProjectWithRevision.mockReturnValueOnce(delayedRead.promise);
        }
        await act(async () => {
          expect(
            await result.current.library.patchSectionLessonContent(
              'lesson',
              {},
              { documentAssets: null }
            )
          ).toBe(true);
        });
        if (operation === 'removal overlapping catch-up') {
          await act(async () => result.current.library.refreshSavedProjects());
          delayedRead.resolve({ revision: 2, snapshot: { ...stored, documentAssets } });
        }
      }

      await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith(image.url));
    });
  });

  test.each([
    { destination: 'project-2', succeeds: true },
    { destination: 'project-2', succeeds: false },
    { destination: 'project-1', succeeds: true },
    { destination: 'project-1', succeeds: false },
  ])('keeps concept saves with their course across navigation ($destination, success: $succeeds)', async ({
    destination,
    succeeds,
  }) => {
    const aid = (id: string): LessonLearningAid => ({
      id,
      kind: 'definition',
      title: id,
      content: `Definition ${id}`,
    });
    const originalAids = [aid('original')];
    const savedAids = [aid('saved')];
    const otherAids = [aid('other-course')];
    const snapshot = (id: string, learningAids: LessonLearningAid[]) =>
      buildSnapshot(id, {
        activeSectionId: 'lesson-1',
        learningPlan: buildTestLearningPlan([
          buildTestLesson({ id: 'lesson-1', content: 'Lesson', learningAids }),
          buildTestLesson({ id: 'lesson-2', content: 'Next lesson' }),
        ]),
      });
    const first = snapshot('project-1', originalAids);
    const second = snapshot('project-2', otherAids);
    const store = new InMemoryProjectStore();
    const userId = 'concept-save-learner';
    for (const project of [first, second])
      await store.saveProject(userId, project as unknown as StoredProjectSnapshot);
    repositoryMocks.listProjects.mockImplementation(() => store.listProjects(userId));
    repositoryMocks.saveProject.mockImplementation((project, options) =>
      store.saveProject(userId, project, options)
    );
    let finish!: () => void;
    repositoryMocks.patchProject.mockImplementation(async (id, patch, options) => {
      await new Promise<void>(resolve => {
        finish = resolve;
      });
      if (!succeeds) throw new ProjectStorageError('Save failed', 'unknown');
      return store.patchProject(userId, id, patch, options);
    });
    const { result, unmount } = renderHook(useReaderSaveSession);
    await waitFor(() => expect(result.current.library.isLibraryLoading).toBe(false));
    act(() => {
      result.current.domain.hydrateSnapshot(first);
      result.current.library.setCurrentProjectId(first.id);
    });
    act(() => result.current.library.completeProjectHydration({ snapshot: first, revision: 1 }));
    let saving!: Promise<boolean>;
    act(() => {
      saving = result.current.shell.header.onSaveLearningAids(savedAids);
    });
    await waitFor(() => expect(repositoryMocks.patchProject).toHaveBeenCalledOnce());
    act(() => {
      if (destination === second.id) {
        result.current.library.setProjectHydrated(false);
        result.current.library.setCurrentProjectId(second.id);
        result.current.domain.hydrateSnapshot(second);
      } else {
        result.current.domain.setActiveSectionId('lesson-2');
      }
    });
    if (destination === second.id)
      act(() => result.current.library.completeProjectHydration({ snapshot: second, revision: 1 }));
    await act(async () => {
      finish();
      await saving;
    });
    await expect(saving).resolves.toBe(succeeds);
    const expectedAids =
      destination === second.id ? otherAids : succeeds ? savedAids : originalAids;
    expect(result.current.domain.learningPlan?.modules[0]?.children[0]).toMatchObject({
      learningAids: expectedAids,
    });
    // A later real snapshot write must not persist the old course's concepts into the destination.
    await act(async () => {
      await result.current.library.saveCurrentProject();
    });
    const reloadedDestination = await store.loadProject(userId, destination);
    expect(reloadedDestination?.learningPlan?.modules?.[0]?.children?.[0]).toMatchObject({
      learningAids: expectedAids,
    });
    const reloadedOrigin = await store.loadProject(userId, first.id);
    expect(reloadedOrigin?.learningPlan?.modules?.[0]?.children?.[0]).toMatchObject({
      learningAids: succeeds ? savedAids : originalAids,
    });
    if (destination === second.id) expect(result.current.library.storageError).toBeNull();
    unmount();
  });

  test.each([
    false,
    true,
  ])('applies decoded exercise files only in their originating course (switch: %s)', async switchProject => {
    const { result, unmount } = renderHook(useReaderSaveSession);
    await waitFor(() => expect(result.current.library.isLibraryLoading).toBe(false));
    act(() => result.current.library.setCurrentProjectId('project-1'));
    let finishRead!: (bytes: ArrayBuffer) => void;
    const file = new File(['answer'], 'answer.txt', { type: 'text/plain' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: () =>
        new Promise<ArrayBuffer>(resolve => {
          finishRead = resolve;
        }),
    });
    const nextFile = new File(['next answer'], 'next.txt', { type: 'text/plain' });
    const readNextFile = vi.fn(async () => new TextEncoder().encode('next answer').buffer);
    Object.defineProperty(nextFile, 'arrayBuffer', { value: readNextFile });
    act(() =>
      result.current.shell.content.onAttachExerciseFiles('exercise-1', [
        file,
        nextFile,
      ] as unknown as FileList)
    );
    if (switchProject) act(() => result.current.library.setCurrentProjectId('project-2'));
    await act(async () => {
      finishRead(new TextEncoder().encode('answer').buffer);
    });
    if (switchProject) {
      expect(readNextFile).not.toHaveBeenCalled();
      expect(result.current.attachExerciseFiles).not.toHaveBeenCalled();
    } else
      expect(result.current.attachExerciseFiles).toHaveBeenCalledWith('exercise-1', [
        expect.objectContaining({ name: 'answer.txt', kind: 'text', data: 'answer' }),
        expect.objectContaining({ name: 'next.txt', kind: 'text', data: 'next answer' }),
      ]);
    unmount();
  });

  test('loads and sorts saved projects by last opened time', async () => {
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('older', '2026-04-01T10:00:00.000Z'),
      buildMeta('newer', '2026-04-02T10:00:00.000Z'),
    ]);

    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );

    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    expect(result.current.savedProjects.map(project => project.id)).toEqual(['newer', 'older']);
  });

  test('renames a project with a granular title patch and syncs the visible metadata', async () => {
    const originalMeta = buildMeta('course', '2026-04-02T10:00:00.000Z', 4);
    repositoryMocks.listProjects.mockResolvedValue([originalMeta]);
    repositoryMocks.patchProject.mockResolvedValue({
      ...originalMeta,
      title: 'Titolo nuovo',
      revision: 5,
    });

    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    act(() => result.current.setCurrentProjectId('course'));
    expect(result.current.getCurrentProjectId()).toBe('course');

    await act(async () => {
      await result.current.renameProject('course', 'Titolo nuovo');
    });

    expect(repositoryMocks.patchProject).toHaveBeenCalledWith(
      'course',
      { title: 'Titolo nuovo', updatedAt: expect.any(String) },
      { expectedRevision: 4 }
    );
    expect(result.current.savedProjects[0]).toMatchObject({
      title: 'Titolo nuovo',
      revision: 5,
    });
  });

  test('retains draft extensions across explicit saves and subsequent domain saves', async () => {
    const initial = {
      ...buildSnapshot('draft'),
      source: null,
      learningPlan: null,
      extensions: { integration: 'existing' },
    };
    repositoryMocks.loadProject.mockResolvedValue(initial);
    repositoryMocks.saveProject.mockImplementation(async snapshot => ({
      meta: { ...buildMeta('draft', initial.lastOpenedAt), hasSourceFile: false },
      snapshot,
    }));
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    await act(async () => {
      await result.current.loadStoredProject('draft');
    });
    act(() => result.current.setCurrentProjectId('draft'));
    await act(async () => {
      await result.current.saveCurrentProject({
        extensions: { courseInterviewInitialMessage: 'Query optimization' },
      });
    });
    await act(async () => {
      await result.current.saveCurrentProject();
    });
    expect(repositoryMocks.saveProject.mock.calls.at(-1)?.[0].extensions).toEqual({
      integration: 'existing',
      courseInterviewInitialMessage: 'Query optimization',
    });
  });

  test.each(
    [true, false].flatMap(withExtensions =>
      (['legacy', 'archive'] as const).map(kind => ({ withExtensions, kind }))
    )
  )('imports replace cached metadata before autosave ($kind, extensions: $withExtensions)', async ({
    withExtensions,
    kind,
  }) => {
    const previous = buildSnapshot('draft', {
      title: 'Previous title',
      extensions: { courseInterviewInitialMessage: 'Previous objective', obsolete: true },
    });
    const imported = buildSnapshot(kind === 'legacy' ? 'draft' : 'archive-draft', {
      title: 'Imported title',
      ...(withExtensions
        ? { extensions: { courseInterviewInitialMessage: 'Imported objective', imported: true } }
        : {}),
    });
    repositoryMocks.loadProject.mockResolvedValue(previous);
    repositoryMocks.importProject.mockResolvedValue({
      meta: buildMeta(imported.id, imported.lastOpenedAt),
      snapshot: imported,
    });
    repositoryMocks.importProjectArchive.mockResolvedValue({
      meta: buildMeta(imported.id, imported.lastOpenedAt),
      snapshot: imported,
    });
    repositoryMocks.saveProject.mockImplementation(async snapshot => ({
      meta: buildMeta(snapshot.id, snapshot.lastOpenedAt),
      snapshot,
    }));
    const { result } = renderHook(useSession);
    await waitFor(() => expect(result.current.library.isLibraryLoading).toBe(false));
    await act(async () => {
      await result.current.library.loadStoredProject('draft');
    });
    await act(async () => {
      const committed =
        kind === 'legacy'
          ? await result.current.library.importProjectData(imported)
          : await result.current.library.importProjectArchive(new Blob(['archive']), imported.id);
      result.current.library.setCurrentProjectId(committed.snapshot.id);
      result.current.domain.hydrateSnapshot(committed.snapshot);
    });
    act(() => result.current.library.setProjectHydrated(true));
    act(() => result.current.domain.setIsLearnMode(true));
    await waitFor(() => expect(repositoryMocks.saveProject).toHaveBeenCalled());
    const saved = repositoryMocks.saveProject.mock.calls.at(-1)?.[0];
    expect(saved.title).toBe('Imported title');
    expect(saved.extensions).toEqual(imported.extensions);
  });

  test('serializes favorite writes and immediately syncs returned server metadata', async () => {
    const originalMeta = buildMeta('course', '2026-04-02T10:00:00.000Z', 4);
    repositoryMocks.listProjects.mockResolvedValue([originalMeta]);
    repositoryMocks.setProjectFavorite.mockResolvedValue({
      ...originalMeta,
      isFavorite: true,
      revision: 5,
    });

    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    await act(async () => {
      await result.current.setProjectFavorite('course', true);
    });

    expect(repositoryMocks.setProjectFavorite).toHaveBeenCalledWith('course', true, {
      expectedRevision: 4,
    });
    expect(result.current.savedProjects[0]).toMatchObject({ isFavorite: true, revision: 5 });
  });

  test.each([
    'rename',
    'favorite',
    'import',
  ] as const)('uses refreshed revisions for %s after leaving a previously loaded course', async action => {
    const store = new InMemoryProjectStore();
    const userId = 'learner';
    const initial = buildSnapshot('course', { learningPlan: buildTestLearningPlan() });
    await store.saveProject(userId, initial as unknown as StoredProjectSnapshot);
    repositoryMocks.listProjects.mockImplementation(() => store.listProjects(userId));
    repositoryMocks.patchProject.mockImplementation((id, patch, options) =>
      store.patchProject(userId, id, patch, options)
    );
    repositoryMocks.setProjectFavorite.mockImplementation((id, favorite, options) =>
      store.setProjectFavorite(userId, id, favorite, options)
    );
    repositoryMocks.importProject.mockImplementation(data => store.importProject(userId, data));
    repositoryMocks.saveProject.mockImplementation((snapshot, options) =>
      store.saveProject(userId, snapshot, options)
    );
    const { result } = renderHook(useSession);
    await waitFor(() => expect(result.current.library.isLibraryLoading).toBe(false));
    act(() => {
      result.current.library.setCurrentProjectId(initial.id);
      result.current.domain.hydrateSnapshot(initial);
    });
    act(() => result.current.library.completeProjectHydration({ snapshot: initial, revision: 1 }));
    act(() => {
      result.current.library.setProjectHydrated(false);
      result.current.library.setCurrentProjectId('other-course');
      result.current.domain.hydrateSnapshot(buildSnapshot('other-course'));
    });
    await store.patchProject(
      userId,
      initial.id,
      { title: 'Remote title' },
      { expectedRevision: 1 }
    );
    await act(async () => {
      await result.current.library.refreshSavedProjects();
    });
    await act(async () => {
      if (action === 'rename') {
        expect(await result.current.library.renameProject(initial.id, 'New title')).toMatchObject({
          title: 'New title',
          revision: 3,
        });
      } else if (action === 'favorite') {
        expect(await result.current.library.setProjectFavorite(initial.id, true)).toMatchObject({
          isFavorite: true,
          revision: 3,
        });
      } else {
        const imported = await result.current.library.importProjectData({
          ...initial,
          updatedAt: new Date().toISOString(),
        });
        expect(imported.meta.revision).toBe(3);
        result.current.domain.hydrateSnapshot(imported.snapshot);
        result.current.library.setCurrentProjectId(initial.id);
      }
    });
    if (action === 'import') {
      act(() => result.current.library.setProjectHydrated(true));
      await act(async () => {
        expect(await result.current.library.saveCurrentProject()).toMatchObject({
          meta: { revision: 4 },
        });
      });
    }
  });

  test('keeps snapshot and source loaders stable across workspace rerenders', async () => {
    const { rerender, result } = renderHook(
      ({ domainState }: { domainState: WorkspaceDomainState }) =>
        useProjectLibrary({ domainState, hydrateSnapshot: vi.fn() }),
      { initialProps: { domainState: createEmptyWorkspaceDomainState() } }
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    const initialLoaders = {
      loadProjectsById: result.current.loadProjectsById,
      loadStoredProject: result.current.loadStoredProject,
      loadStoredProjectCover: result.current.loadStoredProjectCover,
      loadStoredProjectSource: result.current.loadStoredProjectSource,
      saveStoredProjectCover: result.current.saveStoredProjectCover,
    };

    rerender({ domainState: createEmptyWorkspaceDomainState() });

    expect({
      loadProjectsById: result.current.loadProjectsById,
      loadStoredProject: result.current.loadStoredProject,
      loadStoredProjectCover: result.current.loadStoredProjectCover,
      loadStoredProjectSource: result.current.loadStoredProjectSource,
      saveStoredProjectCover: result.current.saveStoredProjectCover,
    }).toEqual(initialLoaders);
  });

  test('imports folders and placements from a complete library backup', async () => {
    const timestamp = '2026-04-02T10:00:00.000Z';
    const archive = await createLibraryArchiveBlob([buildSnapshot('course-one')], {
      folders: [
        {
          id: 'old-folder',
          name: 'Matematica',
          parentFolderId: null,
          createdAt: timestamp,
          updatedAt: timestamp,
          order: 0,
        },
      ],
      placements: [
        { projectId: 'course-one', folderId: 'old-folder', order: 0, updatedAt: timestamp },
      ],
    });
    const file = new File([archive], 'library.nous-library.zip');
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    await act(async () => {
      await result.current.importLibraryBackup(file);
    });

    expect(repositoryMocks.importProjectArchive).toHaveBeenCalledTimes(1);
    const importedProjectId = repositoryMocks.importProjectArchive.mock.calls[0]?.[1];
    expect(importedProjectId).not.toBe('course-one');
    expect(repositoryMocks.createFolder).toHaveBeenCalledWith({
      name: 'Matematica',
      parentFolderId: null,
    });
    expect(repositoryMocks.moveProjects).toHaveBeenCalledWith([importedProjectId], 'folder-1', 0);
  });

  test('retains 10 valid courses and their organization when course 7 of 11 is corrupt', async () => {
    const timestamp = '2026-04-02T10:00:00.000Z';
    const projects = Array.from({ length: 11 }, (_, index) => buildSnapshot(`course-${index + 1}`));
    const archive = await createLibraryArchiveBlob(projects, {
      folders: [
        {
          id: 'old-folder',
          name: 'Materie',
          parentFolderId: null,
          createdAt: timestamp,
          updatedAt: timestamp,
          order: 0,
        },
      ],
      placements: projects.map((project, index) => ({
        projectId: project.id,
        folderId: 'old-folder',
        order: index,
        updatedAt: timestamp,
      })),
    });
    const zip = await JSZip.loadAsync(await archive.arrayBuffer());
    zip.file('projects/007-course-7.nous.zip', new Uint8Array([0x6e, 0x6f, 0x75, 0x73]), {
      binary: true,
      compression: 'STORE',
    });
    const file = new File(
      [new Uint8Array(await zip.generateAsync({ type: 'uint8array' }))],
      'library.nous-library.zip'
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    let importError: unknown;
    await act(async () => {
      try {
        await result.current.importLibraryBackup(file);
      } catch (error) {
        importError = error;
      }
    });

    expect(importError).toMatchObject({
      code: 'LIBRARY_ARCHIVE_PROJECT_INVALID',
      result: {
        importedProjects: expect.arrayContaining([
          expect.objectContaining({ projectCount: 11, projectIndex: 1 }),
          expect.objectContaining({ projectCount: 11, projectIndex: 11 }),
        ]),
        notAttemptedProjects: [],
        rejectedProjects: [
          expect.objectContaining({
            code: 'LIBRARY_ARCHIVE_PROJECT_INVALID',
            id: 'course-7',
            projectCount: 11,
            projectIndex: 7,
          }),
        ],
      },
    });
    expect(repositoryMocks.importProjectArchive).toHaveBeenCalledTimes(10);
    expect(repositoryMocks.deleteProject).not.toHaveBeenCalled();
    expect(repositoryMocks.createFolder).toHaveBeenCalledWith({
      name: 'Materie',
      parentFolderId: null,
    });
    expect(repositoryMocks.moveProjects.mock.calls.map(call => call[2])).toEqual(
      Array.from({ length: 10 }, (_, index) => index)
    );
  });

  test('preserves the partial import result when the final library refresh fails', async () => {
    const timestamp = '2026-04-02T10:00:00.000Z';
    const projects = [buildSnapshot('course-one'), buildSnapshot('course-two')];
    const archive = await createLibraryArchiveBlob(projects, {
      folders: [],
      placements: projects.map((project, index) => ({
        projectId: project.id,
        folderId: null,
        order: index,
        updatedAt: timestamp,
      })),
    });
    const zip = await JSZip.loadAsync(await archive.arrayBuffer());
    zip.file('projects/002-course-two.nous.zip', new Uint8Array([0x6e, 0x6f, 0x75, 0x73]), {
      binary: true,
      compression: 'STORE',
    });
    const file = new File(
      [new Uint8Array(await zip.generateAsync({ type: 'uint8array' }))],
      'library.nous-library.zip'
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    repositoryMocks.listProjects.mockRejectedValueOnce(new Error('refresh failed'));

    let importError: unknown;
    render(
      <AccountSettingsDialog
        account={{ id: 'account' }}
        initialSection="data"
        onAccountChange={vi.fn()}
        onClose={vi.fn()}
        onImportLibraryBackup={async selectedFile => {
          try {
            return await result.current.importLibraryBackup(selectedFile);
          } catch (error) {
            importError = error;
            throw error;
          }
        }}
      />
    );
    fireEvent.change(screen.getByLabelText('Seleziona backup completo Nous'), {
      target: { files: [file] },
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('1 corso importato. 1 corso rifiutato');
    expect(alert).toHaveTextContent(
      'I corsi sono stati importati. Ricarica la libreria per visualizzarli.'
    );
    expect(importError).toMatchObject({
      refreshFailed: true,
      code: 'LIBRARY_ARCHIVE_PROJECT_INVALID',
      result: {
        importedProjects: [expect.objectContaining({ id: 'course-one', projectIndex: 1 })],
        notAttemptedProjects: [],
        rejectedProjects: [expect.objectContaining({ id: 'course-two', projectIndex: 2 })],
      },
    });

    expect(result.current.projectSyncState).toMatchObject({ kind: 'load', phase: 'failed' });
    expect(repositoryMocks.importProjectArchive).toHaveBeenCalledTimes(1);
    expect(repositoryMocks.deleteProject).not.toHaveBeenCalled();
  });

  test('does not claim committed courses when every course is rejected and reload fails', async () => {
    const snapshot = buildSnapshot('course-one');
    const archive = await createLibraryArchiveBlob([snapshot], {
      folders: [],
      placements: [
        { projectId: snapshot.id, folderId: null, order: 0, updatedAt: snapshot.updatedAt },
      ],
    });
    const zip = await JSZip.loadAsync(await archive.arrayBuffer());
    zip.file('projects/001-course-one.nous.zip', new Uint8Array([0x6e, 0x6f, 0x75, 0x73]));
    const file = new File(
      [new Uint8Array(await zip.generateAsync({ type: 'uint8array' }))],
      'invalid-library.zip'
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    repositoryMocks.listProjects.mockRejectedValueOnce(new Error('reload failed'));
    render(
      <AccountSettingsDialog
        account={{ id: 'account' }}
        initialSection="data"
        onAccountChange={vi.fn()}
        onClose={vi.fn()}
        onImportLibraryBackup={result.current.importLibraryBackup}
      />
    );
    fireEvent.change(screen.getByLabelText('Seleziona backup completo Nous'), {
      target: { files: [file] },
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('0 corsi importati. 1 corso rifiutato');
    expect(alert).not.toHaveTextContent('I corsi sono stati importati.');
    expect(result.current.storageError).toBeNull();
    expect(repositoryMocks.importProjectArchive).not.toHaveBeenCalled();
  });

  test('keeps unexpected initial library exception text out of visible storage state', async () => {
    const error = new Error('private runtime response detail');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    repositoryMocks.listProjects.mockRejectedValueOnce(error);
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    expect(result.current.storageError).toBe('Operazione non riuscita. Riprova.');
    expect(result.current.projectSyncState).toMatchObject({
      kind: 'load',
      phase: 'failed',
      message: result.current.storageError,
    });
    expect(warn).toHaveBeenCalledWith('[Nous] Project storage operation failed', error);
    warn.mockRestore();
  });

  test.each([
    false,
    true,
  ])('ignores an older background read after committed import (failed: %s)', async fails => {
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    let complete!: (projects: SavedProjectMeta[]) => void;
    let reject!: (error: Error) => void;
    const oldRead = new Promise<SavedProjectMeta[]>((resolve, fail) => {
      complete = resolve;
      reject = fail;
    });
    repositoryMocks.listProjects.mockReturnValueOnce(oldRead);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(repositoryMocks.listProjects).toHaveBeenCalledTimes(2));
    repositoryMocks.listProjects.mockResolvedValueOnce([
      buildMeta('committed-course', '2026-04-02T10:00:00.000Z'),
    ]);
    repositoryMocks.listFolders.mockRejectedValueOnce(new Error('post-import read failed'));
    await act(async () => {
      await result.current.importProjectData(buildSnapshot('committed-course'));
    });
    const warning = result.current.storageError;
    expect(warning).toBe('I corsi sono stati importati. Ricarica la libreria per visualizzarli.');
    await act(async () => {
      if (fails) reject(new Error('old background failure'));
      else complete([]);
      await oldRead.catch(() => undefined);
    });
    expect(result.current.savedProjects.map(project => project.id)).toContain('committed-course');
    expect(result.current.storageError).toBe(warning);
    expect(result.current.projectSyncState).toMatchObject({ kind: 'load', phase: 'failed' });
  });

  test.each([
    { importing: false, fails: false },
    { importing: true, fails: false },
    { importing: false, fails: true },
    { importing: true, fails: true },
  ])('requeues a superseded revision metadata read (import: $importing, failed: $fails)', async ({
    importing,
    fails,
  }) => {
    const hydrateSnapshot = vi.fn();
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
    ]);
    const { result } = renderHook(() =>
      useProjectLibrary({ domainState: createEmptyWorkspaceDomainState(), hydrateSnapshot })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });
    let complete!: (value: SavedProjectMeta[]) => void;
    let reject!: (error: Error) => void;
    const oldRead = new Promise<SavedProjectMeta[]>((resolve, fail) => {
      complete = resolve;
      reject = fail;
    });
    repositoryMocks.listProjects.mockReturnValueOnce(oldRead);
    act(() => {
      revisionListener?.({ projectId: 'project-1', revision: 2 });
    });
    await waitFor(() => expect(repositoryMocks.listProjects).toHaveBeenCalledTimes(2));
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2),
    ]);
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 2,
      snapshot: buildSnapshot('project-1', { title: 'Current remote course' }),
    });
    await act(async () => {
      if (importing) await result.current.importProjectData(buildSnapshot('unrelated-course'));
      else await result.current.refreshLibraryState();
      if (fails) reject(new Error('superseded metadata read failed'));
      else complete([]);
      await oldRead.catch(() => undefined);
    });
    await waitFor(() => expect(hydrateSnapshot).toHaveBeenCalledOnce());
    expect(hydrateSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'project-1', title: 'Current remote course' })
    );
    expect(result.current.currentProjectId).toBe('project-1');
  });

  test.each([
    false,
    true,
  ])('retains committed-import guidance across failed reads with an older error: %s', async superseded => {
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    repositoryMocks.saveProject.mockRejectedValueOnce(new Error('earlier storage failure'));
    await act(async () => {
      await result.current.persistSnapshot(buildSnapshot('old-project'));
    });
    expect(result.current.storageError).not.toBeNull();
    let reject!: (reason: Error) => void;
    const oldRead = new Promise<SavedProjectMeta[]>((_, fail) => {
      reject = fail;
    });
    repositoryMocks.listProjects.mockReturnValueOnce(oldRead);
    let importing!: Promise<unknown>;
    act(() => {
      importing = result.current.importProjectData(buildSnapshot('committed-course'));
    });
    await waitFor(() => expect(repositoryMocks.listProjects).toHaveBeenCalledTimes(2));
    if (superseded) {
      repositoryMocks.listProjects.mockRejectedValueOnce(new Error('new refresh failure'));
      await act(async () => {
        await result.current.refreshLibraryState().catch(() => undefined);
      });
    }
    await act(async () => {
      reject(new Error('post-import failure'));
      await importing;
    });
    expect(result.current.storageError).toBe(
      'I corsi sono stati importati. Ricarica la libreria per visualizzarli.'
    );
    expect(result.current.projectSyncState).toMatchObject({ kind: 'load', phase: 'failed' });
  });

  test.each([
    'refresh',
    'import',
    'failed-import-read',
  ] as const)('applies a pending remote snapshot after supersession by %s', async supersession => {
    const hydrateSnapshot = vi.fn();
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
    ]);
    const { result } = renderHook(() =>
      useProjectLibrary({ domainState: createEmptyWorkspaceDomainState(), hydrateSnapshot })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });
    let complete!: (value: { revision: number; snapshot: ProjectSnapshot }) => void;
    let reject!: (error: Error) => void;
    const oldRead = new Promise<{ revision: number; snapshot: ProjectSnapshot }>(
      (resolve, fail) => {
        complete = resolve;
        reject = fail;
      }
    );
    repositoryMocks.loadProjectWithRevision.mockReturnValueOnce(oldRead);
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2),
    ]);
    act(() => {
      revisionListener?.({ projectId: 'project-1', revision: 2 });
    });
    await waitFor(() => expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledTimes(1));
    const freshSnapshot = buildSnapshot('project-1', { title: 'Current remote course' });
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 2,
      snapshot: freshSnapshot,
    });
    await act(async () => {
      if (supersession === 'refresh') await result.current.refreshLibraryState();
      else await result.current.importProjectData(buildSnapshot('unrelated-course'));
    });
    await act(async () => {
      if (supersession === 'failed-import-read') reject(new Error('superseded snapshot failed'));
      else complete({ revision: 2, snapshot: buildSnapshot('project-1') });
      await oldRead.catch(() => undefined);
    });
    await waitFor(() => expect(hydrateSnapshot).toHaveBeenCalledOnce());
    expect(hydrateSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'project-1',
        ...(supersession === 'refresh' ? {} : { title: freshSnapshot.title }),
      })
    );
    expect(result.current.currentProjectId).toBe('project-1');
  });

  test.each([
    'project',
    'library',
  ] as const)('settles a committed %s import when a superseding full refresh succeeds', async kind => {
    const snapshot = buildSnapshot('committed-course');
    const file = new File(
      [
        await createLibraryArchiveBlob([snapshot], {
          folders: [],
          placements: [
            { projectId: snapshot.id, folderId: null, order: 0, updatedAt: snapshot.updatedAt },
          ],
        }),
      ],
      'library.nous-library.zip'
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    let complete!: (projects: SavedProjectMeta[]) => void;
    repositoryMocks.listProjects.mockReturnValueOnce(
      new Promise<SavedProjectMeta[]>(resolve => {
        complete = resolve;
      })
    );
    let importing!: Promise<unknown>;
    act(() => {
      importing =
        kind === 'project'
          ? result.current.importProjectData(snapshot)
          : result.current.importLibraryBackup(file);
    });
    await waitFor(() => expect(repositoryMocks.listProjects).toHaveBeenCalledTimes(2));
    repositoryMocks.listProjects.mockResolvedValue([buildMeta(snapshot.id, snapshot.updatedAt)]);
    await act(async () => {
      await result.current.refreshLibraryState();
    });
    expect(result.current.projectSyncState).toEqual({ kind: 'idle' });
    await act(async () => {
      complete([]);
      await importing;
    });
    expect(result.current.projectSyncState).toEqual({ kind: 'idle' });
    expect(result.current.storageError).toBeNull();
    expect(result.current.savedProjects.map(project => project.id)).toContain(snapshot.id);
  });

  test.each([
    'snapshot',
    'missing',
    'failed',
  ] as const)('ignores an older background snapshot after committed import (%s)', async outcome => {
    const hydrateSnapshot = vi.fn();
    const firstMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1);
    const nextMeta = buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2);
    repositoryMocks.listProjects.mockResolvedValue([firstMeta]);
    const { result } = renderHook(() =>
      useProjectLibrary({ domainState: createEmptyWorkspaceDomainState(), hydrateSnapshot })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });
    let complete!: (value: { revision: number; snapshot: ProjectSnapshot } | null) => void;
    let reject!: (error: Error) => void;
    const oldRead = new Promise<{ revision: number; snapshot: ProjectSnapshot } | null>(
      (resolve, fail) => {
        complete = resolve;
        reject = fail;
      }
    );
    repositoryMocks.loadProjectWithRevision.mockReturnValueOnce(oldRead);
    repositoryMocks.listProjects.mockResolvedValue([nextMeta]);
    act(() => {
      revisionListener?.({ projectId: 'project-1', revision: 2 });
    });
    await waitFor(() => expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledTimes(1));
    repositoryMocks.listFolders.mockRejectedValueOnce(new Error('post-import read failed'));
    await act(async () => {
      await result.current.importProjectData(buildSnapshot('project-1'));
      // The file-import controller adopts the imported workspace before returning.
      result.current.setCurrentProjectId('project-1');
    });
    const warning = result.current.storageError;
    expect(warning).toBe('I corsi sono stati importati. Ricarica la libreria per visualizzarli.');
    await act(async () => {
      if (outcome === 'failed') reject(new Error('old snapshot failed'));
      else
        complete(
          outcome === 'missing' ? null : { revision: 2, snapshot: buildSnapshot('project-1') }
        );
      await oldRead.catch(() => undefined);
    });
    expect(hydrateSnapshot).not.toHaveBeenCalled();
    expect(result.current.currentProjectId).toBe('project-1');
    expect(result.current.storageError).toBe(warning);
    expect(result.current.projectSyncState).toMatchObject({ kind: 'load', phase: 'failed' });
  });

  test.each([
    ['initial', false],
    ['initial', true],
    ['manual', false],
    ['manual', true],
  ] as const)('keeps a committed import and warning when an older %s refresh finishes last (failed: %s)', async (refreshKind, fails) => {
    let finishOldRead!: (projects: SavedProjectMeta[]) => void;
    let failOldRead!: (error: Error) => void;
    const oldRead = new Promise<SavedProjectMeta[]>((resolve, reject) => {
      finishOldRead = resolve;
      failOldRead = reject;
    });
    if (refreshKind === 'initial') repositoryMocks.listProjects.mockReturnValueOnce(oldRead);
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    let oldRefresh: Promise<void> | undefined;
    if (refreshKind === 'manual') {
      await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
      repositoryMocks.listProjects.mockReturnValueOnce(oldRead);
      act(() => {
        oldRefresh = result.current.refreshLibraryState().catch(() => undefined);
      });
    }
    repositoryMocks.listProjects.mockResolvedValueOnce([
      buildMeta('committed-course', '2026-04-02T10:00:00.000Z'),
    ]);
    repositoryMocks.listFolders.mockRejectedValueOnce(new Error('post-import read failed'));
    await act(async () => {
      await result.current.importProjectData(buildSnapshot('committed-course'));
    });
    expect(result.current.savedProjects.map(project => project.id)).toContain('committed-course');
    const warning = result.current.storageError;
    expect(warning).toBe('I corsi sono stati importati. Ricarica la libreria per visualizzarli.');
    await act(async () => {
      if (fails) failOldRead(new Error('older read failed'));
      else finishOldRead([]);
      await oldRefresh;
    });
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    expect(result.current.storageError).toBe(warning);
    expect(result.current.projectSyncState).toMatchObject({ kind: 'load', phase: 'failed' });
    expect(result.current.savedProjects.map(project => project.id)).toContain('committed-course');
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('committed-course', '2026-04-02T10:00:00.000Z'),
    ]);
    await act(async () => {
      await result.current.refreshLibraryState();
    });
    expect(result.current.storageError).toBeNull();
    expect(result.current.projectSyncState).toEqual({ kind: 'idle' });
  });

  test.each([
    'deletion fails',
    'deletion fails before the course is listed',
    'refresh fails',
    'superseded refresh fails',
    'cleanup succeeds',
  ] as const)('restores the workspace after a failed course archive import when %s', async cleanupOutcome => {
    const previous = buildSnapshot('previous-course');
    const archived = buildSnapshot('archived-course', { state: AppState.ASSESSMENT });
    const file = new File([await createProjectArchiveBlob(archived)], 'course.nous.zip');
    const importError = new ProjectStorageError('Private import detail', 'revision-conflict', {
      status: 409,
    });
    const deletionError = new ProjectStorageError('Private deletion detail', 'persistence-failed', {
      status: 502,
    });
    const refreshError = new TypeError('Private refresh detail');
    refreshError.name = 'Private error name';
    const importStillPending = cleanupOutcome === 'deletion fails before the course is listed';
    const deletionFails = cleanupOutcome === 'deletion fails' || importStillPending;
    const rollbackRefreshStarted = createDeferred();
    const failSupersededRefresh = createDeferred();
    const stored = new Map([[previous.id, buildMeta(previous.id, previous.updatedAt)]]);
    repositoryMocks.loadProject.mockResolvedValue(previous);
    repositoryMocks.listProjects.mockImplementation(async () => [...stored.values()]);
    repositoryMocks.importProjectArchive.mockImplementation(async (_file, id: string) => {
      if (importStillPending) throw importError;
      const meta = buildMeta(id, archived.updatedAt);
      stored.set(id, meta);
      return { snapshot: { ...archived, id }, meta };
    });
    repositoryMocks.touchProject.mockRejectedValue(importError);
    repositoryMocks.deleteProject.mockImplementation(async (id: string) => {
      if (importStillPending) repositoryMocks.listFolders.mockRejectedValueOnce(refreshError);
      if (deletionFails) throw deletionError;
      stored.delete(id);
      if (cleanupOutcome === 'refresh fails') {
        repositoryMocks.listFolders.mockRejectedValueOnce(refreshError);
      } else if (cleanupOutcome === 'superseded refresh fails') {
        repositoryMocks.listFolders.mockImplementationOnce(async () => {
          rollbackRefreshStarted.resolve();
          await failSupersededRefresh.promise;
          throw refreshError;
        });
      }
    });

    const { result } = renderHook(() => {
      const { domain, library } = useSession();
      const { stateAdapter } = useWorkspaceControllerState();
      return {
        domain,
        projectLibrary: library,
        state: stateAdapter,
        persistHydratedSnapshot: (snapshot: ProjectSnapshot) => {
          domain.hydrateSnapshot(snapshot);
          library.setCurrentProjectId(snapshot.id);
          stateAdapter.setScreenState(snapshot.state);
        },
      };
    });
    await waitFor(() => expect(result.current.projectLibrary.isLibraryLoading).toBe(false));
    act(() => result.current.persistHydratedSnapshot(previous));

    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let failure: unknown;
      await act(async () => {
        const operation = importProjectBackupFile(result.current, file).catch(error => {
          failure = error;
        });
        if (cleanupOutcome === 'superseded refresh fails') {
          await rollbackRefreshStarted.promise;
          await result.current.projectLibrary.refreshLibraryState();
          failSupersededRefresh.resolve();
        }
        await operation;
      });
      const targetId = repositoryMocks.importProjectArchive.mock.calls[0]?.[1];
      expect(targetId).toEqual(expect.any(String));
      expect(repositoryMocks.touchProject).toHaveBeenCalledTimes(importStillPending ? 0 : 1);
      expect(repositoryMocks.deleteProject).toHaveBeenCalledExactlyOnceWith(targetId);
      expect(result.current.projectLibrary.getCurrentProjectId()).toBe(previous.id);
      expect(result.current.state.getScreenState()).toBe(previous.state);
      expect(stored.has(targetId)).toBe(cleanupOutcome === 'deletion fails');

      if (deletionFails) {
        expect(failure).toBeInstanceOf(Error);
        expect(failure).toMatchObject({
          message: 'Importazione non riuscita e rimozione del corso incompleta.',
          cause: {
            errors: [importError, deletionError],
            importError,
            rollbackError: deletionError,
          },
        });
        expect(errorLog).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
          projectId: targetId,
          importError: { code: 'revision-conflict', httpStatus: 409 },
          rollbackError: { code: 'persistence-failed', httpStatus: 502 },
        });
      } else {
        expect(failure).toBe(importError);
        expect(errorLog).not.toHaveBeenCalled();
        if (cleanupOutcome !== 'cleanup succeeds') {
          expect(warnLog.mock.calls).toEqual([
            [
              expect.any(String),
              {
                projectId: targetId,
                importError: { code: 'revision-conflict', httpStatus: 409 },
                refreshError: { code: 'unknown', errorType: 'TypeError' },
              },
            ],
          ]);
        } else {
          expect(warnLog).not.toHaveBeenCalled();
        }
        expect(result.current.projectLibrary.savedProjects.map(project => project.id)).toEqual([
          previous.id,
        ]);
      }
    } finally {
      errorLog.mockRestore();
      warnLog.mockRestore();
    }
  });

  test.each([
    ['confirmed', false],
    ['its response is lost', true],
  ])('ordinary deletion refreshes the project list and rejects a failed library read when %s', async (_scenario, responseLost) => {
    const projectId = 'deleted-course';
    const refreshError = new ProjectStorageError('Library unavailable', 'persistence-failed');
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta(projectId, '2026-04-02T10:00:00.000Z'),
    ]);
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.savedProjects).toHaveLength(1));
    repositoryMocks.deleteProject.mockImplementation(async () => {
      repositoryMocks.listProjects.mockResolvedValue([]);
      repositoryMocks.listFolders.mockRejectedValueOnce(refreshError);
      if (responseLost) throw new Error('Delete response lost');
    });

    await act(async () => {
      await expect(result.current.deleteStoredProject(projectId)).rejects.toBe(refreshError);
    });
    expect(result.current.savedProjects).toEqual([]);
  });

  test.each([
    false,
    true,
  ])('shows the committed planless file import warning on its destination (archive: %s)', async archive => {
    const snapshot = buildSnapshot('draft-import', { state: AppState.ASSESSMENT });
    const stored = new Map<string, ProjectSnapshot>();
    const commit = async (imported: ProjectSnapshot) => {
      stored.set(imported.id, imported);
      return { snapshot: imported, meta: buildMeta(imported.id, imported.updatedAt) };
    };
    repositoryMocks.importProject.mockImplementation(commit);
    repositoryMocks.importProjectArchive.mockImplementation((_file, id) =>
      commit({ ...snapshot, id })
    );
    const file = new File(
      [archive ? await createProjectArchiveBlob(snapshot) : JSON.stringify(snapshot)],
      archive ? 'draft.nous.zip' : 'draft.json'
    );
    const { result } = renderHook(() => {
      const domain = useWorkspaceDomain();
      const library = useProjectLibrary({
        domainState: domain.domainState,
        hydrateSnapshot: domain.hydrateSnapshot,
        setSource: domain.setSource,
      });
      return { domain, library };
    });
    await waitFor(() => expect(result.current.library.isLibraryLoading).toBe(false));
    repositoryMocks.listProjects.mockRejectedValue(
      new ProjectStorageError('private response body', 'persistence-failed', { status: 503 })
    );
    let destination: AppState = AppState.LIBRARY;
    const context = {
      domain: result.current.domain,
      projectLibrary: result.current.library,
      state: {
        getScreenState: () => destination,
        setScreenState: (state: AppState) => {
          destination = state;
        },
        resetSessionState: vi.fn(),
      } as unknown as Parameters<typeof importProjectBackupFile>[0]['state'],
      persistHydratedSnapshot: (imported: ProjectSnapshot) => {
        result.current.domain.hydrateSnapshot(imported);
        result.current.library.setCurrentProjectId(imported.id);
        destination = resolvePersistedAppState(result.current.domain.getDomainState());
      },
    };
    await act(async () => {
      await importProjectBackupFile(context, file);
    });
    expect(destination).toBe(AppState.LIBRARY);
    expect(stored.size).toBe(1);
    expect(repositoryMocks.deleteProject).not.toHaveBeenCalled();
    const library = result.current.library;
    const chatProps = {
      assessmentComplete: false,
      assessmentMessages: [],
      homeChatMode: 'library-query' as const,
      isDarkMode: false,
      isLibraryLoading: false,
      isLibraryModeLoading: false,
      isNewCourseLoading: false,
      libraryAttachedContextRefs: [],
      libraryErrorMessage: null,
      libraryGenerateArtifacts: false,
      libraryMessages: [],
      libraryTree: library.libraryTree,
      libraryWebSearch: false,
      newCourseLoadingStatus: '',
      onClearPendingFile: vi.fn(),
      onConfirmGenerate: vi.fn(),
      onHomeChatModeChange: vi.fn(),
      onLibraryGenerateArtifactsChange: vi.fn(),
      onLibraryMessageSend: vi.fn(async () => {}),
      onLibraryWebSearchChange: vi.fn(),
      onSendAssessmentMessage: vi.fn(async () => {}),
      onToggleLibraryContextRef: vi.fn(),
      onUploadSourceClick: vi.fn(),
      pendingFileName: null,
    };
    const destinationView = () => (
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isLibraryLoading={false}
        libraryFolders={library.libraryFolders}
        libraryTree={library.libraryTree}
        loadProjectCover={library.loadStoredProjectCover}
        loadProjectSource={library.loadStoredProjectSource}
        loadProjectsById={library.loadProjectsById}
        onCreateFolder={library.createFolder}
        onOpenProject={vi.fn()}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={library.savedProjects}
        saveProjectCover={library.saveStoredProjectCover}
        storageError={result.current.library.storageError}
      />
    );
    const view = render(destinationView());
    expect(screen.getByRole('alert')).toHaveTextContent(
      'I corsi sono stati importati. Ricarica la libreria per visualizzarli.'
    );
    expect(screen.getByRole('alert')).not.toHaveTextContent('private response body');
    repositoryMocks.listProjects.mockResolvedValue(
      [...stored.values()].map(project => buildMeta(project.id, project.updatedAt))
    );
    await act(async () => {
      await result.current.library.refreshLibraryState();
    });
    view.rerender(destinationView());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('ignores an older post-import reload failure after a current full refresh succeeds', async () => {
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    let failOldRead!: (error: Error) => void;
    repositoryMocks.listProjects.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        failOldRead = reject;
      })
    );
    let oldRefresh!: Promise<unknown>;
    act(() => {
      oldRefresh = result.current.refreshLibraryState({ afterImport: true }).catch(error => error);
    });
    await act(async () => {
      await result.current.refreshLibraryState();
    });
    await act(async () => {
      failOldRead(new Error('old failure'));
      expect(await oldRefresh).toBeUndefined();
    });
    expect(result.current.storageError).toBeNull();
    expect(result.current.projectSyncState).toEqual({ kind: 'idle' });
  });

  test('keeps a newer import warning state when an older library backup refresh completes', async () => {
    const backup = new File(
      [
        await createLibraryArchiveBlob([buildSnapshot('first-import')], {
          folders: [],
          placements: [
            {
              projectId: 'first-import',
              folderId: null,
              order: 0,
              updatedAt: '2026-04-02T10:00:00.000Z',
            },
          ],
        }),
      ],
      'library.nous-library.zip'
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    let finishOldRead!: (projects: SavedProjectMeta[]) => void;
    repositoryMocks.listProjects.mockReturnValueOnce(
      new Promise(resolve => {
        finishOldRead = resolve;
      })
    );
    let firstImport!: ReturnType<typeof result.current.importLibraryBackup>;
    act(() => {
      firstImport = result.current.importLibraryBackup(backup);
    });
    await waitFor(() => expect(repositoryMocks.listProjects).toHaveBeenCalledTimes(2));
    repositoryMocks.listProjects.mockRejectedValueOnce(new Error('new import reload failed'));
    await act(async () => {
      await result.current.importProjectData(buildSnapshot('second-import'));
    });
    expect(result.current.projectSyncState).toMatchObject({ kind: 'load', phase: 'failed' });
    await act(async () => {
      finishOldRead([]);
      await firstImport;
    });
    expect(result.current.storageError).toBe(
      'I corsi sono stati importati. Ricarica la libreria per visualizzarli.'
    );
    expect(result.current.projectSyncState).toMatchObject({ kind: 'load', phase: 'failed' });
  });

  test('shows a later persistence failure ahead of the retained import reload warning', async () => {
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    repositoryMocks.listFolders.mockRejectedValueOnce(new Error('organization unavailable'));
    await act(async () => {
      await result.current.importProjectData(buildSnapshot('committed-course'));
    });
    act(() => result.current.setCurrentProjectId('committed-course'));
    repositoryMocks.patchProject.mockRejectedValueOnce(
      new ProjectStorageError('Edits were not saved', 'persistence-failed')
    );
    await act(async () => {
      await result.current.patchCurrentProject({ activeSectionId: 'lesson-one' });
    });
    expect(result.current.storageError).toBe('Edits were not saved');
    await act(async () => result.current.refreshSavedProjects());
    expect(result.current.storageError).toBe(
      'I corsi sono stati importati. Ricarica la libreria per visualizzarli.'
    );
    await act(async () => result.current.refreshLibraryState());
    expect(result.current.storageError).toBeNull();
  });

  test('keeps an import reload warning across a later project-only refresh', async () => {
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    repositoryMocks.listFolders.mockRejectedValueOnce(new Error('organization unavailable'));
    await act(async () => {
      await result.current.importProjectData(buildSnapshot('committed-course'));
    });
    expect(result.current.storageError).toBe(
      'I corsi sono stati importati. Ricarica la libreria per visualizzarli.'
    );
    await act(async () => result.current.refreshSavedProjects());
    expect(result.current.storageError).toBe(
      'I corsi sono stati importati. Ricarica la libreria per visualizzarli.'
    );
    await act(async () => result.current.refreshLibraryState());
    expect(result.current.storageError).toBeNull();
    expect(result.current.projectSyncState).toEqual({ kind: 'idle' });
  });

  test('reports the refresh failure after a fully successful import without rolling back', async () => {
    const timestamp = '2026-04-02T10:00:00.000Z';
    const projects = [buildSnapshot('course-one'), buildSnapshot('course-two')];
    const file = new File(
      [
        await createLibraryArchiveBlob(projects, {
          folders: [],
          placements: projects.map((project, index) => ({
            projectId: project.id,
            folderId: null,
            order: index,
            updatedAt: timestamp,
          })),
        }),
      ],
      'library.nous-library.zip'
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    repositoryMocks.listProjects.mockRejectedValueOnce(new Error('refresh failed'));

    render(
      <AccountSettingsDialog
        account={{ id: 'account' }}
        initialSection="data"
        onAccountChange={vi.fn()}
        onClose={vi.fn()}
        onImportLibraryBackup={result.current.importLibraryBackup}
      />
    );
    fireEvent.change(screen.getByLabelText('Seleziona backup completo Nous'), {
      target: { files: [file] },
    });
    expect(await screen.findByText('2 corsi importati.')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'I corsi sono stati importati. Ricarica la libreria per visualizzarli.'
    );
    expect(result.current.projectSyncState).toMatchObject({ kind: 'load', phase: 'failed' });
    await act(async () => result.current.refreshLibraryState());
    expect(result.current.projectSyncState).toEqual({ kind: 'idle' });

    expect(repositoryMocks.importProjectArchive).toHaveBeenCalledTimes(2);
    expect(repositoryMocks.deleteProject).not.toHaveBeenCalled();
  });

  test('returns a committed legacy import when its own library reload fails', async () => {
    const snapshot = buildSnapshot('legacy-committed');
    const stored = new Map<string, ProjectSnapshot>();
    repositoryMocks.importProject.mockImplementationOnce(async () => {
      stored.set(snapshot.id, snapshot);
      return { snapshot, meta: buildMeta(snapshot.id, snapshot.updatedAt) };
    });
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    repositoryMocks.listProjects.mockRejectedValueOnce(
      new ProjectStorageError('private response body', 'persistence-failed', { status: 401 })
    );
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await act(async () => {
        await expect(result.current.importProjectData(snapshot)).resolves.toMatchObject({
          snapshot: { id: snapshot.id },
        });
      });
      expect([...stored.keys()]).toEqual([snapshot.id]);
      expect(result.current.projectSyncState).toMatchObject({ kind: 'load', phase: 'failed' });
      expect(warning).toHaveBeenCalledWith(
        '[Projects] Library reload failed after committed import.',
        { code: 'persistence-failed', httpStatus: 401 }
      );
    } finally {
      warning.mockRestore();
    }
  });

  test('retains the import refresh warning when projects load after organization fails', async () => {
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    let finishProjectRead!: () => void;
    repositoryMocks.listProjects.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishProjectRead = () => resolve([]);
        })
    );
    repositoryMocks.listFolders.mockRejectedValueOnce(new Error('organization unavailable'));
    let reload!: Promise<void>;
    await act(async () => {
      reload = result.current.refreshLibraryState({ afterImport: true }).catch(() => undefined);
    });
    await act(async () => {
      finishProjectRead();
      await reload;
    });
    expect(result.current.storageError).toBe(
      'I corsi sono stati importati. Ricarica la libreria per visualizzarli.'
    );
    expect(result.current.projectSyncState).toMatchObject({ kind: 'load', phase: 'failed' });
    await act(async () => result.current.refreshLibraryState());
    expect(result.current.storageError).toBeNull();
    expect(result.current.projectSyncState).toEqual({ kind: 'idle' });
  });

  test('rejects a mismatched response and deletes only the allocated import target', async () => {
    const existing = buildSnapshot('existing-user-course');
    const stored = new Map([[existing.id, existing]]);
    repositoryMocks.importProjectArchive.mockImplementationOnce(async (_archive, targetId) => {
      stored.set(targetId, buildSnapshot(targetId));
      return { meta: buildMeta(existing.id, existing.updatedAt), snapshot: existing };
    });
    repositoryMocks.deleteProject.mockImplementation(async id => {
      stored.delete(id);
    });
    const archive = await createLibraryArchiveBlob([buildSnapshot('course-one')], {
      folders: [],
      placements: [
        { projectId: 'course-one', folderId: null, order: 0, updatedAt: existing.updatedAt },
      ],
    });
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    await expect(
      result.current.importLibraryBackup(new File([archive], 'library.zip'))
    ).rejects.toMatchObject({
      result: {
        importedProjects: [],
        rejectedProjects: [expect.objectContaining({ id: 'course-one', stage: 'project-import' })],
      },
    });
    expect(repositoryMocks.deleteProject.mock.calls).toEqual([
      [repositoryMocks.importProjectArchive.mock.calls[0]?.[1]],
    ]);
    expect([...stored.values()]).toEqual([existing]);
  });

  test('keeps successful courses when a later server import fails and cleans only its target', async () => {
    const archive = await createLibraryArchiveBlob(
      [buildSnapshot('course-one'), buildSnapshot('course-two')],
      {
        folders: [],
        placements: [
          {
            projectId: 'course-one',
            folderId: null,
            order: 0,
            updatedAt: '2026-04-02T10:00:00.000Z',
          },
          {
            projectId: 'course-two',
            folderId: null,
            order: 1,
            updatedAt: '2026-04-02T10:00:00.000Z',
          },
        ],
      }
    );
    repositoryMocks.importProjectArchive
      .mockImplementationOnce(async (_archive: Blob, targetProjectId: string) => ({
        meta: buildMeta(targetProjectId, '2026-04-02T10:00:00.000Z'),
        snapshot: buildSnapshot(targetProjectId),
      }))
      .mockRejectedValueOnce(new Error('private backend detail'));
    const file = new File([archive], 'library.nous-library.zip');
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    await expect(result.current.importLibraryBackup(file)).rejects.toMatchObject({
      code: 'LIBRARY_ARCHIVE_PROJECT_IMPORT_FAILED',
      projectCount: 2,
      projectIndex: 2,
      result: {
        importedProjects: [expect.objectContaining({ id: 'course-one', projectIndex: 1 })],
        notAttemptedProjects: [],
        rejectedProjects: [
          expect.objectContaining({
            code: 'LIBRARY_ARCHIVE_PROJECT_IMPORT_FAILED',
            id: 'course-two',
            projectIndex: 2,
          }),
        ],
      },
      stage: 'project-import',
    });

    expect(repositoryMocks.deleteProject.mock.calls).toEqual([
      [repositoryMocks.importProjectArchive.mock.calls[1]?.[1]],
    ]);
    expect(repositoryMocks.moveProjects).toHaveBeenCalledWith(
      [repositoryMocks.importProjectArchive.mock.calls[0]?.[1]],
      null,
      0
    );
  });

  test('reports later courses as not attempted when a failed target cannot be cleaned up', async () => {
    const timestamp = '2026-04-02T10:00:00.000Z';
    const projects = [
      buildSnapshot('course-one'),
      buildSnapshot('course-two'),
      buildSnapshot('course-three'),
    ];
    const archive = await createLibraryArchiveBlob(projects, {
      folders: [],
      placements: projects.map((project, index) => ({
        projectId: project.id,
        folderId: null,
        order: index,
        updatedAt: timestamp,
      })),
    });
    repositoryMocks.importProjectArchive
      .mockImplementationOnce(async (_archive: Blob, targetProjectId: string) => ({
        meta: buildMeta(targetProjectId, timestamp),
        snapshot: buildSnapshot(targetProjectId),
      }))
      .mockRejectedValueOnce(new Error('private backend detail'));
    repositoryMocks.deleteProject.mockRejectedValueOnce(new Error('cleanup failed'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = new File([archive], 'library.nous-library.zip');
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    await expect(result.current.importLibraryBackup(file)).rejects.toMatchObject({
      code: 'LIBRARY_ARCHIVE_ROLLBACK_INCOMPLETE',
      projectCount: 3,
      projectIndex: 2,
      result: {
        importedProjects: [expect.objectContaining({ id: 'course-one', projectIndex: 1 })],
        notAttemptedProjects: [expect.objectContaining({ id: 'course-three', projectIndex: 3 })],
        rejectedProjects: [
          expect.objectContaining({
            code: 'LIBRARY_ARCHIVE_PROJECT_IMPORT_FAILED',
            id: 'course-two',
            projectIndex: 2,
          }),
        ],
      },
      stage: 'rollback',
    });

    expect(repositoryMocks.deleteProject.mock.calls).toEqual([
      [repositoryMocks.importProjectArchive.mock.calls[1]?.[1]],
    ]);
    expect(repositoryMocks.importProjectArchive).toHaveBeenCalledTimes(2);
    expect(repositoryMocks.moveProjects).toHaveBeenCalledWith(
      [repositoryMocks.importProjectArchive.mock.calls[0]?.[1]],
      null,
      0
    );
    expect(warnSpy).toHaveBeenCalledWith(
      '[Nous] Failed to roll back an imported library project.',
      expect.objectContaining({
        importedProjectId: repositoryMocks.importProjectArchive.mock.calls[1]?.[1],
        projectId: 'course-two',
        projectIndex: 2,
      })
    );
    warnSpy.mockRestore();
  });

  test('rolls back imported projects when restoring a library backup fails', async () => {
    const timestamp = '2026-04-02T10:00:00.000Z';
    const archive = await createLibraryArchiveBlob([buildSnapshot('course-one')], {
      folders: [],
      placements: [{ projectId: 'course-one', folderId: null, order: 0, updatedAt: timestamp }],
    });
    repositoryMocks.moveProjects.mockRejectedValueOnce(new Error('placement failed'));
    const file = new File([archive], 'library.nous-library.zip');
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    await expect(result.current.importLibraryBackup(file)).rejects.toThrow('placement failed');

    expect(repositoryMocks.deleteProject).toHaveBeenCalledWith(
      repositoryMocks.importProjectArchive.mock.calls[0]?.[1]
    );
  });

  test('reports only retained courses when a partial organization rollback is incomplete', async () => {
    const timestamp = '2026-04-02T10:00:00.000Z';
    const projects = [
      buildSnapshot('course-one'),
      buildSnapshot('course-two'),
      buildSnapshot('course-three'),
    ];
    const archive = await createLibraryArchiveBlob(projects, {
      folders: [],
      placements: projects.map((project, index) => ({
        projectId: project.id,
        folderId: null,
        order: index,
        updatedAt: timestamp,
      })),
    });
    const zip = await JSZip.loadAsync(await archive.arrayBuffer());
    zip.file('projects/002-course-two.nous.zip', new Uint8Array([0x6e, 0x6f, 0x75, 0x73]), {
      binary: true,
      compression: 'STORE',
    });
    repositoryMocks.moveProjects.mockRejectedValueOnce(new Error('placement failed'));
    repositoryMocks.deleteProject
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('cleanup failed'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = new File(
      [new Uint8Array(await zip.generateAsync({ type: 'uint8array' }))],
      'library.nous-library.zip'
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    await expect(result.current.importLibraryBackup(file)).rejects.toMatchObject({
      code: 'LIBRARY_ARCHIVE_ROLLBACK_INCOMPLETE',
      message:
        'L’importazione è stata interrotta, ma alcuni elementi potrebbero essere rimasti nella libreria.',
      projectCount: 3,
      result: {
        importedProjects: [expect.objectContaining({ id: 'course-one', projectIndex: 1 })],
        notAttemptedProjects: [],
        rejectedProjects: [expect.objectContaining({ id: 'course-two', projectIndex: 2 })],
      },
      stage: 'rollback',
    });

    expect(repositoryMocks.listProjects).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith(
      '[Nous] Failed to roll back an imported library project.',
      expect.objectContaining({
        importedProjectId: repositoryMocks.importProjectArchive.mock.calls[0]?.[1],
        projectId: 'course-one',
        projectIndex: 1,
      })
    );
    warnSpy.mockRestore();
  });

  test('clears a stale synchronization error after metadata refresh succeeds', async () => {
    repositoryMocks.listProjects.mockRejectedValueOnce(new Error('Sincronizzazione fallita'));
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() =>
      expect(result.current.storageError).toBe('Operazione non riuscita. Riprova.')
    );
    repositoryMocks.listProjects.mockResolvedValue([]);

    await act(async () => {
      await result.current.refreshSavedProjects();
    });

    expect(result.current.storageError).toBeNull();
  });

  test('keeps the saved project list stable when realtime catch-up returns unchanged metadata', async () => {
    const project = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 2);
    repositoryMocks.listProjects.mockResolvedValue([project]);
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    const initialProjects = result.current.savedProjects;

    act(() => {
      revisionReconnect?.();
    });
    await waitFor(() => expect(repositoryMocks.listProjects).toHaveBeenCalledTimes(2));

    expect(result.current.savedProjects).toBe(initialProjects);
  });

  test('syncs a favorite changed on another device and catches up after reconnect', async () => {
    const initialMeta = {
      ...buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
      isFavorite: false,
    };
    repositoryMocks.listProjects
      .mockResolvedValueOnce([initialMeta])
      .mockResolvedValueOnce([{ ...initialMeta, isFavorite: true, revision: 2 }])
      .mockResolvedValueOnce([{ ...initialMeta, isFavorite: false, revision: 3 }]);

    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    act(() => {
      revisionListener?.({ projectId: 'project-1', revision: 2 });
    });
    await waitFor(() =>
      expect(result.current.savedProjects[0]).toMatchObject({ isFavorite: true, revision: 2 })
    );

    act(() => {
      revisionReconnect?.();
    });
    await waitFor(() =>
      expect(result.current.savedProjects[0]).toMatchObject({ isFavorite: false, revision: 3 })
    );

    expect(repositoryMocks.loadProjectWithRevision).not.toHaveBeenCalled();
  });

  test('persistSnapshot syncs metadata and keeps the newest project first', async () => {
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('older', '2026-04-01T10:00:00.000Z'),
    ]);

    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );

    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    await act(async () => {
      await result.current.persistSnapshot(
        buildSnapshot('newer', {
          updatedAt: '2026-04-03T10:00:00.000Z',
          lastOpenedAt: '2026-04-03T10:00:00.000Z',
        })
      );
    });

    expect(result.current.savedProjects.map(project => project.id)).toEqual(['newer', 'older']);
  });

  test('persistSnapshot can propagate the original storage error for blocking workflows', async () => {
    repositoryMocks.listProjects.mockResolvedValue([]);
    repositoryMocks.saveProject.mockRejectedValue(
      new ProjectStorageError(
        'Il caricamento della sorgente ha superato il tempo disponibile.',
        'persistence-failed'
      )
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    await expect(
      act(() =>
        result.current.persistSnapshot(buildSnapshot('archive-project'), {
          throwOnError: true,
        })
      )
    ).rejects.toThrow('Il caricamento della sorgente ha superato il tempo disponibile.');
  });

  test('applies the normalized detached source without scheduling another full snapshot save', async () => {
    const embeddedSource: ProjectSource = {
      file: {
        data: 'UEsDBAo=',
        mimeType: 'application/zip',
        name: 'engine.zip',
      },
      index: { entries: [] },
      kind: 'archive',
      name: 'engine.zip',
    };
    const detachedSource: ProjectSource = {
      ...embeddedSource,
      file: { ...embeddedSource.file, data: '' },
      ref: {
        byteSize: 5,
        hash: 'archive-hash',
        id: 'source-archive',
        mimeType: 'application/zip',
        name: 'engine.zip',
        objectPath: 'users/user/projects/archive/source-archive/archive-hash/original',
      },
    };
    const { summary, ...learningPlan } = buildTestLearningPlan([
      buildTestLesson({ content: 'Synthetic lesson' }),
    ]);
    const initialState: WorkspaceDomainState = {
      ...createEmptyWorkspaceDomainState(),
      learningPlan: {
        summary,
        ...learningPlan,
      },
      source: embeddedSource,
    };
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('archive-project', '2026-04-02T10:00:00.000Z'),
    ]);
    repositoryMocks.saveProject.mockImplementation(async (snapshot: ProjectSnapshot) => ({
      meta: buildMeta(snapshot.id, snapshot.updatedAt),
      snapshot: normalizeStoredProject({ ...snapshot, source: detachedSource }),
    }));
    const { result } = renderHook(() => {
      const [domainState, setDomainState] = useState(initialState);
      const library = useProjectLibrary({
        domainState,
        hydrateSnapshot: vi.fn(),
        setSource: source => setDomainState(current => ({ ...current, source })),
      });
      return { ...library, domainState };
    });
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    vi.useFakeTimers();
    act(() => {
      result.current.setCurrentProjectId('archive-project');
      result.current.setProjectHydrated(true);
    });

    let savedSnapshot: ProjectSnapshot | undefined;
    await act(async () => {
      savedSnapshot = (
        await result.current.persistSnapshot(
          buildSnapshot('archive-project', {
            learningPlan: initialState.learningPlan,
            source: embeddedSource,
            sourceKind: 'codebase',
          })
        )
      )?.snapshot;
    });

    expect(savedSnapshot?.source).toEqual(detachedSource);
    expect(result.current.domainState.source).toBe(savedSnapshot?.source);
    expect(result.current.domainState.learningPlan).toBe(initialState.learningPlan);
    for (let cycle = 0; cycle < 3; cycle += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
    }
    expect(repositoryMocks.saveProject).toHaveBeenCalledOnce();
  });

  test.each([
    'learningPlan',
    'source',
  ] as const)('preserves and autosaves a %s edit made during a normalized snapshot save', async editedField => {
    const { summary, ...learningPlan } = buildTestLearningPlan();
    const initialState: WorkspaceDomainState = {
      ...createEmptyWorkspaceDomainState(),
      learningPlan: {
        summary,
        ...learningPlan,
      },
      source: {
        kind: 'document',
        file: { data: 'aGVsbG8=', mimeType: 'text/plain', name: 'notes.txt' },
      },
    };
    const changedState: WorkspaceDomainState = {
      ...initialState,
      ...(editedField === 'learningPlan'
        ? { learningPlan: buildTestLearningPlan([], { title: 'Edited during save' }) }
        : {
            source: {
              kind: 'document' as const,
              file: { data: 'bmV3', mimeType: 'text/plain', name: 'new-notes.txt' },
            },
          }),
    };
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T10:00:00.000Z'),
    ]);
    let finishSave!: () => void;
    repositoryMocks.saveProject.mockImplementation(async (snapshot: ProjectSnapshot) => ({
      meta: buildMeta(snapshot.id, snapshot.updatedAt),
      snapshot: normalizeStoredProject(snapshot),
    }));
    repositoryMocks.saveProject.mockImplementationOnce(
      (snapshot: ProjectSnapshot) =>
        new Promise(resolve => {
          finishSave = () =>
            resolve({
              meta: buildMeta(snapshot.id, snapshot.updatedAt),
              snapshot: normalizeStoredProject(snapshot),
            });
        })
    );
    const { result } = renderHook(() => {
      const [domainState, setDomainState] = useState(initialState);
      const library = useProjectLibrary({
        domainState,
        hydrateSnapshot: vi.fn(),
        setSource: source => setDomainState(current => ({ ...current, source })),
      });
      return { ...library, domainState, setDomainState };
    });
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    vi.useFakeTimers();
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });
    let pendingSave!: ReturnType<typeof result.current.saveCurrentProject>;
    await act(async () => {
      pendingSave = result.current.saveCurrentProject();
      await vi.waitFor(() => expect(repositoryMocks.saveProject).toHaveBeenCalledOnce());
    });
    act(() => result.current.setDomainState(changedState));
    await act(async () => {
      finishSave();
      await pendingSave;
    });

    expect(result.current.domainState[editedField]).toBe(changedState[editedField]);
    expect(repositoryMocks.saveProject).toHaveBeenCalledOnce();
    for (let cycle = 0; cycle < 3; cycle += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
    }
    expect(repositoryMocks.saveProject).toHaveBeenCalledTimes(2);
    expect(repositoryMocks.saveProject.mock.calls[1]?.[0][editedField]).toEqual(
      changedState[editedField]
    );
  });

  test('autosaves only after the debounced persisted signature changes', async () => {
    const baseState = createEmptyWorkspaceDomainState();
    const nextState: WorkspaceDomainState = {
      ...baseState,
      learningPlan: {
        ...buildTestLearningPlan([], {
          title: 'Nuovo percorso',
          summary: 'Sintesi',
        }),
      },
    };

    const { result, rerender } = renderHook(
      ({ domainState }) => useProjectLibrary({ domainState, hydrateSnapshot: vi.fn() }),
      {
        initialProps: { domainState: baseState },
      }
    );

    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    vi.useFakeTimers();

    rerender({ domainState: baseState });
    act(() => {
      vi.advanceTimersByTime(900);
    });

    expect(repositoryMocks.saveProject).not.toHaveBeenCalled();

    rerender({ domainState: nextState });
    act(() => {
      vi.advanceTimersByTime(399);
    });

    expect(repositoryMocks.saveProject).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(repositoryMocks.saveProject).toHaveBeenCalledTimes(1);
    expect(repositoryMocks.saveProject.mock.calls[0][0]).toMatchObject({
      id: 'project-1',
      learningPlan: {
        title: 'Nuovo percorso',
      },
    });
  });

  test('hydrates the authoritative snapshot returned for a persisted lesson revision', async () => {
    const initialMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 4);
    const baseState = createEmptyWorkspaceDomainState();
    const generatedState: WorkspaceDomainState = {
      ...baseState,
      activeSectionId: 'lesson-1',
      learningPlan: buildTestLearningPlan(
        [buildTestLesson({ content: '# Lezione persistita', id: 'lesson-1' })],
        { title: 'Percorso', summary: 'Sintesi' }
      ),
    };
    const generatedSnapshot = buildSnapshot('project-1', generatedState);
    const hydrateSnapshot = vi.fn();
    repositoryMocks.listProjects.mockResolvedValue([initialMeta]);
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 5,
      snapshot: generatedSnapshot,
    });
    const { result, rerender } = renderHook(
      ({ domainState }) => useProjectLibrary({ domainState, hydrateSnapshot }),
      { initialProps: { domainState: baseState } }
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });
    let shouldApplyResult = false;
    await act(async () => {
      shouldApplyResult = await result.current.applyPersistedProjectRevision({
        projectId: 'project-1',
        revision: 5,
      });
    });

    vi.useFakeTimers();
    rerender({ domainState: generatedState });
    await act(async () => {
      vi.advanceTimersByTime(900);
      await vi.runOnlyPendingTimersAsync();
    });

    expect(shouldApplyResult).toBe(true);
    expect(hydrateSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        activeSectionId: 'lesson-1',
        id: 'project-1',
        learningPlan: generatedState.learningPlan,
      })
    );
    expect(repositoryMocks.saveProject).not.toHaveBeenCalled();
    expect(result.current.savedProjects[0]).toMatchObject({ revision: 5 });
  });

  test('treats a missing persisted revision as authoritative remote deletion', async () => {
    const initialMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 4);
    repositoryMocks.listProjects.mockResolvedValue([initialMeta]);
    repositoryMocks.loadProjectWithRevision.mockResolvedValue(null);
    const hydrateSnapshot = vi.fn();
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot,
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let applied = true;
    await act(async () => {
      applied = await result.current.applyPersistedProjectRevision({
        projectId: 'project-1',
        revision: 5,
      });
    });

    expect(applied).toBe(false);
    expect(result.current.currentProjectId).toBeNull();
    expect(result.current.projectSyncState).toMatchObject({
      kind: 'remoteDeleted',
      projectId: 'project-1',
      wasActive: true,
    });
    expect(result.current.storageError).toBe('Questo corso è stato cancellato');
    expect(hydrateSnapshot).not.toHaveBeenCalled();
  });

  test('opening validation delivers source preparation progress and its completed revision', async () => {
    const snapshot = buildSnapshot('project-1');
    const progress = { step: 'extraction' as const, completed: 1, total: 1 };
    repositoryMocks.loadProjectWithRevision.mockImplementation(async (_id, options) => {
      options?.onSourceProgress?.(progress);
      return { revision: 6, snapshot };
    });
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    const onProgress = vi.fn();
    let opened: unknown;
    await act(async () => {
      opened = await result.current.validateStoredProjectForOpen('project-1', onProgress);
    });
    expect(opened).toEqual({ revision: 6, snapshot });
    expect(onProgress).toHaveBeenCalledWith(progress);
    expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledOnce();
  });

  test.each([
    'write',
    'delete',
    'reimport',
    'remote-write',
    'remote-delete',
  ] as const)('opening validation discards a read invalidated by an intervening %s', async mutation => {
    const stale = buildSnapshot('project-1', { title: 'Earlier incarnation' });
    const fresh = buildSnapshot('project-1', { title: 'Committed course' });
    const revision = mutation === 'reimport' ? 1 : 2;
    let finishRead!: (project: { revision: number; snapshot: ProjectSnapshot }) => void;
    repositoryMocks.listProjects.mockResolvedValue([buildMeta('project-1', stale.updatedAt, 1)]);
    repositoryMocks.loadProjectWithRevision
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finishRead = resolve;
          })
      )
      .mockResolvedValue({ revision, snapshot: fresh });
    repositoryMocks.patchProject.mockResolvedValue(
      buildMeta('project-1', fresh.updatedAt, revision)
    );
    repositoryMocks.importProject.mockResolvedValue({
      meta: buildMeta('project-1', fresh.updatedAt, revision),
      snapshot: fresh,
    });
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    let opening!: ReturnType<typeof result.current.validateStoredProjectForOpen>;
    await act(async () => {
      opening = result.current.validateStoredProjectForOpen('project-1');
      await Promise.resolve();
    });
    expect(finishRead).toBeTypeOf('function');
    act(() => result.current.setCurrentProjectId('project-1'));
    await act(async () => {
      if (mutation === 'write')
        await result.current.patchCurrentProject({ activeSectionId: 'next-lesson' }, 'project-1');
      else if (mutation === 'delete') await result.current.deleteStoredProject('project-1');
      else if (mutation === 'reimport') await result.current.importProjectData(fresh);
      else {
        repositoryMocks.listProjects.mockResolvedValue(
          mutation === 'remote-delete' ? [] : [buildMeta('project-1', fresh.updatedAt, revision)]
        );
        revisionListener?.({
          projectId: 'project-1',
          revision,
          deleted: mutation === 'remote-delete',
        });
      }
    });
    if (mutation.startsWith('remote-'))
      await waitFor(() =>
        expect(result.current.savedProjects[0]?.revision).toBe(
          mutation === 'remote-delete' ? undefined : revision
        )
      );
    await act(async () => {
      finishRead({ revision: 1, snapshot: stale });
    });
    const opened = await opening;
    if (mutation === 'delete' || mutation === 'remote-delete') expect(opened).toBeNull();
    else expect(opened).toEqual({ revision, snapshot: fresh });
  });

  test('opening validation keeps a read when another course changes but its own metadata is equal', async () => {
    const meta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1);
    const snapshot = buildSnapshot('project-1');
    let finishRead!: (project: { revision: number; snapshot: ProjectSnapshot }) => void;
    repositoryMocks.listProjects.mockResolvedValue([meta]);
    repositoryMocks.loadProjectWithRevision
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finishRead = resolve;
          })
      )
      .mockResolvedValue({ revision: 1, snapshot });
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    let opening!: ReturnType<typeof result.current.validateStoredProjectForOpen>;
    await act(async () => {
      opening = result.current.validateStoredProjectForOpen('project-1');
      await Promise.resolve();
    });
    repositoryMocks.listProjects.mockResolvedValue([
      { ...meta },
      buildMeta('project-2', '2026-04-02T11:00:00.000Z', 2),
    ]);
    await act(async () => {
      await result.current.refreshLibraryState();
      finishRead({ revision: 1, snapshot });
      await opening;
    });
    expect(await opening).toEqual({ revision: 1, snapshot });
    expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledOnce();
  });

  test('records a tombstone when opening validation finds the course deleted', async () => {
    const initialMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 4);
    repositoryMocks.listProjects.mockResolvedValue([initialMeta]);
    repositoryMocks.loadProjectWithRevision.mockResolvedValue(null);
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    let validatedProject: unknown;
    await act(async () => {
      validatedProject = await result.current.validateStoredProjectForOpen('project-1');
    });

    expect(validatedProject).toBeNull();
    expect(result.current.savedProjects).toEqual([]);
    expect(result.current.projectSyncState).toMatchObject({
      kind: 'remoteDeleted',
      projectId: 'project-1',
      wasActive: false,
    });
    expect(result.current.storageError).toBe('Questo corso è stato cancellato');
  });

  test('completes hydration from the authoritative snapshot without treating it as a local edit', async () => {
    const initialMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 4);
    const baseState = createEmptyWorkspaceDomainState();
    const repairedState: WorkspaceDomainState = {
      ...baseState,
      activeSectionId: 'lesson-1',
      learningPlan: buildTestLearningPlan(
        [buildTestLesson({ content: '# Lezione riparata', id: 'lesson-1' })],
        { summary: 'Sintesi', title: 'Percorso' }
      ),
    };
    const repairedSnapshot = buildSnapshot('project-1', repairedState);
    repositoryMocks.listProjects.mockResolvedValue([initialMeta]);
    repositoryMocks.patchProject.mockResolvedValue({ ...initialMeta, revision: 6 });
    const { rerender, result } = renderHook(
      ({ domainState }) => useProjectLibrary({ domainState, hydrateSnapshot: vi.fn() }),
      { initialProps: { domainState: baseState } }
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    vi.useFakeTimers();
    try {
      act(() => {
        result.current.setCurrentProjectId('project-1');
        result.current.setProjectHydrated(false);
        result.current.completeProjectHydration({ revision: 5, snapshot: repairedSnapshot });
      });
      rerender({ domainState: repairedState });
      await act(async () => {
        vi.advanceTimersByTime(900);
        await vi.runOnlyPendingTimersAsync();
      });

      expect(repositoryMocks.saveProject).not.toHaveBeenCalled();
      await act(async () => {
        await result.current.patchCurrentProject({ activeSectionId: 'lesson-1' });
      });
      expect(repositoryMocks.patchProject).toHaveBeenCalledWith(
        'project-1',
        expect.objectContaining({ activeSectionId: 'lesson-1' }),
        {
          expectedRevision: 5,
          rebaseMode: PROJECT_PATCH_REBASE_MODE.navigation,
        }
      );
      expect(result.current.savedProjects[0]).toMatchObject({ revision: 6 });
    } finally {
      vi.useRealTimers();
    }
  });

  test('patches the newly selected project before React rerenders the library hook', async () => {
    const firstMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 4);
    const secondMeta = buildMeta('project-2', '2026-04-02T11:00:00.000Z', 7);
    repositoryMocks.listProjects.mockResolvedValue([firstMeta, secondMeta]);
    repositoryMocks.patchProject.mockResolvedValue({ ...secondMeta, revision: 8 });
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    let patchPromise!: Promise<unknown>;
    act(() => {
      result.current.setCurrentProjectId('project-2');
      patchPromise = result.current.patchCurrentProject({ activeSectionId: 'lesson-2' });
    });
    await act(async () => {
      await patchPromise;
    });

    expect(repositoryMocks.patchProject).toHaveBeenCalledWith(
      'project-2',
      expect.objectContaining({ activeSectionId: 'lesson-2' }),
      {
        expectedRevision: 7,
        rebaseMode: PROJECT_PATCH_REBASE_MODE.navigation,
      }
    );
  });

  test('keeps an async patch on the project where its workflow started', async () => {
    const firstMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 4);
    const secondMeta = buildMeta('project-2', '2026-04-02T11:00:00.000Z', 7);
    repositoryMocks.listProjects.mockResolvedValue([firstMeta, secondMeta]);
    repositoryMocks.patchProject.mockResolvedValue({ ...firstMeta, revision: 5 });
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    act(() => {
      result.current.setCurrentProjectId('project-1');
    });
    const originatingProjectId = result.current.getCurrentProjectId();
    act(() => {
      result.current.setCurrentProjectId('project-2');
    });
    await act(async () => {
      await result.current.patchCurrentProject(
        { activeSectionId: 'lesson-1' },
        originatingProjectId
      );
    });

    expect(repositoryMocks.patchProject).toHaveBeenCalledWith(
      'project-1',
      expect.objectContaining({ activeSectionId: 'lesson-1' }),
      {
        expectedRevision: 4,
        rebaseMode: PROJECT_PATCH_REBASE_MODE.navigation,
      }
    );
  });

  test('does not apply a completed patch baseline to a newly selected project', async () => {
    vi.useFakeTimers();
    const firstMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 4);
    const secondMeta = buildMeta('project-2', '2026-04-02T11:00:00.000Z', 7);
    let resolvePatch!: (meta: SavedProjectMeta) => void;
    repositoryMocks.listProjects.mockResolvedValue([firstMeta, secondMeta]);
    repositoryMocks.patchProject.mockReturnValue(
      new Promise<SavedProjectMeta>(resolve => {
        resolvePatch = resolve;
      })
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let patchPromise!: Promise<SavedProjectMeta | null>;
    act(() => {
      patchPromise = result.current.patchCurrentProject({ activeSectionId: 'lesson-1' });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(repositoryMocks.patchProject).toHaveBeenCalledOnce();

    act(() => {
      result.current.setCurrentProjectId('project-2');
      result.current.setProjectHydrated(true);
    });
    await act(async () => {
      resolvePatch({ ...firstMeta, revision: 5 });
      await patchPromise;
      vi.advanceTimersByTime(400);
      await vi.runOnlyPendingTimersAsync();
    });

    expect(repositoryMocks.saveProject).not.toHaveBeenCalled();
    expect(result.current.storageError).toBeNull();
  });

  test.each([
    false,
    true,
  ])('a snapshot save for the previous project does not touch the newly selected one (fails: %s)', async failWrite => {
    const { result, syncStateAfterWrite } = await switchProjectDuringWrite({
      failWrite,
      startWrite: library => library.persistSnapshot(buildSnapshot('project-1')),
      writeMock: repositoryMocks.saveProject,
    });

    expect(repositoryMocks.saveProject).toHaveBeenCalledOnce();
    expect(result.current.storageError).toBeNull();
    expect(syncStateAfterWrite).not.toBe('error');
  });

  test('a failing save for a project not yet selected still reports its error', async () => {
    repositoryMocks.saveProject.mockRejectedValueOnce(new Error('import save failed'));
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    await act(async () => {
      await result.current.persistSnapshot(buildSnapshot('imported-project'));
    });

    expect(result.current.storageError).toBe('Operazione non riuscita. Riprova.');
  });

  test.each([
    false,
    true,
  ])('a lesson-content write for the previous project does not touch the newly selected one (fails: %s)', async failWrite => {
    const { result } = await switchProjectDuringWrite({
      failWrite,
      startWrite: library => library.patchSectionLessonContent('lesson-1', { content: 'nuovo' }),
      writeMock: repositoryMocks.patchProject,
    });

    expect(repositoryMocks.saveProject).not.toHaveBeenCalled();
    expect(result.current.storageError).toBeNull();
  });

  test.each([
    'snapshot',
    'lesson-content',
  ] as const)('a late %s write keeps the newly selected project baseline', async writeKind => {
    vi.useFakeTimers();
    const firstMeta = {
      ...buildMeta('project-1', '2026-04-02T10:00:00.000Z', 4),
      hasSourceFile: false,
    };
    const secondMeta = {
      ...buildMeta('project-2', '2026-04-02T11:00:00.000Z', 7),
      hasSourceFile: false,
    };
    const firstPlan = buildTestLearningPlan([buildTestLesson({ id: 'lesson-a', content: '# A' })], {
      title: 'A',
      summary: 'A',
    });
    const secondPlan = buildTestLearningPlan(
      [buildTestLesson({ id: 'lesson-b', content: '# B' })],
      { title: 'B', summary: 'B' }
    );
    const firstSnapshot = buildSnapshot('project-1', {
      sourceKind: 'learn-mode',
      learningPlan: firstPlan,
      activeSectionId: 'lesson-a',
    });
    const secondSnapshot = buildSnapshot('project-2', {
      sourceKind: 'learn-mode',
      learningPlan: secondPlan,
      activeSectionId: 'lesson-b',
    });
    const domainFor = (learningPlan: typeof firstPlan, activeSectionId: string) => ({
      ...createEmptyWorkspaceDomainState(),
      appState: AppState.READING,
      learningPlan,
      activeSectionId,
      source: null,
    });
    let resolveWrite!: () => void;
    repositoryMocks.listProjects.mockResolvedValue([firstMeta, secondMeta]);
    const savedMeta = { ...firstMeta, revision: 5 };
    if (writeKind === 'snapshot') {
      repositoryMocks.saveProject.mockReturnValueOnce(
        new Promise(resolve => {
          resolveWrite = () => resolve({ meta: savedMeta, snapshot: firstSnapshot });
        })
      );
    } else {
      repositoryMocks.patchProject.mockReturnValueOnce(
        new Promise(resolve => {
          resolveWrite = () => resolve(savedMeta);
        })
      );
    }
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 8,
      snapshot: secondSnapshot,
    });
    const setSource = vi.fn();
    const { result, rerender } = renderHook(
      ({ domainState }) => useProjectLibrary({ domainState, hydrateSnapshot: vi.fn(), setSource }),
      { initialProps: { domainState: domainFor(firstPlan, 'lesson-a') } }
    );
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.completeProjectHydration({ revision: 4, snapshot: firstSnapshot });
    });
    let pendingSave!: Promise<unknown>;
    act(() => {
      pendingSave =
        writeKind === 'snapshot'
          ? result.current.persistSnapshot(firstSnapshot)
          : result.current.patchSectionLessonContent('lesson-a', { content: '# A2' });
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      result.current.setCurrentProjectId('project-2');
      result.current.completeProjectHydration({ revision: 7, snapshot: secondSnapshot });
      rerender({ domainState: domainFor(secondPlan, 'lesson-b') });
    });
    await act(async () => {
      resolveWrite();
      await pendingSave;
    });

    expect(setSource).not.toHaveBeenCalled();
    await act(async () => {
      await expect(
        result.current.applyPersistedProjectRevision({ projectId: 'project-2', revision: 8 })
      ).resolves.toBe(true);
    });
  });

  test.each([
    false,
    true,
  ])('hydrates a newer authoritative snapshot with acceptance %s', async acceptNewerRevision => {
    const initialMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 4);
    const newerSnapshot = buildSnapshot('project-1', {
      activeSectionId: 'lesson-1',
      learningPlan: buildTestLearningPlan(
        [buildTestLesson({ content: '# Revisione più nuova', id: 'lesson-1' })],
        { title: 'Percorso', summary: 'Sintesi' }
      ),
    });
    const hydrateSnapshot = vi.fn();
    repositoryMocks.listProjects.mockResolvedValue([initialMeta]);
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 6,
      snapshot: newerSnapshot,
    });
    repositoryMocks.patchProject.mockResolvedValue({ ...initialMeta, revision: 7 });
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot,
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });
    let shouldApplyResult = true;
    await act(async () => {
      shouldApplyResult = await result.current.applyPersistedProjectRevision({
        projectId: 'project-1',
        revision: 5,
        acceptNewerRevision,
      });
    });

    expect(shouldApplyResult).toBe(acceptNewerRevision);
    expect(hydrateSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        activeSectionId: 'lesson-1',
        id: 'project-1',
        learningPlan: newerSnapshot.learningPlan,
      })
    );
    await act(async () => {
      await result.current.patchCurrentProject({ activeSectionId: 'lesson-1' });
    });
    expect(repositoryMocks.patchProject).toHaveBeenCalledWith(
      'project-1',
      expect.objectContaining({ activeSectionId: 'lesson-1' }),
      {
        expectedRevision: 6,
        rebaseMode: PROJECT_PATCH_REBASE_MODE.navigation,
      }
    );
  });

  test.each([
    false,
    true,
  ])('does not hydrate a delayed snapshot older than a completed local write with acceptance %s', async acceptNewerRevision => {
    const initialMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 4);
    let resolveRevisionLoad!: (value: { revision: number; snapshot: ProjectSnapshot }) => void;
    repositoryMocks.listProjects.mockResolvedValue([initialMeta]);
    repositoryMocks.loadProjectWithRevision.mockReturnValue(
      new Promise(resolve => {
        resolveRevisionLoad = resolve;
      })
    );
    repositoryMocks.patchProject
      .mockResolvedValueOnce({ ...initialMeta, revision: 5 })
      .mockResolvedValueOnce({ ...initialMeta, revision: 6 });
    const hydrateSnapshot = vi.fn();
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot,
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let applyResult!: Promise<boolean>;
    act(() => {
      applyResult = result.current.applyPersistedProjectRevision({
        projectId: 'project-1',
        revision: 4,
        acceptNewerRevision,
      });
    });
    await act(async () => {
      await result.current.patchCurrentProject({ state: AppState.READING });
    });
    resolveRevisionLoad({ revision: 4, snapshot: buildSnapshot('project-1') });

    await expect(applyResult).resolves.toBe(false);
    expect(hydrateSnapshot).not.toHaveBeenCalled();
    await act(async () => {
      await result.current.patchCurrentProject({ activeSectionId: 'lesson-1' });
    });
    expect(repositoryMocks.patchProject).toHaveBeenLastCalledWith(
      'project-1',
      expect.objectContaining({ activeSectionId: 'lesson-1' }),
      {
        expectedRevision: 5,
        rebaseMode: PROJECT_PATCH_REBASE_MODE.navigation,
      }
    );
  });

  test('downloadProject uses a zip-based backup filename', async () => {
    const objectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:nous-backup');
    const appendChildSpy = vi.spyOn(document.body, 'appendChild');
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    repositoryMocks.exportProject.mockResolvedValue(buildSnapshot('project-export'));

    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );

    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    await act(async () => {
      await result.current.downloadProject('project-export');
    });

    const anchor = appendChildSpy.mock.calls.find(
      ([node]) => node instanceof HTMLAnchorElement
    )?.[0] as HTMLAnchorElement | undefined;

    expect(anchor?.download.endsWith('.nous.zip')).toBe(true);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(objectUrlSpy).toHaveBeenCalledTimes(1);
    expect(repositoryMocks.exportProject).toHaveBeenCalledWith('project-export');
  });

  test('downloadLibraryBackup downloads the backend-owned archive without hydrating projects', async () => {
    const objectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:nous-library');
    repositoryMocks.exportLibraryBackup.mockResolvedValue({
      projectCount: 1,
    });

    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    await expect(result.current.downloadLibraryBackup()).resolves.toBe(1);

    expect(repositoryMocks.exportLibraryBackup).toHaveBeenCalledTimes(1);
    expect(repositoryMocks.exportProject).not.toHaveBeenCalled();
    expect(repositoryMocks.loadProjectCover).not.toHaveBeenCalled();
    expect(objectUrlSpy).not.toHaveBeenCalled();
  });

  test('createFolder refreshes library organization and rebuilds the tree', async () => {
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('course-1', '2026-04-02T10:00:00.000Z'),
    ]);
    repositoryMocks.listFolders.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        id: 'folder-1',
        name: 'Frontend',
        parentFolderId: null,
        createdAt: '2026-04-02T10:00:00.000Z',
        updatedAt: '2026-04-02T10:00:00.000Z',
        order: 1,
      },
    ]);
    repositoryMocks.listPlacements.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        projectId: 'course-1',
        folderId: 'folder-1',
        order: 1,
        updatedAt: '2026-04-02T10:00:00.000Z',
      },
    ]);

    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );

    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    await act(async () => {
      await result.current.createFolder({ name: 'Frontend' });
    });

    expect(repositoryMocks.createFolder).toHaveBeenCalledWith({ name: 'Frontend' });
    expect(result.current.libraryFolders[0]?.name).toBe('Frontend');
    expect(result.current.libraryTree.rootNodes[0]?.kind).toBe('folder');
  });

  test.each([false, true])('a quiz save preserves pending instructions: %s', async dirtyNotes => {
    const quizState = { answers: [0], isSubmitted: false };
    const initial = buildSnapshot('project-1', {
      learningPlan: buildTestLearningPlan([buildTestLesson({ id: 'lesson-1' })]),
    });
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
    ]);
    repositoryMocks.patchProject.mockResolvedValue(
      buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2)
    );
    const { result } = renderHook(() => {
      const domain = useWorkspaceDomain();
      const library = useProjectLibrary({
        domainState: domain.domainState,
        hydrateSnapshot: domain.hydrateSnapshot,
        setSource: domain.setSource,
      });
      return { domain, library };
    });
    await waitFor(() => expect(result.current.library.isLibraryLoading).toBe(false));
    act(() => {
      result.current.domain.hydrateSnapshot(initial);
      result.current.library.setCurrentProjectId('project-1');
    });
    act(() => result.current.library.setProjectHydrated(true));
    if (dirtyNotes) act(() => result.current.domain.setGenerationNotes('Keep these instructions'));
    let saved!: Promise<boolean>;
    act(() => {
      const before = result.current.domain.getDomainState();
      result.current.domain.updateSection('lesson-1', section => ({ ...section, quizState }));
      saved = result.current.library.patchSectionLearnerState(
        'lesson-1',
        { quizState },
        { before, after: result.current.domain.getDomainState() }
      );
    });
    await act(async () => {
      expect(await saved).toBe(true);
    });
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 3,
      snapshot: buildSnapshot('project-1', result.current.domain.getDomainState()),
    });
    await act(async () => {
      const applying = result.current.library.applyPersistedProjectRevision({
        projectId: 'project-1',
        revision: 3,
      });
      if (dirtyNotes) await expect(applying).rejects.toMatchObject({ code: 'revision-conflict' });
      else expect(await applying).toBe(true);
    });
  });

  test.each([
    { queuedSave: false, navigation: false, switchProject: false },
    { queuedSave: true, navigation: false, switchProject: false },
    { queuedSave: false, navigation: true, switchProject: false },
    { queuedSave: true, navigation: true, switchProject: false },
    { queuedSave: true, navigation: false, switchProject: true },
    { queuedSave: true, navigation: true, switchProject: true },
  ])('two sessions preserve remote content and dirty edits (queued: $queuedSave, navigation: $navigation, switch: $switchProject)', async ({
    queuedSave,
    navigation,
    switchProject,
  }) => {
    const store = new InMemoryProjectStore();
    const userId = 'learner';
    const initial = buildSnapshot('project-1', {
      learningPlan: buildTestLearningPlan([
        buildTestLesson({
          id: 'lesson-1',
          quiz: [{ question: 'First?', options: ['A', 'B'], correctIndex: 0 }],
        }),
        buildTestLesson({ id: 'lesson-2' }),
      ]),
    });
    await store.saveProject(userId, initial as unknown as StoredProjectSnapshot);
    repositoryMocks.listProjects.mockImplementation(() => store.listProjects(userId));
    repositoryMocks.loadProjectWithRevision.mockImplementation(id =>
      store.loadProjectWithRevision(userId, id)
    );
    repositoryMocks.patchProject.mockImplementation((id, patch, options) =>
      store.patchProject(userId, id, patch, options)
    );
    repositoryMocks.saveProject.mockImplementation(async (snapshot, options) => {
      try {
        return await store.saveProject(userId, snapshot, options);
      } catch (error) {
        if (error instanceof ProjectRevisionConflictError)
          throw new ProjectStorageError('Concurrent edit', 'revision-conflict');
        throw error;
      }
    });
    const first = renderHook(useSession);
    const second = renderHook(useSession);
    for (const session of [first, second]) {
      await waitFor(() => expect(session.result.current.library.isLibraryLoading).toBe(false));
      act(() => {
        session.result.current.domain.hydrateSnapshot(initial);
        session.result.current.library.setCurrentProjectId(initial.id);
      });
      act(() =>
        session.result.current.library.completeProjectHydration({ snapshot: initial, revision: 1 })
      );
    }
    act(() => {
      first.result.current.domain.setGenerationNotes('Keep local instructions');
      second.result.current.domain.updateSection('lesson-2', section => ({
        ...section,
        content: 'Generated in session two',
      }));
    });
    await act(async () => {
      await second.result.current.library.saveCurrentProject();
    });
    const quizState = { answers: [0], isSubmitted: false };
    let narrowSave!: Promise<unknown>;
    let fullSave: Promise<unknown> | undefined;
    act(() => {
      const before = first.result.current.domain.getDomainState();
      if (navigation) {
        first.result.current.domain.setActiveSectionId('lesson-2');
        narrowSave = first.result.current.library.patchCurrentProject({
          activeSectionId: 'lesson-2',
        });
      } else {
        first.result.current.domain.updateSection('lesson-1', section => ({
          ...section,
          quizState,
        }));
        narrowSave = first.result.current.library.patchSectionLearnerState(
          'lesson-1',
          { quizState },
          { before, after: first.result.current.domain.getDomainState() }
        );
      }
      if (queuedSave) fullSave = first.result.current.library.saveCurrentProject();
      if (switchProject) {
        first.result.current.library.setProjectHydrated(false);
        first.result.current.library.setCurrentProjectId('project-2');
        first.result.current.domain.hydrateSnapshot(buildSnapshot('project-2'));
      }
    });
    await act(async () => {
      await narrowSave;
      await fullSave;
    });
    if (!switchProject)
      expect(first.result.current.domain.generationNotes).toBe('Keep local instructions');
    const persisted = await store.loadProject(userId, initial.id);
    expect(persisted?.learningPlan?.modules?.[0]?.children?.[1]).toMatchObject({
      content: 'Generated in session two',
    });
    if (!navigation)
      expect(persisted?.learningPlan?.modules?.[0]?.children?.[0]).toMatchObject({ quizState });
    await waitFor(() =>
      expect(first.result.current.library.projectSyncState.kind).toBe('conflict')
    );
    first.unmount();
    second.unmount();
  });

  test.each([
    'quiz',
    'navigation',
    'navigation-first',
  ] as const)('reloads remote content after a queued quiz answer followed by %s', async nextWrite => {
    const initial = buildSnapshot('project-1', {
      learningPlan: buildTestLearningPlan([
        buildTestLesson({ id: 'lesson-1' }),
        buildTestLesson({ id: 'lesson-2' }),
      ]),
    });
    const first = { answers: [0, -1], isSubmitted: false };
    const second = { answers: [0, 1], isSubmitted: true };
    const savedQuiz = nextWrite === 'quiz' ? second : first;
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
    ]);
    repositoryMocks.patchProject
      .mockResolvedValueOnce(buildMeta('project-1', '2026-04-02T11:00:00.000Z', 3))
      .mockResolvedValueOnce(buildMeta('project-1', '2026-04-02T11:01:00.000Z', 4));
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 4,
      snapshot: buildSnapshot('project-1', {
        activeSectionId: { quiz: null, navigation: 'lesson-2', 'navigation-first': 'lesson-1' }[
          nextWrite
        ],
        learningPlan: buildTestLearningPlan([
          buildTestLesson({ id: 'lesson-1', quizState: savedQuiz }),
          buildTestLesson({ id: 'lesson-2', content: 'Generated elsewhere' }),
        ]),
      }),
    });
    const { result } = renderHook(() => {
      const domain = useWorkspaceDomain();
      const library = useProjectLibrary({
        domainState: domain.domainState,
        hydrateSnapshot: domain.hydrateSnapshot,
        setSource: domain.setSource,
      });
      return { domain, library };
    });
    await waitFor(() => expect(result.current.library.isLibraryLoading).toBe(false));
    act(() => {
      result.current.domain.hydrateSnapshot(initial);
      result.current.library.setCurrentProjectId('project-1');
    });
    act(() => result.current.library.setProjectHydrated(true));
    const saves: Promise<unknown>[] = [];
    act(() => {
      if (nextWrite === 'navigation-first') {
        result.current.domain.setActiveSectionId('lesson-1');
        saves.push(result.current.library.patchCurrentProject({ activeSectionId: 'lesson-1' }));
      }
      for (const quizState of nextWrite === 'navigation-first' ? [first] : [first, second]) {
        if (quizState === second && nextWrite === 'navigation') {
          result.current.domain.setActiveSectionId('lesson-2');
          saves.push(result.current.library.patchCurrentProject({ activeSectionId: 'lesson-2' }));
          continue;
        }
        const before = result.current.domain.getDomainState();
        result.current.domain.updateSection('lesson-1', section => ({ ...section, quizState }));
        saves.push(
          result.current.library.patchSectionLearnerState(
            'lesson-1',
            { quizState },
            { before, after: result.current.domain.getDomainState() }
          )
        );
      }
    });
    await act(async () => {
      const results = await Promise.all(saves);
      expect(results.every(Boolean)).toBe(true);
    });
    expect(
      repositoryMocks.patchProject.mock.calls[nextWrite === 'navigation-first' ? 1 : 0]?.[2]
    ).toMatchObject({
      rebaseMode: 'quiz',
      expectedLessonGenerationRunId: null,
    });
    expect(result.current.domain.learningPlan?.modules[0]?.children).toMatchObject([
      { id: 'lesson-1', quizState: savedQuiz },
      { id: 'lesson-2', content: 'Generated elsewhere' },
    ]);
    expect(result.current.library.storageError).toBeNull();
  });

  test.each([
    'loadStoredProject',
    'loadStoredProjectWithRevision',
    'validateStoredProjectForOpen',
  ] as const)('reopening with %s waits for the pending quiz answer', async method => {
    let release!: () => void;
    let snapshot = buildSnapshot('project-1');
    const quizState = { answers: [1], isSubmitted: true };
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
    ]);
    repositoryMocks.loadProject.mockImplementation(async () => snapshot);
    repositoryMocks.loadProjectWithRevision.mockImplementation(async () => ({
      revision: 2,
      snapshot,
    }));
    repositoryMocks.patchProject.mockImplementation(async () => {
      await new Promise<void>(resolve => {
        release = resolve;
      });
      snapshot = buildSnapshot('project-1', {
        learningPlan: buildTestLearningPlan([buildTestLesson({ id: 'lesson-1', quizState })]),
      });
      return buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2);
    });
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => result.current.setCurrentProjectId('project-1'));
    let saved!: Promise<boolean>;
    act(() => {
      saved = result.current.patchSectionLearnerState('lesson-1', { quizState });
    });
    await waitFor(() => expect(release).toBeTypeOf('function'));
    act(() => result.current.setCurrentProjectId(null));
    let opening!:
      | ReturnType<typeof result.current.loadStoredProject>
      | ReturnType<typeof result.current.loadStoredProjectWithRevision>;
    await act(async () => {
      opening = result.current[method]('project-1');
      await Promise.resolve();
    });
    expect(repositoryMocks.loadProject).not.toHaveBeenCalled();
    expect(repositoryMocks.loadProjectWithRevision).not.toHaveBeenCalled();
    await act(async () => {
      release();
      await saved;
    });
    const loaded = await opening;
    const reopened = loaded && 'snapshot' in loaded ? loaded.snapshot : loaded;
    expect(reopened?.learningPlan?.modules?.[0]?.children?.[0]).toMatchObject({ quizState });
  });

  test('quiz changes use a granular revision-checked write bound to their originating course', async () => {
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('course-a', '2026-04-02T10:00:00.000Z'),
      buildMeta('course-b', '2026-04-02T10:00:00.000Z'),
    ]);
    repositoryMocks.patchProject.mockImplementation(async (id: string) =>
      buildMeta(id, '2026-04-02T11:00:00.000Z', 2)
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => result.current.setCurrentProjectId('course-a'));
    const saveQuiz = result.current.patchSectionLearnerState;
    act(() => result.current.setCurrentProjectId('course-b'));
    const quizState = { answers: [2], isSubmitted: true };
    await act(async () => {
      await saveQuiz('lesson-1', { quizState });
    });
    expect(repositoryMocks.patchProject).toHaveBeenCalledWith(
      'course-a',
      expect.objectContaining({ section: { sectionId: 'lesson-1', quizState } }),
      expect.objectContaining({ expectedRevision: expect.any(Number) })
    );
  });

  test.each([
    'brief',
    'feedback',
    'placement',
    'placement failure',
  ] as const)('keeps a saved lesson note when exercise %s finishes', async operation => {
    const userId = 'exercise-learner';
    const store = new InMemoryProjectStore();
    const content = 'A ready lesson.';
    const lesson = buildTestLesson({ id: 'lesson-1', content });
    const plan = buildTestLearningPlan([lesson]);
    const module = plan.modules[0];
    if (!module) throw new Error('Expected a course module');
    const placed = applyApplicationExercisePlacements(
      plan,
      [
        {
          moduleId: module.id,
          title: 'Practical exercise',
          description: 'Use the method.',
          assessedObjective: 'Explain your decision.',
        },
      ],
      'Practice the method.'
    );
    const exercise: ApplicationExerciseNode = {
      kind: 'exercise',
      id: 'exercise-1',
      title: 'Practical exercise',
      description: 'Use the method.',
      assessedObjective: 'Explain your decision.',
      attachments: [],
      currentFeedback: null,
      feedbackStale: false,
      isCompleted: false,
      updatedAt: '2026-04-02T10:00:00.000Z',
      ...(operation === 'feedback' ? { brief: 'Explain your decision.' } : {}),
    };
    if (operation === 'brief' || operation === 'feedback') module.children.push(exercise);
    const initial = buildSnapshot('project-1', {
      activeSectionId: lesson.id,
      learningPlan: plan,
    });
    await store.saveProject(userId, initial as unknown as StoredProjectSnapshot);
    repositoryMocks.listProjects.mockImplementation(() => store.listProjects(userId));
    repositoryMocks.loadProjectWithRevision.mockImplementation(id =>
      store.loadProjectWithRevision(userId, id)
    );
    repositoryMocks.patchProject.mockImplementation((id, patch, options) =>
      store.patchProject(userId, id, patch, options)
    );
    repositoryMocks.touchProject.mockImplementation(id => store.touchProject(userId, id));

    const started = createDeferred();
    const finish = createDeferred();
    const waitForNote = async () => {
      started.resolve();
      await finish.promise;
    };
    const brief = 'Explain your decision.';
    const feedback = {
      evaluatedAt: '2026-04-02T10:05:00.000Z',
      score: 84,
      qualitativeLabel: 'Objective met',
      summary: 'The decision follows from the evidence.',
      strengths: [],
      improvements: [],
      caveats: [],
    };
    const placementError = new Error('Placement failed');
    const provider = {
      ...openRouter,
      getExercisePrerequisiteGaps: () => [],
      generateApplicationExerciseBrief: async () => {
        await waitForNote();
        return { brief, groundingSources: [] };
      },
      generateApplicationExerciseFeedback: async () => {
        await waitForNote();
        return feedback;
      },
      generateApplicationExercisePlacements: async () => {
        await waitForNote();
        if (operation === 'placement failure') throw placementError;
        return placed;
      },
    };
    const mount = async () => {
      const session = renderHook(() => {
        const { domain, library, reader } = useAnnotationSaveSession();
        const controller = useWorkspaceController({
          domain,
          openRouter: provider,
          projectLibrary: library,
          stopAudio: () => {},
        });
        return { controller, library, reader };
      });
      await waitFor(() => expect(session.result.current.controller.isLibraryLoading).toBe(false));
      await act(async () => {
        expect(await session.result.current.controller.openProject(initial.id)).toEqual({
          outcome: 'opened',
        });
      });
      return session;
    };

    const session = await mount();
    const { result } = session;
    const { controller } = result.current;
    let pending: Promise<unknown> | undefined;
    await act(async () => {
      if (operation === 'brief') pending = controller.openExercise(exercise);
      else if (operation === 'feedback') {
        pending = controller.evaluateApplicationExercise(exercise.id, 'My decision and evidence.');
      } else {
        pending = controller.repairApplicationExercises().catch((error: unknown) => error);
      }
      await started.promise;
    });
    const note = 'Keep my lesson note.';
    const passage = buildConversationNoteCatalog({ content, locale: 'en' }).entries[0];
    await act(async () => {
      if (operation === 'brief')
        expect(await result.current.controller.openSection(lesson)).toBe('reused-cached');
    });
    await act(async () => {
      expect(
        await result.current.reader.handleSaveConversationNote(
          { projectId: initial.id, lessonId: lesson.id },
          {
            ...passage.anchor,
            note,
            exactTarget: { content, selector: passage.selector, segments: passage.segments },
          }
        )
      ).toMatchObject({ saved: true });
    });
    const before = await store.loadProjectWithRevision(userId, initial.id);
    expect(before?.snapshot.learningPlan?.modules?.[0]?.children?.[0]?.annotations).toMatchObject([
      { note },
    ]);

    await act(async () => {
      finish.resolve();
      const outcome = await pending;
      if (operation === 'feedback') expect(outcome).toEqual({ outcome: 'evaluated' });
      if (operation === 'placement') expect(outcome).toEqual({ outcome: 'repaired' });
      if (operation === 'placement failure') expect(outcome).toBe(placementError);
      await result.current.library.loadStoredProjectWithRevision(initial.id);
    });
    const after = await store.loadProjectWithRevision(userId, initial.id);
    expect(after?.revision).toBe((before?.revision ?? 0) + 1);
    expect(repositoryMocks.patchProject).toHaveBeenLastCalledWith(
      initial.id,
      expect.objectContaining({ activeSectionId: lesson.id, learningPlan: expect.anything() }),
      { expectedRevision: before?.revision }
    );
    const assertPlan = (learningPlan: ProjectSnapshot['learningPlan']) => {
      expect(findPathNodeById(learningPlan?.modules, lesson.id)).toMatchObject({
        annotations: [{ note }],
      });
      if (operation === 'brief')
        expect(findPathNodeById(learningPlan?.modules, exercise.id)).toMatchObject({ brief });
      if (operation === 'feedback')
        expect(findPathNodeById(learningPlan?.modules, exercise.id)).toMatchObject({
          currentFeedback: feedback,
          internalText: 'My decision and evidence.',
        });
      if (operation === 'placement') {
        expect(learningPlan).toMatchObject({ applicationExercisePlanningStatus: 'completed' });
        expect(learningPlan?.modules[0]?.children).toContainEqual(
          expect.objectContaining({ kind: 'exercise', title: exercise.title })
        );
      }
      if (operation === 'placement failure')
        expect(learningPlan).toMatchObject({ applicationExercisePlanningStatus: 'failed' });
    };
    assertPlan(normalizeStoredProject(after?.snapshot)?.learningPlan ?? null);
    assertPlan(result.current.controller.learningPlan);
    session.unmount();
    const reloaded = await mount();
    assertPlan(reloaded.result.current.controller.learningPlan);
    reloaded.unmount();
  });

  test('marks arrived exercise feedback stale when the learner edits the answer while evaluation is pending', async () => {
    const userId = 'synthetic-exercise-stale-learner';
    const store = new InMemoryProjectStore();
    const lesson = buildTestLesson({ id: 'lesson-1', content: 'Lesson body.' });
    const exercise: ApplicationExerciseNode = {
      kind: 'exercise',
      id: 'exercise-1',
      title: 'Practical exercise',
      description: 'Use the method.',
      assessedObjective: 'Explain your decision.',
      brief: 'Explain your decision.',
      attachments: [],
      currentFeedback: null,
      feedbackStale: false,
      isCompleted: false,
      updatedAt: '2026-04-02T10:00:00.000Z',
    };
    const plan = buildTestLearningPlan([lesson]);
    plan.modules[0].children.push(exercise);
    const initial = buildSnapshot('project-1', {
      activeSectionId: exercise.id,
      learningPlan: plan,
    });
    await store.saveProject(userId, initial as unknown as StoredProjectSnapshot);
    repositoryMocks.listProjects.mockImplementation(() => store.listProjects(userId));
    repositoryMocks.loadProjectWithRevision.mockImplementation(id =>
      store.loadProjectWithRevision(userId, id)
    );
    repositoryMocks.patchProject.mockImplementation((id, patch, options) =>
      store.patchProject(userId, id, patch, options)
    );
    repositoryMocks.touchProject.mockImplementation(id => store.touchProject(userId, id));

    const started = createDeferred();
    const finish = createDeferred();
    const feedback = {
      evaluatedAt: '2026-04-02T10:05:00.000Z',
      score: 84,
      qualitativeLabel: 'Objective met',
      summary: 'Good reasoning.',
      strengths: [],
      improvements: [],
      caveats: [],
    };
    const provider = {
      ...openRouter,
      getExercisePrerequisiteGaps: () => [],
      generateApplicationExerciseFeedback: async () => {
        started.resolve();
        await finish.promise;
        return feedback;
      },
    };
    const session = renderHook(() => {
      const { domain, library } = useAnnotationSaveSession();
      const controller = useWorkspaceController({
        domain,
        openRouter: provider,
        projectLibrary: library,
        stopAudio: () => {},
      });
      return { controller };
    });
    await waitFor(() => expect(session.result.current.controller.isLibraryLoading).toBe(false));
    await act(async () => {
      expect(await session.result.current.controller.openProject(initial.id)).toEqual({
        outcome: 'opened',
      });
    });

    let pending: Promise<unknown> | undefined;
    await act(async () => {
      pending = session.result.current.controller.evaluateApplicationExercise(
        exercise.id,
        'Original submitted answer.'
      );
      await started.promise;
    });
    await act(async () => {
      await session.result.current.controller.updateApplicationExercise(exercise.id, current => ({
        ...current,
        internalText: 'Revised answer saved while evaluation was pending.',
      }));
    });
    await act(async () => {
      finish.resolve();
      expect(await pending).toEqual({ outcome: 'evaluated' });
    });

    const updatedExercise = findPathNodeById(
      session.result.current.controller.learningPlan?.modules,
      exercise.id
    );
    expect(updatedExercise).toMatchObject({
      internalText: 'Revised answer saved while evaluation was pending.',
      currentFeedback: feedback,
      feedbackStale: true,
    });
    session.unmount();
  });

  test('re-persists arrived exercise feedback when an exercise edit lands mid-save', async () => {
    const userId = 'synthetic-exercise-midsave-learner';
    const store = new InMemoryProjectStore();
    const lesson = buildTestLesson({ id: 'lesson-1', content: 'Lesson body.' });
    const exercise: ApplicationExerciseNode = {
      kind: 'exercise',
      id: 'exercise-1',
      title: 'Practical exercise',
      description: 'Use the method.',
      assessedObjective: 'Explain your decision.',
      brief: 'Explain your decision.',
      attachments: [],
      currentFeedback: null,
      feedbackStale: false,
      isCompleted: false,
      updatedAt: '2026-04-02T10:00:00.000Z',
    };
    const plan = buildTestLearningPlan([lesson]);
    plan.modules[0].children.push(exercise);
    const initial = buildSnapshot('project-1', {
      activeSectionId: exercise.id,
      learningPlan: plan,
    });
    await store.saveProject(userId, initial as unknown as StoredProjectSnapshot);
    const patchStarted = createDeferred();
    const releaseFirstPatch = createDeferred();
    let patchCount = 0;
    repositoryMocks.listProjects.mockImplementation(() => store.listProjects(userId));
    repositoryMocks.loadProjectWithRevision.mockImplementation(id =>
      store.loadProjectWithRevision(userId, id)
    );
    repositoryMocks.patchProject.mockImplementation(async (id, patch, options) => {
      patchCount += 1;
      if (patchCount === 1) {
        patchStarted.resolve();
        await releaseFirstPatch.promise;
      }
      return store.patchProject(userId, id, patch, options);
    });
    repositoryMocks.touchProject.mockImplementation(id => store.touchProject(userId, id));

    const feedback = {
      evaluatedAt: '2026-04-02T10:05:00.000Z',
      score: 84,
      qualitativeLabel: 'Objective met',
      summary: 'Good reasoning.',
      strengths: [],
      improvements: [],
      caveats: [],
    };
    const provider = {
      ...openRouter,
      getExercisePrerequisiteGaps: () => [],
      generateApplicationExerciseFeedback: async () => feedback,
    };
    const session = renderHook(() => {
      const { domain, library } = useAnnotationSaveSession();
      const controller = useWorkspaceController({
        domain,
        openRouter: provider,
        projectLibrary: library,
        stopAudio: () => {},
      });
      return { controller };
    });
    await waitFor(() => expect(session.result.current.controller.isLibraryLoading).toBe(false));
    await act(async () => {
      expect(await session.result.current.controller.openProject(initial.id)).toEqual({
        outcome: 'opened',
      });
    });

    let pendingEval: Promise<unknown> | undefined;
    let pendingEdit: Promise<unknown> | undefined;
    await act(async () => {
      pendingEval = session.result.current.controller.evaluateApplicationExercise(
        exercise.id,
        'Submitted answer.'
      );
      await patchStarted.promise;
      pendingEdit = session.result.current.controller.updateApplicationExercise(
        exercise.id,
        current => ({
          ...current,
          internalText: 'Mid-save edited answer.',
        })
      );
      releaseFirstPatch.resolve();
      expect(await pendingEval).toEqual({ outcome: 'evaluated' });
      await pendingEdit;
    });

    const persisted = await store.loadProjectWithRevision(userId, initial.id);
    const persistedExercise = findPathNodeById(
      normalizeStoredProject(persisted?.snapshot)?.learningPlan?.modules,
      exercise.id
    );
    expect(persistedExercise).toMatchObject({
      internalText: 'Mid-save edited answer.',
      currentFeedback: feedback,
      feedbackStale: true,
    });
    session.unmount();
  });

  test.each(
    (['note', 'artifact'] as const).flatMap(kind =>
      (['adopted', 'dirty', 'dirty-before-render', 'in-flight', 'later-dirty'] as const).map(
        timing => ({ kind, timing })
      )
    )
  )('playback revision advance preserves remote data across $kind save: $timing', async ({
    kind,
    timing,
  }) => {
    const userId = 'synthetic-playback-learner';
    const store = new InMemoryProjectStore();
    const content = 'First sentence.';
    const initialLesson = buildTestLesson({ id: 'lesson-1', content });
    const initial = buildSnapshot('project-1', {
      activeSectionId: 'lesson-1',
      learningPlan: buildTestLearningPlan([initialLesson]),
    });
    await store.saveProject(userId, initial as unknown as StoredProjectSnapshot);
    repositoryMocks.listProjects.mockImplementation(() => store.listProjects(userId));
    repositoryMocks.loadProjectWithRevision.mockImplementation(id =>
      store.loadProjectWithRevision(userId, id)
    );
    let releasePatch!: () => void;
    const patchGate = new Promise<void>(resolve => {
      releasePatch = resolve;
    });
    repositoryMocks.patchProject.mockImplementation(async (id, patch, options) => {
      if (timing === 'in-flight' || timing === 'later-dirty') await patchGate;
      try {
        return await store.patchProject(userId, id, patch, options);
      } catch (error) {
        if (error instanceof ProjectRevisionConflictError)
          throw new ProjectStorageError(error.message, 'revision-conflict');
        throw error;
      }
    });
    repositoryMocks.saveProject.mockImplementation(async (snapshot, options) => {
      try {
        return await store.saveProject(userId, snapshot, options);
      } catch (error) {
        if (error instanceof ProjectRevisionConflictError)
          throw new ProjectStorageError(error.message, 'revision-conflict');
        throw error;
      }
    });
    const { result, unmount } = renderHook(useAnnotationSaveSession);
    try {
      await waitFor(() => expect(result.current.library.isLibraryLoading).toBe(false));
      act(() => {
        result.current.domain.hydrateSnapshot(initial);
        result.current.library.setCurrentProjectId(initial.id);
      });
      act(() =>
        result.current.library.completeProjectHydration({ revision: 1, snapshot: initial })
      );
      if (timing === 'dirty')
        act(() => result.current.domain.setGenerationNotes('Keep local instructions'));
      const playback = preparedPlayback({ ...initialLesson });
      const advancePlayback = async () => {
        const meta = await store.patchProject(
          userId,
          initial.id,
          { section: { sectionId: initialLesson.id, playback } },
          { expectedRevision: 1 }
        );
        if (meta.revision === undefined) throw new Error('Stored playback revision is required.');
        if (timing !== 'dirty-before-render')
          revisionListener?.({ projectId: initial.id, revision: meta.revision });
      };
      if (timing !== 'in-flight' && timing !== 'later-dirty') await act(advancePlayback);
      if (timing === 'adopted')
        await waitFor(() => expect(result.current.domain.activeSection?.playback).toBeDefined());
      let save!: Promise<unknown>;
      act(() => {
        if (timing === 'dirty-before-render')
          result.current.domain.setGenerationNotes('Keep local instructions');
        const target = { projectId: initial.id, lessonId: initialLesson.id };
        if (kind === 'artifact')
          save = result.current.reader.handleSaveArtifactToLesson(
            target,
            { id: 'visual-draft-new', kind: 'scene', title: 'Memory', code: '', createdAt: '' },
            {
              artifactId: 'project-1:lesson-1:generated-visual:visual-draft-new',
              kind: 'generated-visual',
              title: 'Memory',
            }
          );
        else {
          const passage = buildConversationNoteCatalog({ content, locale: 'en' }).entries[0];
          save = result.current.reader.handleSaveConversationNote(target, {
            ...passage.anchor,
            note: 'Keep my note',
            exactTarget: { content, selector: passage.selector, segments: passage.segments },
          });
        }
      });
      await waitFor(() => expect(repositoryMocks.patchProject).toHaveBeenCalledOnce());
      if (timing === 'in-flight' || timing === 'later-dirty')
        await act(async () => {
          if (timing === 'later-dirty')
            result.current.domain.setGenerationNotes('Keep local instructions');
          await advancePlayback();
          releasePatch();
        });
      const succeeds = timing !== 'dirty' && timing !== 'dirty-before-render';
      await act(async () =>
        expect(await save).toMatchObject(
          kind === 'artifact' ? { succeeded: succeeds } : { saved: succeeds }
        )
      );
      expect(repositoryMocks.patchProject.mock.calls[0]?.[2]).toMatchObject({
        expectedRevision: timing === 'adopted' ? 2 : 1,
      });
      const options = repositoryMocks.patchProject.mock.calls[0]?.[2];
      if (succeeds) {
        expect(options).toMatchObject({
          rebaseMode: PROJECT_PATCH_REBASE_MODE.annotations,
          expectedAnnotationState: buildProjectAnnotationWriteState(initialLesson),
        });
      } else {
        expect(options).not.toHaveProperty('rebaseMode');
        expect(options).not.toHaveProperty('expectedAnnotationState');
      }
      const persisted = await store.loadProjectWithRevision(userId, initial.id);
      expect(persisted?.revision).toBe(succeeds ? 3 : 2);
      const lesson = persisted?.snapshot.learningPlan?.modules?.[0]?.children?.[0];
      expect(lesson?.playback).toMatchObject({ lessonKey: playback.lessonKey });
      if (succeeds) {
        expect(lesson?.annotations).toHaveLength(1);
        if (kind === 'note')
          expect(lesson?.annotations).toMatchObject([
            {
              note: 'Keep my note',
              anchor: { kind: 'selection', selector: { exact: content } },
            },
          ]);
      } else {
        expect(lesson?.annotations || []).toHaveLength(0);
        expect(result.current.library.projectSyncState.kind).toBe('conflict');
        expect(result.current.domain.activeSection?.annotations).toEqual(initialLesson.annotations);
      }
      if (timing === 'dirty' || timing === 'dirty-before-render' || timing === 'later-dirty')
        expect(result.current.domain.generationNotes).toBe('Keep local instructions');
      if (timing === 'later-dirty')
        expect(result.current.library.storageError).toContain('modifiche locali');
      await act(async () => {
        await new Promise(resolve => globalThis.setTimeout(resolve, 500));
      });
      const hasUnrelatedDirtyInput =
        timing === 'dirty' || timing === 'dirty-before-render' || timing === 'later-dirty';
      if (hasUnrelatedDirtyInput) {
        expect(repositoryMocks.saveProject).toHaveBeenCalledOnce();
        expect(repositoryMocks.saveProject.mock.calls[0]?.[1]).toMatchObject({
          expectedRevision: 1,
        });
        expect(result.current.domain.generationNotes).toBe('Keep local instructions');
      } else {
        expect(repositoryMocks.saveProject).not.toHaveBeenCalled();
      }
      expect((await store.loadProjectWithRevision(userId, initial.id))?.snapshot).toEqual(
        persisted?.snapshot
      );
    } finally {
      unmount();
    }
  });

  test.each(
    (['note', 'artifact'] as const).flatMap(kind =>
      (['clean', 'dirty-before', 'dirty-during', 'conflict', 'rollback-quiz'] as const).map(
        scenario => ({
          kind,
          scenario,
        })
      )
    )
  )('reader $kind save acknowledges only its committed mutation: $scenario', async ({
    kind,
    scenario,
  }) => {
    const content = 'First sentence.';
    const initialLesson = buildTestLesson({ id: 'lesson-1', content });
    const initial = buildSnapshot('project-1', {
      activeSectionId: 'lesson-1',
      learningPlan: buildTestLearningPlan([initialLesson]),
    });
    repositoryMocks.listProjects.mockResolvedValue([
      { ...buildMeta('project-1', initial.updatedAt, 1), hasSourceFile: false },
    ]);
    let finishPatch!: () => void;
    repositoryMocks.patchProject.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          finishPatch = () =>
            scenario === 'conflict'
              ? reject(new ProjectStorageError('Revision conflict', 'revision-conflict'))
              : resolve({
                  ...buildMeta(
                    'project-1',
                    initial.updatedAt,
                    scenario === 'rollback-quiz' ? 3 : 2
                  ),
                  hasSourceFile: false,
                });
        })
    );
    const { result, unmount } = renderHook(useAnnotationSaveSession);
    await waitFor(() => expect(result.current.library.isLibraryLoading).toBe(false));
    act(() => {
      result.current.domain.hydrateSnapshot(initial);
      result.current.library.setCurrentProjectId('project-1');
    });
    act(() => result.current.library.completeProjectHydration({ revision: 1, snapshot: initial }));
    if (scenario === 'rollback-quiz') {
      repositoryMocks.patchProject
        .mockRejectedValueOnce(new ProjectStorageError('Revision conflict', 'revision-conflict'))
        .mockResolvedValueOnce({
          ...buildMeta('project-1', initial.updatedAt, 2),
          hasSourceFile: false,
        });
      await act(async () => {
        expect(
          await result.current.reader.handleSaveArtifactToLesson(
            { projectId: 'project-1', lessonId: 'lesson-1' },
            {
              id: 'visual-draft-rollback',
              kind: 'scene',
              title: 'Rollback',
              code: '',
              createdAt: '',
            },
            { artifactId: 'rollback', kind: 'generated-visual', title: 'Rollback' }
          )
        ).toMatchObject({ succeeded: false });
      });
      await act(async () => {
        const before = result.current.domain.getDomainState();
        const quizState = { answers: [0], isSubmitted: false };
        result.current.domain.updateSection('lesson-1', lesson => ({ ...lesson, quizState }));
        expect(
          await result.current.library.patchSectionLearnerState(
            'lesson-1',
            { quizState },
            {
              before,
              after: result.current.domain.getDomainState(),
            }
          )
        ).toBe(true);
      });
      repositoryMocks.patchProject.mockClear();
      repositoryMocks.saveProject.mockClear();
    }
    vi.useFakeTimers();
    try {
      if (scenario === 'dirty-before')
        act(() => result.current.domain.setGenerationNotes('Keep unrelated instructions'));
      let save!: Promise<unknown>;
      await act(async () => {
        const target = { projectId: 'project-1', lessonId: 'lesson-1' };
        if (kind === 'artifact') {
          save = result.current.reader.handleSaveArtifactToLesson(
            target,
            { id: 'visual-draft-new', kind: 'scene', title: 'Memory', code: '', createdAt: '' },
            {
              artifactId: 'project-1:lesson-1:generated-visual:visual-draft-new',
              kind: 'generated-visual',
              title: 'Memory',
            }
          );
        } else {
          const passage = buildConversationNoteCatalog({ content, locale: 'en' }).entries[0];
          save = result.current.reader.handleSaveConversationNote(target, {
            ...passage.anchor,
            note: 'Saved note',
            exactTarget: { content, selector: passage.selector, segments: passage.segments },
          });
        }
        // The domain mutates synchronously, before React refreshes the library ref.
        expect(
          result.current.domain.getDomainState().learningPlan?.modules[0]?.children[0]
        ).toMatchObject({
          annotations: [expect.any(Object)],
        });
        if (scenario === 'clean' || scenario === 'rollback-quiz') {
          await Promise.resolve();
          finishPatch();
          await save;
        }
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(repositoryMocks.patchProject).toHaveBeenCalledOnce();
      expect(repositoryMocks.patchProject.mock.calls[0]?.[2]).toMatchObject({
        expectedRevision: scenario === 'rollback-quiz' ? 2 : 1,
      });
      const committed = repositoryMocks.patchProject.mock.calls[0]?.[1].section;
      expect(committed.annotations).toHaveLength(1);
      if (kind === 'artifact') expect(committed.generatedVisuals).toHaveLength(1);
      if (scenario === 'dirty-during')
        act(() => {
          result.current.domain.updateSection('lesson-1', lesson => ({
            ...lesson,
            annotations: [
              ...(lesson.annotations || []),
              {
                id: 'later-note',
                note: 'Keep newer annotation',
                createdAt: '',
                updatedAt: '',
              },
            ],
          }));
        });
      await act(async () => {
        if (scenario !== 'clean' && scenario !== 'rollback-quiz') finishPatch();
        expect(await save).toMatchObject(
          kind === 'artifact'
            ? { succeeded: scenario !== 'conflict' }
            : { saved: scenario !== 'conflict' }
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      if (scenario === 'dirty-before' || scenario === 'dirty-during') {
        expect(repositoryMocks.saveProject).toHaveBeenCalledOnce();
        expect(repositoryMocks.saveProject.mock.calls[0]?.[1]).toEqual({ expectedRevision: 2 });
        const saved = repositoryMocks.saveProject.mock.calls[0]?.[0].learningPlan;
        if (scenario === 'dirty-before')
          expect(saved.generationNotes).toBe('Keep unrelated instructions');
        else
          expect(saved.modules[0].children[0].annotations).toContainEqual(
            expect.objectContaining({ id: 'later-note' })
          );
      } else {
        expect(repositoryMocks.saveProject).not.toHaveBeenCalled();
      }
      if (scenario === 'conflict')
        expect(
          result.current.domain.getDomainState().learningPlan?.modules[0]?.children[0]
        ).toMatchObject({ annotations: initialLesson.annotations });
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  test('patchSectionAnnotations reports persistence failure to its caller', async () => {
    repositoryMocks.patchProject.mockRejectedValue(new Error('annotazioni non salvate'));
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let persisted!: boolean;
    await act(async () => {
      persisted = await result.current.patchSectionAnnotations('lesson-1', []);
    });

    expect(persisted).toBe(false);
    expect(result.current.storageError).toBe('Operazione non riuscita. Riprova.');
  });

  test('patchSectionAnnotations does not surface an old project failure after selection changes', async () => {
    let rejectPatch: ((reason?: unknown) => void) | undefined;
    repositoryMocks.patchProject.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectPatch = reject;
      })
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let persisted!: Promise<boolean>;
    act(() => {
      persisted = result.current.patchSectionAnnotations('lesson-1', []);
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      result.current.setCurrentProjectId('project-2');
    });
    await act(async () => {
      rejectPatch?.(new Error('annotazioni del vecchio corso non salvate'));
      await persisted;
    });

    expect(result.current.storageError).toBeNull();
  });

  test('does not synthesize a timeout error while library init is still pending', async () => {
    vi.useFakeTimers();
    repositoryMocks.listProjects.mockImplementation(() => new Promise(() => {}));

    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );

    expect(result.current.isLibraryLoading).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(5000);
      await vi.runOnlyPendingTimersAsync();
    });

    expect(result.current.isLibraryLoading).toBe(true);
    expect(result.current.storageError).toBeNull();
  });

  test('hydrates a newer active project revision without reloading the page', async () => {
    const firstMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1);
    const nextMeta = buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2);
    const remoteSnapshot = buildSnapshot('project-1', {
      learningPlan: buildTestLearningPlan([], { title: 'Aggiornato altrove' }),
      updatedAt: nextMeta.updatedAt,
    });
    const hydrateSnapshot = vi.fn();
    repositoryMocks.listProjects.mockResolvedValue([firstMeta]);
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 2,
      snapshot: remoteSnapshot,
    });

    const { result } = renderHook(() =>
      useProjectLibrary({ domainState: createEmptyWorkspaceDomainState(), hydrateSnapshot })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });
    repositoryMocks.listProjects.mockResolvedValue([nextMeta]);

    await act(async () => {
      revisionListener?.({ projectId: 'project-1', revision: 2 });
    });
    await waitFor(() => expect(hydrateSnapshot).toHaveBeenCalledWith(remoteSnapshot));

    expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledTimes(1);
  });

  test('does not fetch the active snapshot when reconnect finds the same revision', async () => {
    const meta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 3);
    repositoryMocks.listProjects.mockResolvedValue([meta]);
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    await act(async () => {
      revisionReconnect?.();
    });
    await waitFor(() => expect(repositoryMocks.listProjects).toHaveBeenCalledTimes(2));

    expect(repositoryMocks.loadProjectWithRevision).not.toHaveBeenCalled();
  });

  test('invalidates pending writes and leaves an active course after a remote deletion event', async () => {
    const initialMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1);
    let resolveFirstWrite!: (meta: SavedProjectMeta) => void;
    repositoryMocks.listProjects.mockResolvedValue([initialMeta]);
    repositoryMocks.patchProject.mockReturnValue(
      new Promise<SavedProjectMeta>(resolve => {
        resolveFirstWrite = resolve;
      })
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let activeWrite!: Promise<boolean>;
    let queuedWrite!: Promise<boolean>;
    act(() => {
      activeWrite = result.current.patchSectionLessonContent('lesson-1', { content: 'prima' });
      queuedWrite = result.current.patchSectionLessonContent('lesson-2', { content: 'seconda' });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(repositoryMocks.patchProject).toHaveBeenCalledTimes(1);

    act(() => {
      revisionListener?.({ deleted: true, projectId: 'project-1', revision: 2 });
    });
    await waitFor(() => expect(result.current.projectSyncState.kind).toBe('remoteDeleted'));

    expect(result.current.currentProjectId).toBeNull();
    expect(result.current.savedProjects).toEqual([]);
    expect(result.current.storageError).toBe('Questo corso è stato cancellato');

    await act(async () => {
      resolveFirstWrite({ ...initialMeta, revision: 2 });
      await Promise.all([activeWrite, queuedWrite]);
    });
    await new Promise(resolve => globalThis.setTimeout(resolve, 500));

    expect(await activeWrite).toBe(false);
    expect(await queuedWrite).toBe(false);
    expect(repositoryMocks.patchProject).toHaveBeenCalledTimes(1);
    expect(repositoryMocks.saveProject).not.toHaveBeenCalled();
    expect(result.current.savedProjects).toEqual([]);
  });

  test('does not report the revision event emitted by a local deletion as remote', async () => {
    const projectId = 'locally-deleted-project';
    const initialMeta = buildMeta(projectId, '2026-04-02T10:00:00.000Z', 1);
    let finishDeletion!: () => void;
    repositoryMocks.listProjects.mockResolvedValueOnce([initialMeta]).mockResolvedValue([]);
    repositoryMocks.deleteProject.mockReturnValue(
      new Promise<void>(resolve => {
        finishDeletion = resolve;
      })
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId(projectId);
      result.current.setProjectHydrated(true);
    });

    const deletion = result.current.deleteStoredProject(projectId);
    await waitFor(() => expect(repositoryMocks.deleteProject).toHaveBeenCalledWith(projectId));
    act(() => {
      revisionListener?.({ deleted: true, projectId, revision: 2 });
    });
    await waitFor(() => expect(repositoryMocks.listProjects).toHaveBeenCalledTimes(2));

    expect(result.current.projectSyncState).toEqual({ kind: 'idle' });
    expect(result.current.storageError).toBeNull();

    await act(async () => {
      finishDeletion();
      await deletion;
    });
  });

  test('confirms local deletion when its response fails after server deletion', async () => {
    const projectId = 'deleted-before-response-failure';
    const initialMeta = buildMeta(projectId, '2026-04-02T10:00:00.000Z', 1);
    const cover = { data: 'iVBORw0KGgo=', mimeType: 'image/png', name: 'cover.png' };
    let rejectDeletion!: (error: Error) => void;
    repositoryMocks.listProjects.mockResolvedValueOnce([initialMeta]).mockResolvedValue([]);
    repositoryMocks.deleteProject.mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        rejectDeletion = reject;
      })
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId(projectId);
      result.current.setProjectHydrated(true);
    });

    const deletion = result.current.deleteStoredProject(projectId);
    const coverPersistence = result.current.saveStoredProjectCover(projectId, cover);
    await waitFor(() => expect(repositoryMocks.deleteProject).toHaveBeenCalledWith(projectId));
    act(() => {
      revisionListener?.({ deleted: true, projectId, revision: 2 });
    });
    await waitFor(() => expect(repositoryMocks.listProjects).toHaveBeenCalledTimes(2));

    await act(async () => {
      rejectDeletion(new Error('response lost'));
      await deletion;
      await coverPersistence;
    });

    expect(result.current.projectSyncState).toEqual({ kind: 'idle' });
    expect(result.current.storageError).toBeNull();
    expect(repositoryMocks.saveProjectCover).not.toHaveBeenCalled();
  });

  test('treats a missing active course during reconnect catch-up as a remote deletion', async () => {
    repositoryMocks.listProjects
      .mockResolvedValueOnce([buildMeta('project-1', '2026-04-02T10:00:00.000Z', 4)])
      .mockResolvedValueOnce([]);
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    act(() => {
      revisionReconnect?.();
    });

    await waitFor(() => expect(result.current.projectSyncState.kind).toBe('remoteDeleted'));
    expect(result.current.currentProjectId).toBeNull();
    expect(result.current.storageError).toBe('Questo corso è stato cancellato');
  });

  test('uses the same remote deletion outcome when a local write receives project-deleted', async () => {
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T10:00:00.000Z', 2),
    ]);
    repositoryMocks.patchProject.mockRejectedValue(
      new ProjectStorageError('internal detail that must not reach the user', 'project-deleted')
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let writeResult!: boolean;
    await act(async () => {
      writeResult = await result.current.patchSectionLessonContent('lesson-1', {
        content: 'modifica tardiva',
      });
    });

    expect(writeResult).toBe(false);
    expect(result.current.projectSyncState).toMatchObject({
      kind: 'remoteDeleted',
      projectId: 'project-1',
    });
    expect(result.current.currentProjectId).toBeNull();
    expect(result.current.storageError).toBe('Questo corso è stato cancellato');
  });

  test('removes a remotely deleted background course without leaving the active course', async () => {
    const activeMeta = buildMeta('project-active', '2026-04-02T10:00:00.000Z', 2);
    const deletedMeta = buildMeta('project-deleted', '2026-04-02T10:00:00.000Z', 3);
    repositoryMocks.listProjects.mockResolvedValue([activeMeta, deletedMeta]);
    repositoryMocks.setProjectFavorite.mockRejectedValue(
      new ProjectStorageError('technical database detail', 'project-deleted')
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-active');
      result.current.setProjectHydrated(true);
    });

    await act(async () => {
      await expect(
        result.current.setProjectFavorite('project-deleted', true)
      ).rejects.toMatchObject({
        code: 'project-deleted',
        message: 'Questo corso è stato cancellato',
      });
    });

    expect(result.current.currentProjectId).toBe('project-active');
    expect(result.current.savedProjects).toEqual([activeMeta]);
    expect(result.current.projectSyncState).toMatchObject({
      kind: 'remoteDeleted',
      projectId: 'project-deleted',
      wasActive: false,
    });
  });

  test.each([
    'stored',
    'generated',
  ] as const)('serializes %s cover persistence with the next edit without waiting for revision events', async origin => {
    const cover = { data: 'iVBORw0KGgo=', mimeType: 'image/png', name: 'cover.png' };
    const initialMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1);
    repositoryMocks.listProjects.mockResolvedValue(origin === 'stored' ? [initialMeta] : []);
    let resolveCover!: (meta: SavedProjectMeta) => void;
    const savedCover = new Promise<SavedProjectMeta>(resolve => {
      resolveCover = resolve;
    });
    repositoryMocks.saveProjectCover.mockReturnValue(savedCover);
    repositoryMocks.patchProject.mockResolvedValue({ ...initialMeta, revision: 3 });
    const generation = vi
      .spyOn(await import('../../../services/projects/courseCover.ts'), 'ensureProjectCover')
      .mockImplementation(async ({ projectId, saveCover }) => {
        await saveCover(projectId, cover);
        return 'data:image/png;base64,iVBORw0KGgo=';
      });
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    try {
      await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
      act(() => result.current.setCurrentProjectId('project-1'));
      let coverWrite: Promise<unknown>;
      act(() => {
        coverWrite =
          origin === 'stored'
            ? result.current.saveStoredProjectCover('project-1', cover)
            : result.current.persistSnapshot(buildSnapshot('project-1'));
      });
      await waitFor(() => expect(repositoryMocks.saveProjectCover).toHaveBeenCalledOnce());
      expect(repositoryMocks.saveProjectCover).toHaveBeenCalledWith('project-1', cover, {
        expectedRevision: 1,
      });
      let edit!: Promise<SavedProjectMeta>;
      act(() => {
        edit = result.current.renameProject('project-1', 'Updated title');
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(repositoryMocks.patchProject).not.toHaveBeenCalled();
      await act(async () => {
        resolveCover({ ...initialMeta, revision: 2 });
        await coverWrite;
        await edit;
      });
      expect(repositoryMocks.patchProject.mock.calls[0]?.[2]).toEqual({ expectedRevision: 2 });
      expect(result.current.savedProjects[0]?.revision).toBe(3);
    } finally {
      resolveCover({ ...initialMeta, revision: 2 });
      generation.mockRestore();
    }
  });

  test('does not save a generated cover after cancellation deletes its draft', async () => {
    const projectId = 'cancelled-draft';
    const cover = { data: 'iVBORw0KGgo=', mimeType: 'image/png', name: 'cover.png' };
    let finishGeneration!: () => void;
    let markGenerationSettled!: () => void;
    const generationCanFinish = new Promise<void>(resolve => {
      finishGeneration = resolve;
    });
    const generationSettled = new Promise<void>(resolve => {
      markGenerationSettled = resolve;
    });
    let finishDeletion!: () => void;
    repositoryMocks.deleteProject.mockReturnValue(
      new Promise<void>(resolve => {
        finishDeletion = resolve;
      })
    );
    repositoryMocks.saveProjectCover.mockRejectedValue(
      new ProjectStorageError('technical storage detail', 'project-deleted')
    );
    const generation = vi
      .spyOn(await import('../../../services/projects/courseCover.ts'), 'ensureProjectCover')
      .mockImplementation(async ({ saveCover }) => {
        try {
          await generationCanFinish;
          await saveCover(projectId, cover);
          return 'data:image/png;base64,iVBORw0KGgo=';
        } finally {
          markGenerationSettled();
        }
      });
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    try {
      await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
      await act(async () => {
        await result.current.persistSnapshot(buildSnapshot(projectId));
      });
      await waitFor(() => expect(generation).toHaveBeenCalledOnce());

      const deletion = result.current.deleteStoredProject(projectId);
      await act(async () => {
        finishGeneration();
        await Promise.resolve();
      });
      expect(repositoryMocks.saveProjectCover).not.toHaveBeenCalled();

      await act(async () => {
        finishDeletion();
        await deletion;
        await generationSettled;
      });

      expect(repositoryMocks.deleteProject).toHaveBeenCalledWith(projectId);
      expect(repositoryMocks.saveProjectCover).not.toHaveBeenCalled();
      expect(result.current.storageError).toBeNull();
      expect(result.current.projectSyncState).toEqual({ kind: 'idle' });
    } finally {
      finishGeneration();
      generation.mockRestore();
    }
  });

  test('keeps cover persistence active when draft deletion fails', async () => {
    const projectId = 'retained-draft';
    const cover = { data: 'iVBORw0KGgo=', mimeType: 'image/png', name: 'cover.png' };
    let rejectDeletion!: (error: Error) => void;
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta(projectId, '2026-04-02T10:00:00.000Z', 1),
    ]);
    repositoryMocks.deleteProject.mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        rejectDeletion = reject;
      })
    );
    repositoryMocks.saveProjectCover.mockResolvedValue(
      buildMeta(projectId, '2026-04-02T10:00:00.000Z', 2)
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    const deletion = result.current.deleteStoredProject(projectId);
    const coverPersistence = result.current.saveStoredProjectCover(projectId, cover);
    expect(repositoryMocks.saveProjectCover).not.toHaveBeenCalled();
    await act(async () => {
      rejectDeletion(new Error('storage unavailable'));
      await expect(deletion).rejects.toThrow('storage unavailable');
      await coverPersistence;
    });

    expect(repositoryMocks.saveProjectCover).toHaveBeenCalledOnce();
  });

  test('settles a tracked write queued during successful draft deletion', async () => {
    const projectId = 'draft-with-queued-autosave';
    const initialMeta = buildMeta(projectId, '2026-04-02T10:00:00.000Z', 1);
    let finishDeletion!: () => void;
    repositoryMocks.listProjects.mockResolvedValueOnce([initialMeta]).mockResolvedValue([]);
    repositoryMocks.deleteProject.mockReturnValue(
      new Promise<void>(resolve => {
        finishDeletion = resolve;
      })
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    const deletion = result.current.deleteStoredProject(projectId);
    const queuedWrite = result.current.persistSnapshot(buildSnapshot(projectId));
    expect(repositoryMocks.saveProject).not.toHaveBeenCalled();

    await act(async () => {
      finishDeletion();
      await deletion;
      await expect(queuedWrite).resolves.toBeNull();
    });

    expect(repositoryMocks.saveProject).not.toHaveBeenCalled();
    expect(result.current.projectSyncState).toEqual({ kind: 'idle' });
    expect(result.current.storageError).toBeNull();
  });

  test('finishes an active cover write before deleting its draft', async () => {
    const projectId = 'draft-with-active-cover-write';
    const cover = { data: 'iVBORw0KGgo=', mimeType: 'image/png', name: 'cover.png' };
    let finishCoverWrite!: (meta: SavedProjectMeta) => void;
    repositoryMocks.saveProjectCover.mockReturnValue(
      new Promise<SavedProjectMeta>(resolve => {
        finishCoverWrite = resolve;
      })
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    const coverPersistence = result.current.saveStoredProjectCover(projectId, cover);
    await waitFor(() => expect(repositoryMocks.saveProjectCover).toHaveBeenCalledOnce());
    const deletion = result.current.deleteStoredProject(projectId);
    expect(repositoryMocks.deleteProject).not.toHaveBeenCalled();

    await act(async () => {
      finishCoverWrite(buildMeta(projectId, '2026-04-02T10:00:00.000Z', 2));
      await coverPersistence;
      await deletion;
    });

    expect(repositoryMocks.deleteProject).toHaveBeenCalledWith(projectId);
    expect(result.current.projectSyncState).toEqual({ kind: 'idle' });
  });

  test('allows cover persistence after importing a previously deleted project identity', async () => {
    const projectId = 'restored-project';
    const snapshot = buildSnapshot(projectId);
    const cover = { data: 'iVBORw0KGgo=', mimeType: 'image/png', name: 'cover.png' };
    repositoryMocks.importProject.mockResolvedValue({
      meta: buildMeta(projectId, snapshot.updatedAt),
      snapshot,
    });
    repositoryMocks.saveProjectCover.mockResolvedValue(buildMeta(projectId, snapshot.updatedAt, 2));
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    await act(async () => {
      await result.current.deleteStoredProject(projectId);
      await result.current.importProjectData(snapshot);
      await result.current.saveStoredProjectCover(projectId, cover);
    });

    expect(repositoryMocks.saveProjectCover).toHaveBeenCalledOnce();
  });

  test('imports a deleted project identity after its pending deletion completes', async () => {
    const projectId = 'restored-during-deletion';
    const snapshot = buildSnapshot(projectId);
    const cover = { data: 'iVBORw0KGgo=', mimeType: 'image/png', name: 'cover.png' };
    let finishDeletion!: () => void;
    repositoryMocks.deleteProject.mockReturnValue(
      new Promise<void>(resolve => {
        finishDeletion = resolve;
      })
    );
    repositoryMocks.importProject.mockResolvedValue({
      meta: buildMeta(projectId, snapshot.updatedAt),
      snapshot,
    });
    repositoryMocks.saveProjectCover.mockResolvedValue(buildMeta(projectId, snapshot.updatedAt, 2));
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    const deletion = result.current.deleteStoredProject(projectId);
    const importOperation = result.current.importProjectData(snapshot);
    expect(repositoryMocks.importProject).not.toHaveBeenCalled();

    await act(async () => {
      finishDeletion();
      await deletion;
      await importOperation;
      await result.current.saveStoredProjectCover(projectId, cover);
    });

    expect(repositoryMocks.importProject).toHaveBeenCalledWith(snapshot);
    expect(repositoryMocks.saveProjectCover).toHaveBeenCalledOnce();
  });

  test('drains stale writes before importing a remotely deleted project identity', async () => {
    const projectId = 'remote-project-restored-from-backup';
    const initialMeta = buildMeta(projectId, '2026-04-02T10:00:00.000Z', 1);
    const snapshot = buildSnapshot(projectId);
    const cover = { data: 'iVBORw0KGgo=', mimeType: 'image/png', name: 'cover.png' };
    let finishWrite!: (meta: SavedProjectMeta) => void;
    repositoryMocks.listProjects.mockResolvedValueOnce([initialMeta]).mockResolvedValue([]);
    repositoryMocks.patchProject.mockReturnValue(
      new Promise<SavedProjectMeta>(resolve => {
        finishWrite = resolve;
      })
    );
    repositoryMocks.importProject.mockResolvedValue({
      meta: buildMeta(projectId, snapshot.updatedAt),
      snapshot,
    });
    repositoryMocks.saveProjectCover.mockResolvedValue(buildMeta(projectId, snapshot.updatedAt, 2));
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId(projectId);
      result.current.setProjectHydrated(true);
    });

    const activeWrite = result.current.patchSectionLessonContent('lesson-1', {
      content: 'stale content',
    });
    await waitFor(() => expect(repositoryMocks.patchProject).toHaveBeenCalledOnce());
    act(() => {
      revisionListener?.({ deleted: true, projectId, revision: 2 });
    });
    await waitFor(() => expect(result.current.projectSyncState.kind).toBe('remoteDeleted'));

    const importOperation = result.current.importProjectData(snapshot);
    expect(repositoryMocks.importProject).not.toHaveBeenCalled();

    await act(async () => {
      finishWrite({ ...initialMeta, revision: 2 });
      await expect(activeWrite).resolves.toBe(false);
      await importOperation;
      await result.current.saveStoredProjectCover(projectId, cover);
    });

    expect(repositoryMocks.importProject).toHaveBeenCalledWith(snapshot);
    expect(repositoryMocks.patchProject).toHaveBeenCalledOnce();
    expect(repositoryMocks.saveProjectCover).toHaveBeenCalledOnce();
  });

  test('does not adopt a remote revision when a stale cover write conflicts', async () => {
    const initialMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1);
    repositoryMocks.listProjects.mockResolvedValue([initialMeta]);
    repositoryMocks.saveProjectCover.mockImplementation(async (_id, _cover, options) => {
      if (options?.expectedRevision === 1)
        throw new ProjectStorageError('Cover revision conflict.', 'cover-revision-conflict');
      return { ...initialMeta, revision: 3 };
    });
    repositoryMocks.patchProject.mockRejectedValue(
      new ProjectStorageError('Project revision conflict.', 'revision-conflict')
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => result.current.setCurrentProjectId('project-1'));
    await act(async () => {
      await expect(
        result.current.saveStoredProjectCover('project-1', {
          data: 'iVBORw0KGgo=',
          mimeType: 'image/png',
          name: 'cover.png',
        })
      ).rejects.toMatchObject({ code: 'cover-revision-conflict' });
    });
    expect(result.current.savedProjects[0]?.revision).toBe(1);
    await act(async () => {
      await expect(result.current.renameProject('project-1', 'Stale title')).rejects.toMatchObject({
        code: 'revision-conflict',
      });
    });
    expect(repositoryMocks.patchProject.mock.calls[0]?.[2]).toEqual({ expectedRevision: 1 });
  });

  test('uses the remote deletion outcome when saving a cover receives 404', async () => {
    const initialMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 2);
    repositoryMocks.listProjects.mockResolvedValue([initialMeta]);
    repositoryMocks.saveProjectCover.mockRejectedValue(
      new ProjectStorageError('technical storage detail', 'project-deleted')
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => result.current.setCurrentProjectId('project-1'));

    await act(async () => {
      await expect(
        result.current.saveStoredProjectCover('project-1', {
          data: 'iVBORw0KGgo=',
          mimeType: 'image/png',
          name: 'cover.png',
        })
      ).rejects.toMatchObject({
        code: 'project-deleted',
        message: 'Questo corso è stato cancellato',
      });
    });

    expect(result.current.currentProjectId).toBeNull();
    expect(result.current.projectSyncState).toMatchObject({
      kind: 'remoteDeleted',
      projectId: 'project-1',
      wasActive: true,
    });
  });

  test('serializes revision catch-up requests so an older response cannot overwrite a newer one', async () => {
    const initialMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1);
    let resolveFirstCatchUp!: (projects: SavedProjectMeta[]) => void;
    let resolveSecondCatchUp!: (projects: SavedProjectMeta[]) => void;
    repositoryMocks.listProjects
      .mockResolvedValueOnce([initialMeta])
      .mockImplementationOnce(() => new Promise(resolve => (resolveFirstCatchUp = resolve)))
      .mockImplementationOnce(() => new Promise(resolve => (resolveSecondCatchUp = resolve)));
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    act(() => {
      revisionReconnect?.();
      revisionReconnect?.();
    });
    expect(repositoryMocks.listProjects).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveFirstCatchUp([buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2)]);
    });
    await waitFor(() => expect(repositoryMocks.listProjects).toHaveBeenCalledTimes(3));
    await act(async () => {
      resolveSecondCatchUp([buildMeta('project-1', '2026-04-02T12:00:00.000Z', 3)]);
    });

    await waitFor(() => expect(result.current.savedProjects[0]?.revision).toBe(3));
  });

  test('does not pair an older snapshot with a newer revision event', async () => {
    const initialMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1);
    const revisionTwoSnapshot = buildSnapshot('project-1', {
      learningPlan: buildTestLearningPlan([], { title: 'Revisione due' }),
    });
    const revisionThreeSnapshot = buildSnapshot('project-1', {
      learningPlan: buildTestLearningPlan([], { title: 'Revisione tre' }),
    });
    let resolveFirstLoad!: (value: { revision: number; snapshot: ProjectSnapshot }) => void;
    repositoryMocks.listProjects
      .mockResolvedValueOnce([initialMeta])
      .mockResolvedValueOnce([buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2)])
      .mockResolvedValueOnce([buildMeta('project-1', '2026-04-02T12:00:00.000Z', 3)]);
    repositoryMocks.loadProject.mockResolvedValue(revisionTwoSnapshot);
    repositoryMocks.loadProjectWithRevision
      .mockReturnValueOnce(
        new Promise(resolve => {
          resolveFirstLoad = resolve;
        })
      )
      .mockResolvedValueOnce({ revision: 3, snapshot: revisionThreeSnapshot });
    const hydrateSnapshot = vi.fn();
    const { result } = renderHook(() =>
      useProjectLibrary({ domainState: createEmptyWorkspaceDomainState(), hydrateSnapshot })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    act(() => {
      revisionListener?.({ projectId: 'project-1', revision: 2 });
    });
    await waitFor(() => expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledTimes(1));
    act(() => {
      revisionListener?.({ projectId: 'project-1', revision: 3 });
    });
    await act(async () => {
      resolveFirstLoad({ revision: 2, snapshot: revisionTwoSnapshot });
    });

    await waitFor(() => expect(hydrateSnapshot).toHaveBeenCalledWith(revisionThreeSnapshot));
    expect(hydrateSnapshot).not.toHaveBeenCalledWith(revisionTwoSnapshot);
    expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledTimes(2);
  });

  test('waits for an in-flight local write before applying a remote revision', async () => {
    let rejectPatch: ((error: Error) => void) | null = null;
    const patchPromise = new Promise<never>((_resolve, reject) => {
      rejectPatch = reject;
    });
    const hydrateSnapshot = vi.fn();
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
    ]);
    repositoryMocks.patchProject.mockReturnValue(patchPromise);
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 2,
      snapshot: buildSnapshot('project-1', { updatedAt: '2026-04-02T11:00:00.000Z' }),
    });
    const { result } = renderHook(() =>
      useProjectLibrary({ domainState: createEmptyWorkspaceDomainState(), hydrateSnapshot })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let localWrite!: Promise<boolean>;
    act(() => {
      localWrite = result.current.patchSectionLessonContent('lesson-1', { content: 'locale' });
    });
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2),
    ]);
    await act(async () => {
      revisionListener?.({ projectId: 'project-1', revision: 2 });
      await Promise.resolve();
    });

    expect(repositoryMocks.loadProjectWithRevision).not.toHaveBeenCalled();
    expect(hydrateSnapshot).not.toHaveBeenCalled();

    await act(async () => {
      rejectPatch?.(new Error('revision conflict'));
      await localWrite;
    });
    await waitFor(() => expect(hydrateSnapshot).toHaveBeenCalledTimes(1));
  });

  test('applies a newer remote revision after a successful local write settles', async () => {
    vi.useFakeTimers();
    let resolvePatch!: (meta: SavedProjectMeta) => void;
    const patchPromise = new Promise<SavedProjectMeta>(resolve => {
      resolvePatch = resolve;
    });
    const hydrateSnapshot = vi.fn();
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
    ]);
    repositoryMocks.patchProject.mockReturnValue(patchPromise);
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 3,
      snapshot: buildSnapshot('project-1', { updatedAt: '2026-04-02T12:00:00.000Z' }),
    });

    const { result } = renderHook(() =>
      useProjectLibrary({ domainState: createEmptyWorkspaceDomainState(), hydrateSnapshot })
    );
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let localWrite!: Promise<boolean>;
    act(() => {
      localWrite = result.current.patchSectionLessonContent('lesson-1', { content: 'locale' });
    });
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T12:00:00.000Z', 3),
    ]);
    await act(async () => {
      revisionListener?.({ projectId: 'project-1', revision: 3 });
      await Promise.resolve();
    });
    expect(repositoryMocks.loadProjectWithRevision).not.toHaveBeenCalled();

    await act(async () => {
      resolvePatch(buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2));
      await localWrite;
      await vi.runOnlyPendingTimersAsync();
    });

    expect(hydrateSnapshot).toHaveBeenCalledTimes(1);
    expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledWith('project-1', {
      waitForSourcePreparation: false,
    });
  });

  test('catches up generated lesson content after stale navigation is atomically rebased', async () => {
    let resolveNavigationPatch!: (meta: SavedProjectMeta) => void;
    const navigationPatch = new Promise<SavedProjectMeta>(resolve => {
      resolveNavigationPatch = resolve;
    });
    const initialMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1);
    const plannedState: WorkspaceDomainState = {
      ...createEmptyWorkspaceDomainState(),
      activeSectionId: 'lesson-a',
      learningPlan: buildTestLearningPlan([
        buildTestLesson({ content: '# Lezione A', id: 'lesson-a' }),
        buildTestLesson({ id: 'lesson-b' }),
      ]),
    };
    const initialSnapshot = buildSnapshot('project-1', {
      ...plannedState,
      state: AppState.READING,
    });
    const generatedSnapshot = buildSnapshot('project-1', {
      ...plannedState,
      learningPlan: buildTestLearningPlan([
        buildTestLesson({ content: '# Lezione A', id: 'lesson-a' }),
        buildTestLesson({ content: '# Lezione B generata', id: 'lesson-b' }),
      ]),
    });
    const hydrateSnapshot = vi.fn();
    repositoryMocks.listProjects.mockResolvedValueOnce([initialMeta]);
    repositoryMocks.patchProject.mockReturnValue(navigationPatch);
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 3,
      snapshot: generatedSnapshot,
    });
    const { result } = renderHook(() =>
      useProjectLibrary({ domainState: plannedState, hydrateSnapshot })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.completeProjectHydration({ revision: 1, snapshot: initialSnapshot });
    });

    let navigationWrite!: Promise<SavedProjectMeta | null>;
    act(() => {
      navigationWrite = result.current.patchCurrentProject({
        activeSectionId: 'lesson-a',
        state: AppState.READING,
      });
    });
    await waitFor(() => expect(repositoryMocks.patchProject).toHaveBeenCalledTimes(1));
    expect(repositoryMocks.patchProject).toHaveBeenCalledWith(
      'project-1',
      expect.objectContaining({ activeSectionId: 'lesson-a', state: AppState.READING }),
      {
        expectedRevision: 1,
        rebaseMode: PROJECT_PATCH_REBASE_MODE.navigation,
      }
    );

    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2),
    ]);
    await act(async () => {
      revisionListener?.({ projectId: 'project-1', revision: 2 });
      await Promise.resolve();
    });
    expect(repositoryMocks.loadProjectWithRevision).not.toHaveBeenCalled();

    await act(async () => {
      resolveNavigationPatch(buildMeta('project-1', '2026-04-02T12:00:00.000Z', 3));
      await navigationWrite;
    });

    expect(repositoryMocks.loadProjectWithRevision).toHaveBeenCalledWith('project-1');
    expect(hydrateSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        activeSectionId: 'lesson-a',
        learningPlan: expect.objectContaining({
          modules: expect.arrayContaining([
            expect.objectContaining({
              children: expect.arrayContaining([
                expect.objectContaining({ content: '# Lezione B generata', id: 'lesson-b' }),
              ]),
            }),
          ]),
        }),
      })
    );
    expect(result.current.storageError).toBeNull();
  });

  test('serializes concurrent local writes against successive server revisions', async () => {
    vi.useFakeTimers();
    const patchResolvers: Array<(meta: SavedProjectMeta) => void> = [];
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
    ]);
    repositoryMocks.patchProject.mockImplementation(
      () =>
        new Promise<SavedProjectMeta>(resolve => {
          patchResolvers.push(resolve);
        })
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let firstWrite!: Promise<boolean>;
    let secondWrite!: Promise<boolean>;
    act(() => {
      firstWrite = result.current.patchSectionLessonContent('lesson-1', { content: 'prima' });
      secondWrite = result.current.patchSectionLessonContent('lesson-2', { content: 'seconda' });
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(repositoryMocks.patchProject).toHaveBeenCalledTimes(1);
    expect(repositoryMocks.patchProject.mock.calls[0]?.[2]).toEqual({ expectedRevision: 1 });

    await act(async () => {
      patchResolvers[0]?.(buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(repositoryMocks.patchProject).toHaveBeenCalledTimes(2);
    expect(repositoryMocks.patchProject.mock.calls[1]?.[2]).toEqual({ expectedRevision: 2 });

    await act(async () => {
      patchResolvers[1]?.(buildMeta('project-1', '2026-04-02T12:00:00.000Z', 3));
      await Promise.all([firstWrite, secondWrite]);
      await vi.runOnlyPendingTimersAsync();
    });
    expect(await firstWrite).toBe(true);
    expect(await secondWrite).toBe(true);
  });

  test('reads patchCurrentProject revisions only when each queued write starts', async () => {
    vi.useFakeTimers();
    const patchResolvers: Array<(meta: SavedProjectMeta) => void> = [];
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
    ]);
    repositoryMocks.patchProject.mockImplementation(
      () =>
        new Promise<SavedProjectMeta>(resolve => {
          patchResolvers.push(resolve);
        })
    );
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let firstWrite!: Promise<SavedProjectMeta | null>;
    let secondWrite!: Promise<SavedProjectMeta | null>;
    act(() => {
      firstWrite = result.current.patchCurrentProject({ title: 'Prima patch' });
      secondWrite = result.current.patchCurrentProject({ title: 'Seconda patch' });
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(repositoryMocks.patchProject).toHaveBeenCalledTimes(1);
    expect(repositoryMocks.patchProject.mock.calls[0]?.[2]).toEqual({ expectedRevision: 1 });

    await act(async () => {
      patchResolvers[0]?.(buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(repositoryMocks.patchProject).toHaveBeenCalledTimes(2);
    expect(repositoryMocks.patchProject.mock.calls[1]?.[2]).toEqual({ expectedRevision: 2 });

    await act(async () => {
      patchResolvers[1]?.(buildMeta('project-1', '2026-04-02T12:00:00.000Z', 3));
      await Promise.all([firstWrite, secondWrite]);
      await vi.runOnlyPendingTimersAsync();
    });
    expect(await firstWrite).toMatchObject({ revision: 2 });
    expect(await secondWrite).toMatchObject({ revision: 3 });
  });

  test('does not let a write for another project block an active project refresh', async () => {
    const initialMeta = buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1);
    const otherMeta = buildMeta('project-2', '2026-04-02T10:00:00.000Z', 1);
    const remoteSnapshot = buildSnapshot('project-1', {
      learningPlan: buildTestLearningPlan([], { title: 'Aggiornato altrove' }),
    });
    let resolveOtherWrite!: (meta: SavedProjectMeta) => void;
    repositoryMocks.listProjects.mockResolvedValue([initialMeta, otherMeta]);
    repositoryMocks.patchProject.mockImplementation((projectId: string) =>
      projectId === 'project-2'
        ? new Promise<SavedProjectMeta>(resolve => {
            resolveOtherWrite = resolve;
          })
        : Promise.resolve(buildMeta(projectId, '2026-04-02T11:00:00.000Z', 2))
    );
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 2,
      snapshot: remoteSnapshot,
    });
    const hydrateSnapshot = vi.fn();
    const { result } = renderHook(() =>
      useProjectLibrary({ domainState: createEmptyWorkspaceDomainState(), hydrateSnapshot })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let otherWrite!: Promise<SavedProjectMeta>;
    act(() => {
      otherWrite = result.current.renameProject('project-2', 'Altro corso');
    });
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2),
      otherMeta,
    ]);
    await act(async () => {
      revisionListener?.({ projectId: 'project-1', revision: 2 });
    });

    await waitFor(() => expect(hydrateSnapshot).toHaveBeenCalledWith(remoteSnapshot));
    resolveOtherWrite({ ...otherMeta, title: 'Altro corso', revision: 2 });
    await otherWrite;
  });

  test('reloads when local state changes while a patch is in flight', async () => {
    vi.useFakeTimers();
    const initialState = createEmptyWorkspaceDomainState();
    const changedState: WorkspaceDomainState = {
      ...initialState,
      learningPlan: buildTestLearningPlan([], { title: 'Modifica non inclusa nella patch' }),
    };
    let resolvePatch!: (meta: SavedProjectMeta) => void;
    repositoryMocks.listProjects.mockResolvedValue([
      {
        ...buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
        hasSourceFile: false,
      },
    ]);
    repositoryMocks.patchProject.mockReturnValue(
      new Promise<SavedProjectMeta>(resolve => {
        resolvePatch = resolve;
      })
    );
    const { result, rerender } = renderHook(
      ({ domainState }) => useProjectLibrary({ domainState, hydrateSnapshot: vi.fn() }),
      { initialProps: { domainState: initialState } }
    );
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let patch!: Promise<boolean>;
    act(() => {
      patch = result.current.patchSectionAnnotations('lesson-1', []);
    });
    await act(async () => {
      await Promise.resolve();
    });
    rerender({ domainState: changedState });
    await act(async () => {
      resolvePatch({
        ...buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2),
        hasSourceFile: false,
      });
      await patch;
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
      await vi.runOnlyPendingTimersAsync();
    });

    expect(repositoryMocks.saveProject).toHaveBeenCalledTimes(1);
    expect(repositoryMocks.saveProject.mock.calls[0]?.[0]).toMatchObject({
      learningPlan: { title: 'Modifica non inclusa nella patch' },
    });
  });

  test('builds lesson notes from the snapshot read inside the project write queue', async () => {
    const existingAnnotation = {
      anchor: { kind: 'lesson' as const },
      createdAt: '2026-04-02T10:00:00.000Z',
      id: 'existing-note',
      note: 'Nota concorrente',
      updatedAt: '2026-04-02T10:00:00.000Z',
    };
    const staleSnapshot = buildSnapshot('project-1', {
      learningPlan: buildTestLearningPlan([buildTestLesson({ id: 'lesson-1', annotations: [] })]),
    });
    const currentSnapshot = buildSnapshot('project-1', {
      learningPlan: buildTestLearningPlan([
        buildTestLesson({ id: 'lesson-1', annotations: [existingAnnotation] }),
      ]),
    });
    let resolveFirstWrite!: (meta: SavedProjectMeta) => void;
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
    ]);
    repositoryMocks.loadProject.mockResolvedValue(staleSnapshot);
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 2,
      snapshot: currentSnapshot,
    });
    repositoryMocks.patchProject
      .mockReturnValueOnce(
        new Promise<SavedProjectMeta>(resolve => {
          resolveFirstWrite = resolve;
        })
      )
      .mockResolvedValueOnce(buildMeta('project-1', '2026-04-02T12:00:00.000Z', 3));
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let firstWrite!: Promise<boolean>;
    let noteWrite!: Promise<{ annotationId?: string; error?: string; saved: boolean }>;
    act(() => {
      firstWrite = result.current.patchSectionLessonContent('lesson-2', { content: 'Prima' });
      noteWrite = result.current.saveLessonArtifactNote({
        lessonId: 'lesson-1',
        note: 'Nuova nota',
        projectId: 'project-1',
      });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(repositoryMocks.loadProjectWithRevision).not.toHaveBeenCalled();

    await act(async () => {
      resolveFirstWrite(buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2));
      await Promise.all([firstWrite, noteWrite]);
    });

    expect(await noteWrite).toMatchObject({ saved: true });
    expect(repositoryMocks.patchProject.mock.calls[1]?.[1]).toMatchObject({
      section: {
        sectionId: 'lesson-1',
        annotations: [existingAnnotation, expect.objectContaining({ note: 'Nuova nota' })],
      },
    });
    expect(repositoryMocks.patchProject.mock.calls[1]?.[2]).toEqual({ expectedRevision: 2 });
  });

  test('treats a project deleted before a queued lesson note read as remotely deleted', async () => {
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
    ]);
    repositoryMocks.loadProjectWithRevision.mockResolvedValue(null);
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let noteResult!: Awaited<ReturnType<typeof result.current.saveLessonArtifactNote>>;
    await act(async () => {
      noteResult = await result.current.saveLessonArtifactNote({
        lessonId: 'lesson-1',
        note: 'Nota tardiva',
        projectId: 'project-1',
      });
    });

    expect(noteResult).toEqual({ saved: false, error: 'Questo corso è stato cancellato' });
    expect(repositoryMocks.patchProject).not.toHaveBeenCalled();
    expect(result.current.currentProjectId).toBeNull();
    expect(result.current.projectSyncState).toMatchObject({
      kind: 'remoteDeleted',
      projectId: 'project-1',
      wasActive: true,
    });
  });

  test('retries the full dirty snapshot when one queued local patch fails', async () => {
    vi.useFakeTimers();
    const baseState = createEmptyWorkspaceDomainState();
    const dirtyState: WorkspaceDomainState = {
      ...baseState,
      learningPlan: buildTestLearningPlan([], { title: 'Stato locale completo' }),
    };
    repositoryMocks.listProjects.mockResolvedValue([
      {
        ...buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
        hasSourceFile: false,
      },
    ]);
    repositoryMocks.patchProject
      .mockRejectedValueOnce(new Error('prima patch non salvata'))
      .mockResolvedValueOnce({
        ...buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2),
        hasSourceFile: false,
      });
    repositoryMocks.saveProject.mockResolvedValue({
      meta: buildMeta('project-1', '2026-04-02T12:00:00.000Z', 3),
      snapshot: buildSnapshot('project-1', {
        learningPlan: dirtyState.learningPlan,
        updatedAt: '2026-04-02T12:00:00.000Z',
      }),
    });
    const { result, rerender } = renderHook(
      ({ domainState }: { domainState: WorkspaceDomainState }) =>
        useProjectLibrary({ domainState, hydrateSnapshot: vi.fn() }),
      { initialProps: { domainState: baseState } }
    );
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let failedWrite!: Promise<boolean>;
    let successfulWrite!: Promise<boolean>;
    act(() => {
      failedWrite = result.current.patchSectionLessonContent('lesson-1', { content: 'prima' });
      successfulWrite = result.current.patchSectionLessonContent('lesson-2', {
        content: 'seconda',
      });
      rerender({ domainState: dirtyState });
    });
    await act(async () => {
      await Promise.all([failedWrite, successfulWrite]);
    });

    expect(await failedWrite).toBe(false);
    expect(await successfulWrite).toBe(true);
    expect(result.current.storageError).toBe('Operazione non riuscita. Riprova.');
    expect(repositoryMocks.saveProject).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(400);
      await vi.runOnlyPendingTimersAsync();
    });

    expect(repositoryMocks.saveProject).toHaveBeenCalledTimes(1);
    expect(repositoryMocks.saveProject.mock.calls[0]?.[0]).toMatchObject({
      learningPlan: { title: 'Stato locale completo' },
    });
    expect(result.current.storageError).toBeNull();
  });

  test('replaces a saved generated visual while preserving its original id', async () => {
    const visualOne = {
      id: 'visual-1',
      title: 'mappa_vecchia',
      kind: 'svg' as const,
      code: '<svg data-old="true"></svg>',
      createdAt: '2026-05-01T10:00:00.000Z',
    };
    const visualTwo = {
      id: 'visual-2',
      title: 'mappa_intoccata',
      kind: 'html' as const,
      code: '<div>Intatta</div>',
      createdAt: '2026-05-01T11:00:00.000Z',
    };
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 1,
      snapshot: buildSnapshot('project-1', {
        learningPlan: buildTestLearningPlan([
          buildTestLesson({
            contentBlocks: [
              { markdown: 'Contenuto della lezione.', type: 'markdown' },
              { slotId: 'lesson-slot-1', type: 'generated-visual', visualId: visualOne.id },
            ],
            id: 'lesson-1',
            generatedVisuals: [visualOne, visualTwo],
          }),
          buildTestLesson({
            id: 'lesson-2',
            generatedVisuals: [
              {
                id: 'visual-other',
                title: 'altra_lezione',
                kind: 'svg',
                code: '<svg data-other="true"></svg>',
                createdAt: '2026-05-01T12:00:00.000Z',
              },
            ],
          }),
        ]),
      }),
    });
    repositoryMocks.patchProject.mockResolvedValue(
      buildMeta('project-1', '2026-05-02T10:00:00.000Z')
    );

    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));

    await act(async () => {
      await result.current.replaceLessonGeneratedVisual({
        artifactId: 'project-1:lesson-1:generated-visual:visual-1',
        lessonId: 'lesson-1',
        projectId: 'project-1',
        visual: {
          createdAt: '2026-05-02T10:00:00.000Z',
          id: 'visual-draft-9',
          render: { code: '<svg data-new="true"></svg>', kind: 'svg' },
          slotId: 'artifact-draft',
          title: 'mappa_nuova',
        },
      });
    });

    expect(repositoryMocks.patchProject).toHaveBeenCalledWith(
      'project-1',
      expect.objectContaining({
        section: {
          sectionId: 'lesson-1',
          generatedVisuals: [
            expect.objectContaining({
              id: 'visual-1',
              title: 'mappa_nuova',
              render: { code: '<svg data-new="true"></svg>', kind: 'svg' },
              slotId: 'lesson-slot-1',
            }),
            visualTwo,
          ],
        },
      }),
      { expectedRevision: 1 }
    );
  });

  test('builds visual replacement arrays from the snapshot read inside the write queue', async () => {
    const visualOne = {
      id: 'visual-1',
      title: 'mappa_vecchia',
      kind: 'svg' as const,
      code: '<svg data-old="true"></svg>',
      createdAt: '2026-05-01T10:00:00.000Z',
    };
    const concurrentVisual = {
      id: 'visual-2',
      title: 'aggiunta_concorrente',
      kind: 'html' as const,
      code: '<div>Nuovo</div>',
      createdAt: '2026-05-01T11:00:00.000Z',
    };
    const staleSnapshot = buildSnapshot('project-1', {
      learningPlan: buildTestLearningPlan([
        buildTestLesson({ id: 'lesson-1', generatedVisuals: [visualOne] }),
      ]),
    });
    const currentSnapshot = buildSnapshot('project-1', {
      learningPlan: buildTestLearningPlan([
        buildTestLesson({
          id: 'lesson-1',
          generatedVisuals: [visualOne, concurrentVisual],
        }),
      ]),
    });
    let resolveFirstWrite!: (meta: SavedProjectMeta) => void;
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
    ]);
    repositoryMocks.loadProject.mockResolvedValue(staleSnapshot);
    repositoryMocks.loadProjectWithRevision.mockResolvedValue({
      revision: 2,
      snapshot: currentSnapshot,
    });
    repositoryMocks.patchProject
      .mockReturnValueOnce(
        new Promise<SavedProjectMeta>(resolve => {
          resolveFirstWrite = resolve;
        })
      )
      .mockResolvedValueOnce(buildMeta('project-1', '2026-04-02T12:00:00.000Z', 3));
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let firstWrite!: Promise<boolean>;
    let replacement!: Promise<{ error?: string; replaced: boolean }>;
    act(() => {
      firstWrite = result.current.patchSectionLessonContent('lesson-2', { content: 'Prima' });
      replacement = result.current.replaceLessonGeneratedVisual({
        artifactId: 'project-1:lesson-1:generated-visual:visual-1',
        lessonId: 'lesson-1',
        projectId: 'project-1',
        visual: {
          ...visualOne,
          id: 'draft-id',
          title: 'mappa_nuova',
          code: '<svg data-new="true"></svg>',
        },
      });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(repositoryMocks.loadProjectWithRevision).not.toHaveBeenCalled();

    await act(async () => {
      resolveFirstWrite(buildMeta('project-1', '2026-04-02T11:00:00.000Z', 2));
      await Promise.all([firstWrite, replacement]);
    });

    expect(await replacement).toEqual({ replaced: true });
    expect(repositoryMocks.patchProject.mock.calls[1]?.[1]).toMatchObject({
      section: {
        sectionId: 'lesson-1',
        generatedVisuals: [
          expect.objectContaining({ id: 'visual-1', title: 'mappa_nuova' }),
          concurrentVisual,
        ],
      },
    });
    expect(repositoryMocks.patchProject.mock.calls[1]?.[2]).toEqual({ expectedRevision: 2 });
  });

  test('treats a project deleted before a queued visual replacement read as remotely deleted', async () => {
    repositoryMocks.listProjects.mockResolvedValue([
      buildMeta('project-1', '2026-04-02T10:00:00.000Z', 1),
    ]);
    repositoryMocks.loadProjectWithRevision.mockResolvedValue(null);
    const { result } = renderHook(() =>
      useProjectLibrary({
        domainState: createEmptyWorkspaceDomainState(),
        hydrateSnapshot: vi.fn(),
      })
    );
    await waitFor(() => expect(result.current.isLibraryLoading).toBe(false));
    act(() => {
      result.current.setCurrentProjectId('project-1');
      result.current.setProjectHydrated(true);
    });

    let replacementResult!: Awaited<ReturnType<typeof result.current.replaceLessonGeneratedVisual>>;
    await act(async () => {
      replacementResult = await result.current.replaceLessonGeneratedVisual({
        artifactId: 'project-1:lesson-1:generated-visual:visual-1',
        lessonId: 'lesson-1',
        projectId: 'project-1',
        visual: {
          id: 'visual-draft',
          title: 'mappa_nuova',
          kind: 'svg',
          code: '<svg></svg>',
          createdAt: '2026-05-02T10:00:00.000Z',
        },
      });
    });

    expect(replacementResult).toEqual({
      replaced: false,
      error: 'Questo corso è stato cancellato',
    });
    expect(repositoryMocks.patchProject).not.toHaveBeenCalled();
    expect(result.current.currentProjectId).toBeNull();
    expect(result.current.projectSyncState).toMatchObject({
      kind: 'remoteDeleted',
      projectId: 'project-1',
      wasActive: true,
    });
  });
});
