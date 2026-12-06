// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ProjectStorageError } from '../../../services/projects/repository/projectRepository.ts';
import { normalizeStoredProject } from '../../../services/projects/repository/projectSnapshot.ts';
import type { SavedProjectMeta } from '../../../types.ts';

const ensureProjectCoverMock = vi.hoisted(() => vi.fn());

vi.mock('../../../services/projects/assets/courseCover.ts', () => ({
  ensureProjectCover: ensureProjectCoverMock,
}));

const {
  resolveSourceLibraryItemFile,
  useCourseCoverImages,
  useFavoriteProjectIds,
  useSourceLibrary,
} = await import('../../../components/newHome/newHomeData.ts');

const buildProject = (index: number): SavedProjectMeta => ({
  id: `project-${index}`,
  title: `Project ${index}`,
  sourceKind: 'document',
  createdAt: '2026-07-15T10:00:00.000Z',
  updatedAt: '2026-07-15T10:00:00.000Z',
  lastOpenedAt: '2026-07-15T10:00:00.000Z',
  lessonCount: 1,
  completedCount: 0,
  exerciseCount: 0,
  completedExercises: 0,
  hasSourceFile: true,
  coverLabel: 'Source.pdf',
});

describe('new home course covers', () => {
  beforeEach(() => {
    ensureProjectCoverMock.mockReset();
  });

  test('stops starting queued covers after Home unmounts', async () => {
    let finishCover!: (url: string) => void;
    const pending = new Promise<string>(resolve => {
      finishCover = resolve;
    });
    ensureProjectCoverMock.mockReturnValue(pending);
    const projects = Array.from({ length: 8 }, (_, index) => buildProject(index));
    const { unmount } = renderHook(() =>
      useCourseCoverImages({
        projects,
        loadProjectCover: vi.fn(),
        saveProjectCover: vi.fn(),
      })
    );
    expect(ensureProjectCoverMock).toHaveBeenCalledTimes(3);
    unmount();
    await act(async () => finishCover('data:image/webp;base64,cover'));
    expect(ensureProjectCoverMock).toHaveBeenCalledTimes(3);
  });

  test('queues a cover for every course, including courses beyond the first twelve', async () => {
    const projects = Array.from({ length: 14 }, (_, index) => buildProject(index));
    const loadProjectCover = vi.fn();
    const saveProjectCover = vi.fn();
    ensureProjectCoverMock.mockImplementation(
      async ({ projectId }: { projectId: string }) => `data:image/webp;base64,${projectId}`
    );

    const { result } = renderHook(() =>
      useCourseCoverImages({
        loadProjectCover,
        projects,
        saveProjectCover,
      })
    );

    await waitFor(() => expect(ensureProjectCoverMock).toHaveBeenCalledTimes(projects.length));
    await waitFor(() => expect(Object.keys(result.current)).toHaveLength(projects.length));
  });

  test('runs at most three cover jobs concurrently', async () => {
    const projects = Array.from({ length: 8 }, (_, index) => buildProject(index));
    const loadProjectCover = vi.fn();
    const saveProjectCover = vi.fn();
    const pendingResolutions: Array<() => void> = [];
    let activeJobs = 0;
    let maxActiveJobs = 0;
    ensureProjectCoverMock.mockImplementation(
      ({ projectId }: { projectId: string }) =>
        new Promise<string>(resolve => {
          activeJobs += 1;
          maxActiveJobs = Math.max(maxActiveJobs, activeJobs);
          pendingResolutions.push(() => {
            activeJobs -= 1;
            resolve(`data:image/webp;base64,${projectId}`);
          });
        })
    );

    renderHook(() =>
      useCourseCoverImages({
        loadProjectCover,
        projects,
        saveProjectCover,
      })
    );
    await waitFor(() => expect(ensureProjectCoverMock).toHaveBeenCalledTimes(3));

    while (ensureProjectCoverMock.mock.calls.length < projects.length) {
      pendingResolutions.shift()?.();
      await waitFor(() => expect(pendingResolutions.length).toBeGreaterThan(0));
    }
    pendingResolutions.splice(0).forEach(resolve => {
      resolve();
    });

    expect(maxActiveJobs).toBe(3);
  });
});

describe('new home favorites', () => {
  test.each([
    false,
    true,
  ])('reports failed favorite writes and keeps persisted state (%s)', async isFavorite => {
    const projects = [{ ...buildProject(1), isFavorite }];
    const notify = vi.fn();
    const setProjectFavorite = vi.fn().mockRejectedValue(new Error('private storage detail'));
    const { result } = renderHook(() =>
      useFavoriteProjectIds(projects, setProjectFavorite, notify)
    );
    await act(async () => result.current.toggleFavoriteProject('project-1'));
    expect(setProjectFavorite).toHaveBeenCalledWith('project-1', !isFavorite);
    expect(result.current.favoriteIds).toEqual(isFavorite ? ['project-1'] : []);
    expect(notify).toHaveBeenCalledExactlyOnceWith('Modifica dei preferiti non riuscita. Riprova.');
  });

  test.each([
    {
      error: new TypeError('private network detail'),
      diagnostic: { errorType: 'TypeError', code: 'unknown', httpStatus: undefined },
    },
    {
      error: new ProjectStorageError('private repository detail', 'persistence-failed', {
        status: 503,
      }),
      diagnostic: {
        errorType: 'ProjectStorageError',
        code: 'persistence-failed',
        httpStatus: 503,
      },
    },
  ])('retains sanitized favorite-write diagnostics ($diagnostic.errorType)', async ({
    error,
    diagnostic,
  }) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const notify = vi.fn();
    const setProjectFavorite = vi.fn().mockRejectedValue(error);
    try {
      const { result } = renderHook(() =>
        useFavoriteProjectIds([buildProject(1)], setProjectFavorite, notify)
      );
      await act(async () => result.current.toggleFavoriteProject('project-1'));
      expect(log).toHaveBeenCalledExactlyOnceWith(
        '[Nous][Library] Favorite update failed.',
        diagnostic
      );
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        'Modifica dei preferiti non riuscita. Riprova.'
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('private');
    } finally {
      log.mockRestore();
    }
  });

  test.each([
    'success',
    'failure',
  ] as const)('coalesces pending favorite clicks and permits retry after %s', async outcome => {
    let resolveWrite!: () => void;
    let rejectWrite!: (error: Error) => void;
    const pending = new Promise<void>((resolve, reject) => {
      resolveWrite = resolve;
      rejectWrite = reject;
    });
    const setProjectFavorite = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(undefined);
    const notify = vi.fn();
    const projects = [buildProject(1), buildProject(2)];
    const { result, rerender } = renderHook(
      ({ projects }) => useFavoriteProjectIds(projects, setProjectFavorite, notify),
      { initialProps: { projects } }
    );
    act(() => {
      result.current.toggleFavoriteProject('project-1');
      result.current.toggleFavoriteProject('project-1');
    });
    rerender({ projects: [...projects] });
    act(() => result.current.toggleFavoriteProject('project-1'));
    expect(setProjectFavorite).toHaveBeenCalledTimes(1);
    await act(async () => result.current.toggleFavoriteProject('project-2'));
    expect(setProjectFavorite).toHaveBeenCalledTimes(2);
    await act(async () => {
      if (outcome === 'success') resolveWrite();
      else rejectWrite(new TypeError('private network detail'));
    });
    expect(notify).toHaveBeenCalledTimes(outcome === 'success' ? 0 : 1);
    await act(async () => result.current.toggleFavoriteProject('project-1'));
    expect(setProjectFavorite).toHaveBeenCalledTimes(3);
  });

  test('leaves remote-deletion feedback to the existing app notification', async () => {
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});
    const projects = [buildProject(1)];
    const notify = vi.fn();
    const setProjectFavorite = vi
      .fn()
      .mockRejectedValue(new ProjectStorageError('deleted', 'project-deleted'));
    const { result } = renderHook(() =>
      useFavoriteProjectIds(projects, setProjectFavorite, notify)
    );
    await act(async () => result.current.toggleFavoriteProject('project-1'));
    expect(notify).not.toHaveBeenCalled();
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith('[Nous][Library] Favorite update failed.', {
      errorType: 'ProjectStorageError',
      code: 'project-deleted',
      httpStatus: undefined,
    });
    diagnostic.mockRestore();
    expect(result.current.favoriteIds).toEqual([]);
  });

  test('uses backend metadata as the source of truth and persists toggles', async () => {
    const setProjectFavorite = vi.fn().mockResolvedValue({});
    const project = { ...buildProject(1), isFavorite: true };
    const { result, rerender } = renderHook(
      ({ projects }) => useFavoriteProjectIds(projects, setProjectFavorite),
      { initialProps: { projects: [project] } }
    );
    await waitFor(() => expect(result.current.favoriteIds).toEqual(['project-1']));

    act(() => result.current.toggleFavoriteProject('project-1'));
    expect(result.current.favoriteIds).toEqual(['project-1']);
    expect(setProjectFavorite).toHaveBeenCalledWith('project-1', false);

    rerender({ projects: [{ ...project, isFavorite: false }] });
    await waitFor(() => expect(result.current.favoriteIds).toEqual([]));
  });
});

describe('new home source library', () => {
  test.each([
    {
      error: new TypeError('private network detail'),
      diagnostic: { errorType: 'TypeError', code: 'unknown', httpStatus: undefined },
    },
    {
      error: new ProjectStorageError('private storage detail', 'persistence-failed', {
        status: 503,
      }),
      diagnostic: { errorType: 'ProjectStorageError', code: 'persistence-failed', httpStatus: 503 },
    },
  ])('records sanitized source-load diagnostics ($diagnostic.errorType)', async ({
    error,
    diagnostic,
  }) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const projects = [buildProject(1)];
    const loadProjectsById = vi.fn().mockRejectedValue(error);
    try {
      const { result } = renderHook(() =>
        useSourceLibrary({ enabled: true, projects, loadProjectsById })
      );
      await waitFor(() => expect(result.current.hasLoadError).toBe(true));
      expect(log).toHaveBeenCalledExactlyOnceWith(
        '[Nous][Library] Source load failed.',
        diagnostic
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('private');
    } finally {
      log.mockRestore();
    }
  });

  test('drops previous source files when the first refreshed batch fails after source replacement', async () => {
    const project = buildProject(1);
    const snapshot = {
      id: project.id,
      source: {
        kind: 'archive',
        name: 'original.zip',
        file: { data: 'emlw', name: 'original.zip', mimeType: 'application/zip' },
      },
    };
    let failReload!: (error: Error) => void;
    const loadProjectsById = vi
      .fn()
      .mockResolvedValueOnce([snapshot])
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          failReload = reject;
        })
      );
    const { result, rerender } = renderHook(
      ({ projects }) => useSourceLibrary({ enabled: true, loadProjectsById, projects }),
      { initialProps: { projects: [project] } }
    );
    await waitFor(() => expect(result.current.items[0]?.file.name).toBe('original.zip'));
    rerender({ projects: [{ ...project, revision: 2, coverLabel: 'replacement.zip' }] });
    await waitFor(() => expect(result.current.isLoading).toBe(true));
    expect(result.current.items[0]?.file.name).toBe('original.zip');
    await act(async () => failReload(new Error('snapshot unavailable')));
    await waitFor(() => expect(result.current.hasLoadError).toBe(true));
    expect(result.current.items).toEqual([]);
    expect(result.current.isLoading).toBe(false);
  });

  test.each([
    false,
    true,
  ])('clears failed source loads while inactive (empty library: %s)', async emptyLibrary => {
    const projects = [buildProject(1)];
    const loadProjectsById = vi
      .fn()
      .mockRejectedValueOnce(new Error('snapshot unavailable'))
      .mockResolvedValueOnce([]);
    const { result, rerender } = renderHook(
      ({ enabled, projects }) => useSourceLibrary({ enabled, loadProjectsById, projects }),
      { initialProps: { enabled: true, projects } }
    );
    await waitFor(() => expect(result.current.hasLoadError).toBe(true));
    rerender({ enabled: false, projects: emptyLibrary ? [] : projects });
    await act(async () => {});
    expect(result.current.hasLoadError).toBe(false);
    const newProjects = [buildProject(2)];
    rerender({ enabled: false, projects: newProjects });
    expect(result.current.hasLoadError).toBe(false);
    expect(loadProjectsById).toHaveBeenCalledTimes(1);
    rerender({ enabled: true, projects: newProjects });
    await waitFor(() => expect(loadProjectsById).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.hasLoadError).toBe(false);
  });

  test('removes deleted courses before reload and drops unverified sources after failure', async () => {
    const projects = [buildProject(1), buildProject(2)];
    const snapshots = projects.map(project => ({
      id: project.id,
      source: {
        kind: 'archive',
        name: `${project.id}.zip`,
        file: { data: 'emlw', name: `${project.id}.zip`, mimeType: 'application/zip' },
      },
    }));
    let failReload!: (error: Error) => void;
    const loadProjectsById = vi
      .fn()
      .mockResolvedValueOnce(snapshots)
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          failReload = reject;
        })
      );
    const { result, rerender } = renderHook(
      ({ enabled, projects }) => useSourceLibrary({ enabled, loadProjectsById, projects }),
      { initialProps: { enabled: true, projects } }
    );
    await waitFor(() => expect(result.current.items).toHaveLength(2));
    rerender({ enabled: false, projects: [projects[1]] });
    expect(result.current.items.map(item => item.projectId)).toEqual(['project-2']);
    rerender({ enabled: true, projects: [projects[1]] });
    await waitFor(() => expect(result.current.isLoading).toBe(true));
    await act(async () => failReload(new Error('snapshot unavailable')));
    await waitFor(() => expect(result.current.hasLoadError).toBe(true));
    expect(result.current.isLoading).toBe(false);
    expect(result.current.items).toEqual([]);
  });

  test('retains a successful batch and exposes failure when the next batch rejects', async () => {
    const projects = Array.from({ length: 5 }, (_, index) => buildProject(index));
    let failBatch!: (error: Error) => void;
    const loadProjectsById = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: projects[0].id,
          source: {
            kind: 'archive',
            name: 'src.zip',
            file: { data: 'emlw', name: 'src.zip', mimeType: 'application/zip' },
          },
        },
      ])
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          failBatch = reject;
        })
      );
    const { result } = renderHook(() =>
      useSourceLibrary({ enabled: true, loadProjectsById, projects })
    );
    await waitFor(() => expect(result.current.items).toHaveLength(1));
    expect(result.current.isLoading).toBe(true);
    await act(async () => failBatch(new Error('private snapshot detail')));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.items[0]?.file.name).toBe('src.zip');
    expect(result.current.hasLoadError).toBe(true);
  });

  test('includes the original ZIP for existing codebase courses', async () => {
    const project = { ...buildProject(1), sourceKind: 'codebase' as const };
    const loadProjectsById = vi.fn().mockResolvedValue([
      {
        id: project.id,
        source: {
          file: { data: '', mimeType: 'application/zip', name: 'src.zip' },
          index: { entries: [] },
          kind: 'archive',
          name: 'src.zip',
          ref: {
            byteSize: 1024,
            hash: 'archive-hash',
            id: 'source-archive',
            mimeType: 'application/zip',
            name: 'src.zip',
            objectPath: 'sources/src.zip',
          },
        },
      },
    ]);

    const { result } = renderHook(() =>
      useSourceLibrary({ enabled: true, loadProjectsById, projects: [project] })
    );

    await waitFor(() => expect(result.current.items).toHaveLength(1));
    expect(result.current.items).toEqual([
      expect.objectContaining({
        kind: 'archive',
        projectId: project.id,
        projectTitle: project.title,
        requiresPrimarySourceLoad: true,
      }),
    ]);
    expect(result.current.items[0]?.file.name).toBe('src.zip');
  });

  test('opens inline and detached files from normalized source projections', async () => {
    const projects = [buildProject(1), buildProject(2)];
    const legacy = { data: 'bGVnYWN5', mimeType: 'text/plain', name: 'Legacy.txt' };
    const detached = {
      data: '',
      mimeType: 'application/pdf',
      name: 'Notes.pdf',
      sourceId: 'notes',
    };
    const ref = {
      byteSize: 5,
      hash: 'a'.repeat(64),
      id: detached.sourceId,
      mimeType: detached.mimeType,
      name: detached.name,
      objectPath: 'sources/notes.pdf',
    };
    const loadProjectsById = vi.fn(async () => [
      normalizeStoredProject({
        id: projects[0].id,
        source: { kind: 'document', file: legacy },
      }),
      normalizeStoredProject({
        id: projects[1].id,
        source: { kind: 'pdf', file: detached, ref },
      }),
    ]);
    const { result } = renderHook(() =>
      useSourceLibrary({ enabled: true, loadProjectsById, projects })
    );
    await waitFor(() => expect(result.current.items).toHaveLength(2));
    expect(loadProjectsById).toHaveBeenCalledWith(
      projects.map(project => project.id),
      'sources'
    );

    const downloaded = { ...detached, data: 'bm90ZXM=' };
    const loadSource = vi.fn(async () => downloaded);
    const [inlineItem, detachedItem] = result.current.items;
    await expect(resolveSourceLibraryItemFile(inlineItem, loadSource)).resolves.toMatchObject(
      legacy
    );
    expect(loadSource).not.toHaveBeenCalled();
    await expect(resolveSourceLibraryItemFile(detachedItem, loadSource)).resolves.toEqual(
      downloaded
    );
    expect(loadSource).toHaveBeenCalledWith(projects[1].id);
  });

  test('omits source descriptors whose original file is unavailable', async () => {
    const project = buildProject(1);
    const loadProjectsById = vi.fn().mockResolvedValue([
      {
        id: project.id,
        source: {
          file: { data: '', mimeType: 'application/pdf', name: 'missing.pdf' },
          kind: 'pdf',
        },
      },
    ]);

    const { result } = renderHook(() =>
      useSourceLibrary({ enabled: true, loadProjectsById, projects: [project] })
    );

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.items).toEqual([]);
  });

  test('keeps collected sources visible while refreshed project metadata reloads', async () => {
    const project = buildProject(1);
    const snapshot = {
      id: project.id,
      source: {
        file: {
          data: 'c291cmNl',
          mimeType: 'application/pdf',
          name: 'source.pdf',
          sourceId: 'source-1',
        },
        kind: 'pdf' as const,
      },
    };
    let finishRefresh!: (snapshots: (typeof snapshot)[]) => void;
    const loadProjectsById = vi
      .fn()
      .mockResolvedValueOnce([snapshot])
      .mockReturnValueOnce(
        new Promise<(typeof snapshot)[]>(resolve => {
          finishRefresh = resolve;
        })
      );
    const { result, rerender } = renderHook(
      ({ projects }) => useSourceLibrary({ enabled: true, loadProjectsById, projects }),
      { initialProps: { projects: [project] } }
    );
    await waitFor(() => expect(result.current.items).toHaveLength(1));

    rerender({ projects: [{ ...project, revision: 2 }] });
    await waitFor(() => expect(result.current.isLoading).toBe(true));

    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0]?.file.name).toBe('source.pdf');

    await act(async () => {
      finishRefresh([snapshot]);
    });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
  });
});
