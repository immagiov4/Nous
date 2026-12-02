// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import HomeChatLibraryContextPicker from '../../../components/library/HomeChatLibraryContextPicker.tsx';
import { NewHomeView } from '../../../components/newHome/NewHomeView.tsx';
import { useWorkspaceFileActions } from '../../../hooks/workspace/useWorkspaceFileActions.ts';
import { setAccountLocale } from '../../../i18n/uiMessages.ts';
import type { LibraryTree, ProjectSnapshot, SavedProjectMeta } from '../../../types.ts';

vi.mock('../../../services/projects/assets/courseCover.ts', () => ({
  ensureProjectCover: vi.fn(async () => 'data:image/png;base64,cG5n'),
}));

const project: SavedProjectMeta = {
  id: 'project-1',
  title: 'Corso Mobile',
  sourceKind: 'document',
  createdAt: '2026-04-04T10:00:00.000Z',
  updatedAt: '2026-04-04T10:00:00.000Z',
  lastOpenedAt: '2026-04-04T10:00:00.000Z',
  lessonCount: 3,
  completedCount: 1,
  exerciseCount: 0,
  completedExercises: 0,
  hasSourceFile: true,
  coverLabel: 'PDF',
};

const folder = {
  id: 'folder-1',
  name: 'Frontend',
  parentFolderId: null,
  createdAt: '2026-04-04T10:00:00.000Z',
  updatedAt: '2026-04-04T10:00:00.000Z',
  order: 1,
};

const tree: LibraryTree = {
  descendantProjectIdsByFolderId: { 'folder-1': ['project-1'] },
  folderById: { 'folder-1': folder },
  placementByProjectId: {
    'project-1': {
      projectId: 'project-1',
      folderId: 'folder-1',
      order: 1,
      updatedAt: '2026-04-04T10:00:00.000Z',
    },
  },
  rootNodes: [
    {
      id: 'folder-1',
      kind: 'folder',
      order: 1,
      folder,
      descendantProjectIds: ['project-1'],
      children: [{ id: 'project-1', kind: 'project', order: 1, project }],
    },
  ],
};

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
  libraryTree: tree,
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

const originalMatchMedia = globalThis.matchMedia;

const mockPhoneViewport = (isPhoneViewport: boolean) => {
  globalThis.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === '(max-width: 639px)' ? isPhoneViewport : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
};

describe('NewHomeView library interactions', () => {
  test('keeps course order and reuses grouping when a cover arrives', async () => {
    const projects = Array.from({ length: 8 }, (_, index) => ({
      ...project,
      id: `grouped-${index}`,
      title: `Grouped course ${index}`,
    }));
    const placements = Object.fromEntries(
      projects.map(course => [
        course.id,
        {
          ...tree.placementByProjectId[project.id],
          projectId: course.id,
        },
      ])
    );
    const readPlacement = vi.fn((id: string) => placements[id]);
    const placementByProjectId = new Proxy(placements, {
      get: (target, key) =>
        typeof key === 'string' ? readPlacement(key) : Reflect.get(target, key),
    });
    const home = render(
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isLibraryLoading={false}
        libraryFolders={[folder]}
        libraryTree={{ ...tree, placementByProjectId }}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => null)}
        loadProjectsById={vi.fn(async () => [])}
        onCreateFolder={vi.fn(async () => {})}
        onOpenProject={vi.fn()}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={projects}
        saveProjectCover={vi.fn(async () => {})}
      />
    );
    expect(readPlacement).toHaveBeenCalledTimes(projects.length);
    await act(async () => {});
    expect(readPlacement).toHaveBeenCalledTimes(projects.length);
    const courses = home.container.querySelector<HTMLElement>('#courses');
    if (!courses) throw new Error('Missing course list');
    expect(
      within(courses)
        .getAllByRole('button', { name: /^Grouped course \d$/u })
        .map(button => button.textContent)
    ).toEqual(projects.map(course => course.title));
  });

  beforeEach(() => {
    // A developer .env.local can enable Supabase auth, which mounts the account menu.
    vi.stubEnv('VITE_AUTH_MODE', 'local-bypass');
    globalThis.history.replaceState({}, '', '/');
    globalThis.localStorage.clear();
  });

  afterEach(() => {
    setAccountLocale(null);
    vi.unstubAllEnvs();
    globalThis.matchMedia = originalMatchMedia;
  });

  test.each([
    ['it', 1, '1 lezione', undefined],
    ['it', 2, '2 lezioni', undefined],
    ['en', 1, '1 lesson', undefined],
    ['en', 2, '2 lessons', undefined],
    ['it', 0, 'Preparazione fonti...', 'finalizing'],
    ['en', 0, 'Preparing sources...', 'finalizing'],
    ['it', 0, 'Preparazione fonti non riuscita', 'failed'],
    ['en', 0, 'Source preparation failed', 'failed'],
  ] as const)('renders %s project status with %i lessons', (locale, lessonCount, label, sourcePreparationStatus) => {
    setAccountLocale(locale);
    const countedProject = { ...project, lessonCount, sourcePreparationStatus };
    render(
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isLibraryLoading={false}
        libraryFolders={[]}
        libraryTree={{
          descendantProjectIdsByFolderId: {},
          folderById: {},
          placementByProjectId: {},
          rootNodes: [{ id: project.id, kind: 'project', order: 1, project: countedProject }],
        }}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => null)}
        loadProjectsById={vi.fn(async () => [])}
        onCreateFolder={vi.fn(async () => {})}
        onOpenProject={vi.fn()}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={[countedProject]}
        saveProjectCover={vi.fn(async () => {})}
      />
    );
    expect(
      screen.getByRole('button', {
        name: sourcePreparationStatus ? label : new RegExp(`^${label} ·`),
      })
    ).toBeInTheDocument();
  });

  test.each([
    ['it', 1, '1 corso incluso', '1/1 lezione completata'],
    ['it', 2, '2 corsi inclusi', '1/2 lezioni completate'],
    ['en', 1, '1 course included', '1/1 lesson completed'],
    ['en', 2, '2 courses included', '1/2 lessons completed'],
  ] as const)('renders %s context counts for %i', (locale, count, courseLabel, lessonLabel) => {
    setAccountLocale(locale);
    const projects = Array.from({ length: count }, (_, index) => ({
      ...project,
      id: `project-${index}`,
      lessonCount: count,
    }));
    const ids = projects.map(entry => entry.id);
    render(
      <HomeChatLibraryContextPicker
        attachedContextRefs={[]}
        close={vi.fn()}
        isLibraryLoading={false}
        isMobileViewport={false}
        libraryTree={{
          ...tree,
          descendantProjectIdsByFolderId: { [folder.id]: ids },
          rootNodes: [
            {
              id: folder.id,
              kind: 'folder',
              order: 1,
              folder,
              descendantProjectIds: ids,
              children: projects.map(entry => ({
                id: entry.id,
                kind: 'project',
                order: 1,
                project: entry,
              })),
            },
          ],
        }}
        menuAlign="start"
        menuRef={{ current: null }}
        menuVerticalPlacement="below"
        onToggleContextRef={vi.fn()}
        onUploadSourceClick={vi.fn()}
      />
    );
    expect(screen.getByText(courseLabel)).toBeInTheDocument();
    expect(screen.getAllByText(lessonLabel)).toHaveLength(count);
  });

  test('reports home and library page changes to its owner', async () => {
    const user = userEvent.setup();
    const onPageChange = vi.fn();
    render(
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isLibraryLoading={false}
        libraryFolders={[]}
        libraryTree={{
          descendantProjectIdsByFolderId: {},
          folderById: {},
          placementByProjectId: {},
          rootNodes: [],
        }}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => null)}
        loadProjectsById={vi.fn(async () => [])}
        onCreateFolder={vi.fn(async () => {})}
        onOpenProject={vi.fn()}
        onPageChange={onPageChange}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={[]}
        saveProjectCover={vi.fn(async () => {})}
      />
    );

    expect(onPageChange).toHaveBeenLastCalledWith('home');
    await user.click(screen.getAllByRole('button', { name: 'Libreria' })[0]);
    expect(onPageChange).toHaveBeenLastCalledWith('library');
  });

  test.each([
    { isPhoneViewport: true, visibleResumeCourseCount: 1 },
    { isPhoneViewport: false, visibleResumeCourseCount: 3 },
  ])('shows $visibleResumeCourseCount resume course(s) when phone viewport is $isPhoneViewport', ({
    isPhoneViewport,
    visibleResumeCourseCount,
  }) => {
    mockPhoneViewport(isPhoneViewport);
    const resumeProjects = [
      { ...project, id: 'recent-project', title: 'Corso più recente' },
      { ...project, id: 'older-project', title: 'Corso precedente' },
      { ...project, id: 'oldest-project', title: 'Corso meno recente' },
    ];

    const { container } = render(
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isLibraryLoading={false}
        libraryFolders={[]}
        libraryTree={{
          descendantProjectIdsByFolderId: {},
          folderById: {},
          placementByProjectId: {},
          rootNodes: [],
        }}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => null)}
        loadProjectsById={vi.fn(async () => [])}
        onCreateFolder={vi.fn(async () => {})}
        onExportProject={vi.fn(async () => {})}
        onOpenProject={vi.fn()}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={resumeProjects}
        saveProjectCover={vi.fn(async () => {})}
      />
    );

    const resumeSection = within(container.querySelector('#recent') as HTMLElement);
    expect(resumeSection.getByText('Corso più recente')).toBeInTheDocument();
    if (visibleResumeCourseCount === 3) {
      expect(resumeSection.getByText('Corso precedente')).toBeInTheDocument();
      expect(resumeSection.getByText('Corso meno recente')).toBeInTheDocument();
    } else {
      expect(resumeSection.queryByText('Corso precedente')).not.toBeInTheDocument();
      expect(resumeSection.queryByText('Corso meno recente')).not.toBeInTheDocument();
    }
  });

  test('does not add a standalone theme control to the phone header', () => {
    mockPhoneViewport(true);
    const { container } = render(
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isLibraryLoading={false}
        libraryFolders={[folder]}
        libraryTree={tree}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => null)}
        loadProjectsById={vi.fn(async () => [])}
        onCreateFolder={vi.fn(async () => {})}
        onExportProject={vi.fn(async () => {})}
        onOpenProject={vi.fn()}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={[project]}
        saveProjectCover={vi.fn(async () => {})}
      />
    );

    const mobileHeader = within(container.querySelector('header') as HTMLElement);
    expect(
      mobileHeader.queryByRole('button', {
        name: /Usa tema scuro|Use dark theme/,
      })
    ).not.toBeInTheDocument();
  });

  test('imports a single course from the library header', async () => {
    const user = userEvent.setup();
    const onImportProjectFile = vi.fn();
    const { rerender } = render(
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isLibraryLoading={false}
        libraryFolders={[folder]}
        libraryTree={tree}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => null)}
        loadProjectsById={vi.fn(async () => [])}
        onCreateFolder={vi.fn(async () => {})}
        onImportProjectFile={onImportProjectFile}
        onOpenProject={vi.fn()}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={[project]}
        saveProjectCover={vi.fn(async () => {})}
      />
    );

    const file = new File(['backup'], 'course.nous.zip', { type: 'application/zip' });
    await user.upload(screen.getByLabelText(/^Importa$|^Import$/), file);

    expect(onImportProjectFile).toHaveBeenCalledTimes(1);
    expect(onImportProjectFile.mock.calls[0]?.[0].target.files?.[0]).toBe(file);

    rerender(
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isImportingProject
        isLibraryLoading={false}
        libraryFolders={[folder]}
        libraryTree={tree}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => null)}
        loadProjectsById={vi.fn(async () => [])}
        onCreateFolder={vi.fn(async () => {})}
        onImportProjectFile={onImportProjectFile}
        onOpenProject={vi.fn()}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={[project]}
        saveProjectCover={vi.fn(async () => {})}
      />
    );

    expect(screen.getByText('Importazione progetto...')).toBeInTheDocument();
  });

  test('keeps the Favorites count reactive while the chip shows only the number', () => {
    const renderView = (projects: SavedProjectMeta[]) => (
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isLibraryLoading={false}
        libraryFolders={[]}
        libraryTree={{
          descendantProjectIdsByFolderId: {},
          folderById: {},
          placementByProjectId: {},
          rootNodes: [],
        }}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => null)}
        loadProjectsById={vi.fn(async () => [])}
        onCreateFolder={vi.fn(async () => {})}
        onExportProject={vi.fn(async () => {})}
        onOpenProject={vi.fn()}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={projects}
        saveProjectCover={vi.fn(async () => {})}
      />
    );

    const view = render(renderView([]));
    const favoritesChip = screen.getByRole('button', { name: /^(Preferiti|Favorites)$/ });
    expect(favoritesChip).toHaveTextContent('Preferiti');
    expect(favoritesChip).toHaveTextContent('0');
    expect(favoritesChip).toHaveAttribute('title', '0 corsi');

    view.rerender(renderView([{ ...project, isFavorite: true }]));
    expect(screen.getByRole('button', { name: /^(Preferiti|Favorites)$/ })).toHaveTextContent('1');
    expect(screen.getByRole('button', { name: /^(Preferiti|Favorites)$/ })).toHaveAttribute(
      'title',
      '1 corso'
    );

    view.rerender(
      renderView([
        { ...project, isFavorite: true },
        { ...project, id: 'project-2', isFavorite: true },
      ])
    );
    expect(screen.getByRole('button', { name: /^(Preferiti|Favorites)$/ })).toHaveTextContent('2');
    expect(screen.getByRole('button', { name: /^(Preferiti|Favorites)$/ })).toHaveAttribute(
      'title',
      '2 corsi'
    );
  });

  test.each([
    { expectedScrollBehavior: 'smooth', prefersReducedMotion: false },
    { expectedScrollBehavior: 'auto', prefersReducedMotion: true },
  ])('overlays overflow controls without shrinking the filter-chip viewport when reduced motion is $prefersReducedMotion', async ({
    expectedScrollBehavior,
    prefersReducedMotion,
  }) => {
    globalThis.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? prefersReducedMotion : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    const user = userEvent.setup();
    const chipViewportWidthPx = 200;
    const chipScrollWidthPx = 500;
    const startScrollLeftPx = 0;
    const intermediateScrollLeftPx = 100;
    const endScrollLeftPx = chipScrollWidthPx - chipViewportWidthPx;
    const expectedPageScrollOffsetPx = 170;
    let currentScrollLeft = startScrollLeftPx;
    const clientWidth = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(chipViewportWidthPx);
    const scrollLeft = vi
      .spyOn(HTMLElement.prototype, 'scrollLeft', 'get')
      .mockImplementation(() => currentScrollLeft);
    const scrollWidth = vi
      .spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
      .mockReturnValue(chipScrollWidthPx);
    const scrollBy = vi.fn();
    const originalScrollBy = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollBy');
    Object.defineProperty(HTMLElement.prototype, 'scrollBy', {
      configurable: true,
      value: scrollBy,
    });
    try {
      render(
        <NewHomeView
          chatProps={chatProps}
          isDarkMode={false}
          isExportingProject={false}
          isLibraryLoading={false}
          libraryFolders={[folder]}
          libraryTree={tree}
          loadProjectCover={vi.fn(async () => null)}
          loadProjectSource={vi.fn(async () => null)}
          loadProjectsById={vi.fn(async () => [])}
          onCreateFolder={vi.fn(async () => {})}
          onOpenProject={vi.fn()}
          onToggleDarkMode={vi.fn()}
          openingProjectId={null}
          projects={[project]}
          saveProjectCover={vi.fn(async () => {})}
        />
      );
      const nextFilters = await screen.findByRole('button', {
        name: /Mostra altri filtri|Show more filters/,
      });
      const chipViewportWrapper = nextFilters.parentElement;
      const chipViewport = chipViewportWrapper?.querySelector('.new-home-filter-scroll');
      const readChipViewportLayout = () => {
        const inFlowChildren = [...(chipViewportWrapper?.children || [])].filter(
          child => !child.classList.contains('absolute')
        );
        return {
          inFlowChildCount: inFlowChildren.length,
          viewportClassName: chipViewport?.className,
          viewportIsOnlyInFlowChild: inFlowChildren[0] === chipViewport,
          wrapperClassName: chipViewportWrapper?.className,
        };
      };
      const expectedChipViewportLayout = {
        inFlowChildCount: 1,
        viewportClassName: 'new-home-filter-scroll flex min-w-0 flex-1 gap-2 overflow-x-auto py-1',
        viewportIsOnlyInFlowChild: true,
        wrapperClassName: 'relative flex min-w-0 flex-1 items-center',
      };
      expect(readChipViewportLayout()).toEqual(expectedChipViewportLayout);
      expect(
        screen.queryByRole('button', {
          name: /Mostra i filtri precedenti|Show previous filters/,
        })
      ).not.toBeInTheDocument();

      currentScrollLeft = intermediateScrollLeftPx;
      await act(async () => globalThis.window.dispatchEvent(new Event('resize')));
      const previousFilters = await screen.findByRole('button', {
        name: /Mostra i filtri precedenti|Show previous filters/,
      });
      const previousArrowSurface = previousFilters.firstElementChild;
      const nextArrowSurface = nextFilters.firstElementChild;
      expect(readChipViewportLayout()).toEqual(expectedChipViewportLayout);
      expect(previousFilters).toHaveClass(
        'absolute',
        'isolate',
        'left-0',
        'h-11',
        'w-11',
        'before:absolute',
        'before:left-1/2',
        'before:top-1/2',
        'before:h-48',
        'before:w-48',
        'before:-translate-x-1/2',
        'before:-translate-y-1/2',
        'before:opacity-[0.9]',
        'before:rounded-full',
        'before:bg-[radial-gradient(circle_closest-side,var(--bg-paper)_0%,var(--bg-paper)_23%,transparent_100%)]',
        'before:[mask-image:linear-gradient(to_bottom,transparent_34%,black_38.5%,black_61.5%,transparent_66%),linear-gradient(to_right,black_0%,black_61.5%,transparent_92.5%)]',
        'before:[mask-composite:intersect]'
      );
      expect(nextFilters).toHaveClass(
        'absolute',
        'isolate',
        'right-0',
        'h-11',
        'w-11',
        'before:[mask-image:linear-gradient(to_bottom,transparent_34%,black_38.5%,black_61.5%,transparent_66%),linear-gradient(to_left,black_0%,black_61.5%,transparent_92.5%)]',
        'before:[mask-composite:intersect]',
        'motion-reduce:transition-none'
      );
      expect(previousArrowSurface).toHaveClass(
        'relative',
        'z-10',
        'h-[2.125rem]',
        'w-[2.125rem]',
        'rounded-full',
        'bg-white'
      );
      expect(nextArrowSurface).toHaveClass('h-[2.125rem]', 'w-[2.125rem]');
      expect(chipViewport?.children).toHaveLength(3);
      for (const chip of chipViewport?.children || []) {
        expect(chip).toHaveClass('h-[2.125rem]');
        expect(chip).not.toHaveClass('py-2');
      }

      nextFilters.focus();
      expect(nextFilters).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(scrollBy).toHaveBeenCalledWith({
        behavior: expectedScrollBehavior,
        left: expectedPageScrollOffsetPx,
      });

      const edgeFolderChip = screen.getByRole('button', { name: /^Frontend1$/ });
      currentScrollLeft = endScrollLeftPx;
      await act(async () => chipViewport?.dispatchEvent(new Event('scroll')));
      expect(edgeFolderChip).toHaveFocus();
      expect(nextFilters).toHaveAttribute('aria-disabled', 'true');
      expect(nextFilters).toHaveAttribute('aria-hidden', 'true');
      expect(nextFilters).toHaveAttribute('tabindex', '-1');
      nextFilters.click();
      expect(scrollBy).toHaveBeenCalledTimes(1);

      await user.click(edgeFolderChip);
      expect(edgeFolderChip).toHaveAttribute('aria-pressed', 'true');
    } finally {
      clientWidth.mockRestore();
      scrollLeft.mockRestore();
      scrollWidth.mockRestore();
      if (originalScrollBy) {
        Object.defineProperty(HTMLElement.prototype, 'scrollBy', originalScrollBy);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollBy');
      }
    }
  });

  test('repositions a root-level course menu and restores focus on Escape', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isLibraryLoading={false}
        libraryFolders={[]}
        libraryTree={{
          descendantProjectIdsByFolderId: {},
          folderById: {},
          placementByProjectId: {},
          rootNodes: [],
        }}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => null)}
        loadProjectsById={vi.fn(async () => [])}
        onCreateFolder={vi.fn(async () => {})}
        onExportProject={vi.fn(async () => {})}
        onOpenProject={vi.fn()}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={[project]}
        saveProjectCover={vi.fn(async () => {})}
      />
    );
    const trigger = within(container.querySelector('#courses') as HTMLElement).getByRole('button', {
      name: /Azioni per Corso Mobile|Actions for Corso Mobile/,
    });
    let bounds = { top: 100, bottom: 120, left: 700, right: 720 };
    vi.spyOn(trigger, 'getBoundingClientRect').mockImplementation(() => bounds as DOMRect);

    const visualViewport = new EventTarget() as VisualViewport;
    Object.assign(visualViewport, {
      height: 400,
      offsetLeft: 80,
      offsetTop: 40,
      width: 400,
    });
    const originalVisualViewport = window.visualViewport;
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    const renderedMenuHeight = 158;
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: visualViewport,
    });
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList.contains('w-48')) return new DOMRect(0, 0, 0, renderedMenuHeight);
      return originalGetBoundingClientRect.call(this);
    };

    try {
      await user.click(trigger);
      const menu = screen.getByRole('button', { name: /^(Apri corso|Open course)$/ })
        .parentElement as HTMLElement;
      expect(menu).toHaveStyle({ left: '276px', top: '124px' });
      const exportButton = screen.getByRole('button', { name: /^(Esporta|Export)$/ });
      exportButton.focus();

      bounds = { top: 300, bottom: 320, left: 700, right: 720 };
      window.dispatchEvent(new Event('scroll'));
      await waitFor(() => expect(menu).toHaveStyle({ top: '138px' }));
      expect(Number.parseInt(menu.style.top, 10) + renderedMenuHeight).toBe(bounds.top - 4);
      expect(exportButton).toHaveFocus();

      await user.keyboard('{Escape}');
      expect(
        screen.queryByRole('button', { name: /^(Apri corso|Open course)$/ })
      ).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        value: originalVisualViewport,
      });
    }
  });

  test('anchors a nested course menu to its trigger across viewport changes and outside dismissal', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isLibraryLoading={false}
        libraryFolders={[folder]}
        libraryTree={tree}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => null)}
        loadProjectsById={vi.fn(async () => [])}
        onCreateFolder={vi.fn(async () => {})}
        onExportProject={vi.fn(async () => {})}
        onOpenProject={vi.fn()}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={[project]}
        saveProjectCover={vi.fn(async () => {})}
      />
    );
    const trigger = within(container.querySelector('#courses') as HTMLElement).getByRole('button', {
      name: /Azioni per Corso Mobile|Actions for Corso Mobile/,
    });
    let bounds = { top: 100, bottom: 120, left: 480, right: 500 };
    vi.spyOn(trigger, 'getBoundingClientRect').mockImplementation(() => bounds as DOMRect);

    const visualViewport = new EventTarget() as VisualViewport;
    Object.assign(visualViewport, {
      height: 500,
      offsetLeft: 40,
      offsetTop: 80,
      width: 400,
    });
    const originalVisualViewport = window.visualViewport;
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: visualViewport,
    });

    try {
      await user.click(trigger);
      const menu = screen.getByRole('button', { name: /^(Apri corso|Open course)$/ })
        .parentElement as HTMLElement;
      expect(menu).toHaveStyle({ left: '236px', top: '124px' });
      expect(screen.getByRole('button', { name: /^(Apri corso|Open course)$/ })).toHaveFocus();

      bounds = { top: 360, bottom: 380, left: 480, right: 500 };
      window.dispatchEvent(new Event('scroll'));
      await waitFor(() => expect(menu).toHaveStyle({ top: '144px' }));

      Object.assign(visualViewport, { height: 700 });
      visualViewport.dispatchEvent(new Event('resize'));
      await waitFor(() => expect(menu).toHaveStyle({ top: '384px' }));

      Object.assign(visualViewport, { width: 320 });
      window.dispatchEvent(new Event('orientationchange'));
      await waitFor(() => expect(menu).toHaveStyle({ left: '156px' }));

      const outsideDismissBackdrop = screen.getByRole('button', {
        name: /Chiudi azioni corso|Close course actions/,
      });
      expect(menu).not.toContainElement(outsideDismissBackdrop);
      await user.click(outsideDismissBackdrop);
      expect(
        screen.queryByRole('button', { name: /^(Apri corso|Open course)$/ })
      ).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    } finally {
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        value: originalVisualViewport,
      });
    }
  });

  test.each([
    { filterLabel: null, isPhoneViewport: false },
    { filterLabel: /^(Preferiti|Favorites)$/, isPhoneViewport: true },
    { filterLabel: /^Frontend/, isPhoneViewport: false },
  ])('keeps export visibly busy for $filterLabel on phone viewport $isPhoneViewport', async ({
    filterLabel,
    isPhoneViewport,
  }) => {
    mockPhoneViewport(isPhoneViewport);
    const user = userEvent.setup();
    let finishExport: (() => void) | undefined;
    const onExportProject = vi.fn(
      () =>
        new Promise<void>(resolve => {
          finishExport = resolve;
        })
    );
    const renderView = (isExportingProject: boolean) => (
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={isExportingProject}
        isLibraryLoading={false}
        libraryFolders={[folder]}
        libraryTree={tree}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => null)}
        loadProjectsById={vi.fn(async () => [])}
        onCreateFolder={vi.fn(async () => {})}
        onExportProject={onExportProject}
        onOpenProject={vi.fn()}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={[{ ...project, isFavorite: true }]}
        saveProjectCover={vi.fn(async () => {})}
      />
    );
    const view = render(renderView(false));

    if (filterLabel) {
      await user.click(screen.getByRole('button', { name: filterLabel }));
    }
    await user.click(
      screen.getByRole('button', { name: /Azioni per Corso Mobile|Actions for Corso Mobile/ })
    );
    await user.click(screen.getByRole('button', { name: /^(Esporta|Export)$/ }));

    expect(onExportProject).toHaveBeenCalledOnce();
    expect(onExportProject).toHaveBeenCalledWith(project.id);
    view.rerender(renderView(true));
    const busyExportButton = screen.getByRole('button', {
      name: /Esportazione\.\.\.|Exporting\.\.\./,
    });
    expect(busyExportButton).toBeDisabled();
    expect(busyExportButton).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      finishExport?.();
      await onExportProject.mock.results[0]?.value;
    });
    expect(
      screen.queryByRole('button', { name: /Esportazione\.\.\.|Exporting\.\.\./ })
    ).not.toBeInTheDocument();
  });

  test('keeps a newer course menu open when an earlier export finishes', async () => {
    const user = userEvent.setup();
    let finishExport: (() => void) | undefined;
    const onExportProject = vi.fn(
      () =>
        new Promise<void>(resolve => {
          finishExport = resolve;
        })
    );
    const nextProject = { ...project, id: 'project-2', title: 'Corso Successivo' };
    const renderView = (isExportingProject: boolean) => (
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={isExportingProject}
        isLibraryLoading={false}
        libraryFolders={[]}
        libraryTree={{
          descendantProjectIdsByFolderId: {},
          folderById: {},
          placementByProjectId: {},
          rootNodes: [],
        }}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => null)}
        loadProjectsById={vi.fn(async () => [])}
        onCreateFolder={vi.fn(async () => {})}
        onExportProject={onExportProject}
        onOpenProject={vi.fn()}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={[project, nextProject]}
        saveProjectCover={vi.fn(async () => {})}
      />
    );
    const view = render(renderView(false));

    await user.click(
      screen.getByRole('button', { name: /Azioni per Corso Mobile|Actions for Corso Mobile/ })
    );
    await user.click(screen.getByRole('button', { name: /^(Esporta|Export)$/ }));
    view.rerender(renderView(true));
    await user.click(
      screen.getByRole('button', { name: /Chiudi azioni corso|Close course actions/ })
    );
    await user.click(
      screen.getByRole('button', {
        name: /Azioni per Corso Successivo|Actions for Corso Successivo/,
      })
    );

    await act(async () => {
      finishExport?.();
      await onExportProject.mock.results[0]?.value;
    });

    expect(
      screen.getByRole('button', { name: /Chiudi azioni corso|Close course actions/ })
    ).toBeInTheDocument();
  });

  test('renames course and folder names inline on double click', async () => {
    const user = userEvent.setup();
    const onOpenProject = vi.fn();
    const onRenameProject = vi.fn(async () => {});
    const onRenameFolder = vi.fn(async () => {});
    const { container } = render(
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isLibraryLoading={false}
        libraryFolders={[folder]}
        libraryTree={tree}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => null)}
        loadProjectsById={vi.fn(async () => [])}
        onCreateFolder={vi.fn(async () => {})}
        onOpenProject={onOpenProject}
        onRenameFolder={onRenameFolder}
        onRenameProject={onRenameProject}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={[project]}
        saveProjectCover={vi.fn(async () => {})}
      />
    );
    const courses = container.querySelector('#courses');
    expect(courses).toBeTruthy();
    const courseList = within(courses as HTMLElement);

    await user.click(
      courseList.getByRole('button', { name: /Azioni per Corso Mobile|Actions for Corso Mobile/ })
    );
    await user.click(screen.getByRole('button', { name: /^(Rinomina|Rename)$/ }));
    expect(screen.getByRole('textbox', { name: /Rinomina corso|Rename course/ })).toHaveFocus();
    await user.keyboard('{Escape}');

    await user.dblClick(courseList.getByRole('button', { name: project.title }));
    const courseInput = screen.getByRole('textbox', { name: /Rinomina corso|Rename course/ });
    await user.clear(courseInput);
    await user.type(courseInput, 'Corso rinominato{Enter}');

    expect(onRenameProject).toHaveBeenCalledWith('project-1', 'Corso rinominato');
    expect(onOpenProject).not.toHaveBeenCalled();

    await user.click(
      courseList.getByRole('button', { name: /Copertina di Corso Mobile|Cover of Corso Mobile/ })
    );
    expect(onOpenProject).toHaveBeenCalledWith('project-1');

    await user.dblClick(courseList.getByRole('heading', { name: folder.name }));
    const folderInput = screen.getByRole('textbox', {
      name: /Rinomina cartella|Rename folder/,
    });
    await user.clear(folderInput);
    await user.type(folderInput, 'Interfacce{Enter}');

    expect(onRenameFolder).toHaveBeenCalledWith('folder-1', 'Interfacce');
  });

  test('ignores an obsolete rename result after the user starts editing another target', async () => {
    const user = userEvent.setup();
    let finishProjectRename: (() => void) | undefined;
    const onRenameProject = vi.fn(
      () =>
        new Promise<void>(resolve => {
          finishProjectRename = resolve;
        })
    );
    const { container } = render(
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isLibraryLoading={false}
        libraryFolders={[folder]}
        libraryTree={tree}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => null)}
        loadProjectsById={vi.fn(async () => [])}
        onCreateFolder={vi.fn(async () => {})}
        onOpenProject={vi.fn()}
        onRenameFolder={vi.fn(async () => {})}
        onRenameProject={onRenameProject}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={[project]}
        saveProjectCover={vi.fn(async () => {})}
      />
    );
    const courses = within(container.querySelector('#courses') as HTMLElement);

    await user.dblClick(courses.getByRole('button', { name: project.title }));
    const projectInput = screen.getByRole('textbox', {
      name: /Rinomina corso|Rename course/,
    });
    await user.clear(projectInput);
    await user.type(projectInput, 'Rinomina in corso{Enter}');
    expect(onRenameProject).toHaveBeenCalledTimes(1);

    await user.keyboard('{Escape}');
    await user.dblClick(courses.getByRole('heading', { name: folder.name }));
    expect(screen.getByRole('textbox', { name: /Rinomina cartella|Rename folder/ })).toHaveFocus();

    await act(async () => finishProjectRename?.());

    expect(
      screen.getByRole('textbox', { name: /Rinomina cartella|Rename folder/ })
    ).toBeInTheDocument();
  });

  test.each([
    false,
    true,
  ])('shows load failure and preserves available sources (partial: %s)', async partial => {
    globalThis.history.replaceState({}, '', '/library');
    const user = userEvent.setup();
    const projects = Array.from({ length: 5 }, (_, index) => ({
      ...project,
      id: `project-${index}`,
    }));
    const loadProjectsById = vi.fn();
    if (partial)
      loadProjectsById.mockResolvedValueOnce(
        [0, 1].map(index => ({
          id: projects[index].id,
          source: {
            kind: 'archive',
            name: 'src.zip',
            file: { data: 'emlw', name: 'src.zip', mimeType: 'application/zip' },
          },
        }))
      );
    loadProjectsById.mockRejectedValue(new Error('private snapshot detail'));
    const onNotifyError = vi.fn();
    const renderHome = (currentProjects: SavedProjectMeta[]) => (
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isLibraryLoading={false}
        libraryFolders={[]}
        libraryTree={tree}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => null)}
        loadProjectsById={loadProjectsById}
        onCreateFolder={vi.fn(async () => {})}
        onOpenProject={vi.fn()}
        onNotifyError={onNotifyError}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={currentProjects}
        saveProjectCover={vi.fn(async () => {})}
      />
    );
    const view = render(renderHome(projects));
    if (partial) {
      await waitFor(() =>
        expect(onNotifyError).toHaveBeenCalledExactlyOnceWith(
          'Caricamento delle fonti non riuscito. Alcune fonti potrebbero mancare. Ricarica la pagina.'
        )
      );
      await user.click(screen.getAllByRole('button', { name: /Corso Mobile/ })[0]);
      expect(screen.getAllByRole('button', { name: /src.zip/ })[0]).toBeInTheDocument();
    } else {
      expect(
        await screen.findByText(
          'Caricamento delle fonti non riuscito. Alcune fonti potrebbero mancare. Ricarica la pagina.'
        )
      ).toBeInTheDocument();
      expect(onNotifyError).not.toHaveBeenCalled();
    }
    expect(
      screen.queryByText('Nessuna fonte corrisponde a questa ricerca.')
    ).not.toBeInTheDocument();
    if (partial) {
      const search = screen.getByPlaceholderText('Cerca nella Libreria...');
      await user.type(search, 'missing-source');
      expect(screen.getByText('Nessuna fonte corrisponde a questa ricerca.')).toBeInTheDocument();
      expect(
        screen.queryByText(
          'Caricamento delle fonti non riuscito. Alcune fonti potrebbero mancare. Ricarica la pagina.'
        )
      ).not.toBeInTheDocument();
      await user.clear(search);
      await user.click(screen.getByRole('button', { name: 'PDF' }));
      expect(screen.getByText('Nessuna fonte corrisponde a questa ricerca.')).toBeInTheDocument();
      expect(
        screen.queryByText(
          'Caricamento delle fonti non riuscito. Alcune fonti potrebbero mancare. Ricarica la pagina.'
        )
      ).not.toBeInTheDocument();
      expect(onNotifyError).toHaveBeenCalledTimes(1);
      loadProjectsById.mockImplementation(() => new Promise(() => {}));
      view.rerender(renderHome(projects.filter(candidate => candidate.id !== projects[1].id)));
      await waitFor(() => expect(loadProjectsById).toHaveBeenCalledTimes(3));
      expect(onNotifyError).toHaveBeenCalledTimes(1);
    }
  });

  test.each([
    'delete',
    'favorite',
  ] as const)('handles %s failure through Home actions', async action => {
    const user = userEvent.setup();
    const notify = vi.fn();
    const deleteProject = vi.fn().mockRejectedValue(new Error('private deletion detail'));
    const setProjectFavorite = vi.fn().mockRejectedValue(new Error('private favorite detail'));
    const confirmProjectDelete = vi.fn(async () => true);
    const Harness = () => {
      const fileActions = useWorkspaceFileActions({
        confirmProjectDelete,
        deleteProject,
        exportProject: vi.fn(async () => {}),
        handleSourceUpload: vi.fn(async () => ({})),
        importProjectFile: vi.fn(async () => ({})),
        notify,
        savedProjects: [project],
      });
      return (
        <NewHomeView
          chatProps={chatProps}
          isDarkMode={false}
          isExportingProject={false}
          isLibraryLoading={false}
          libraryFolders={[]}
          libraryTree={{
            descendantProjectIdsByFolderId: {},
            folderById: {},
            placementByProjectId: {},
            rootNodes: [],
          }}
          loadProjectCover={vi.fn(async () => null)}
          loadProjectSource={vi.fn(async () => null)}
          loadProjectsById={vi.fn(async () => [])}
          onCreateFolder={vi.fn(async () => {})}
          onOpenProject={vi.fn()}
          onToggleDarkMode={vi.fn()}
          onNotifyError={notify}
          onSetProjectFavorite={setProjectFavorite}
          onDeleteProject={fileActions.handleDeleteProject}
          openingProjectId={null}
          projects={[project]}
          saveProjectCover={vi.fn(async () => {})}
        />
      );
    };
    const { container } = render(<Harness />);
    const courses = within(container.querySelector('#courses') as HTMLElement);
    if (action === 'delete') {
      await user.click(courses.getByRole('button', { name: /Azioni per Corso Mobile/ }));
      await user.click(screen.getByRole('button', { name: 'Elimina' }));
      await waitFor(() =>
        expect(notify).toHaveBeenCalledExactlyOnceWith(
          'Eliminazione del corso non confermata. Ricarica la pagina.'
        )
      );
      expect(confirmProjectDelete).toHaveBeenCalledWith(project.title);
      expect(deleteProject).toHaveBeenCalledWith(project.id);
    } else {
      await user.click(courses.getByRole('button', { name: 'Aggiungi Corso Mobile ai preferiti' }));
      await waitFor(() =>
        expect(notify).toHaveBeenCalledExactlyOnceWith(
          'Modifica dei preferiti non riuscita. Riprova.'
        )
      );
      expect(setProjectFavorite).toHaveBeenCalledWith(project.id, true);
      expect(
        courses.getByRole('button', { name: 'Aggiungi Corso Mobile ai preferiti' })
      ).toBeInTheDocument();
    }
    expect(screen.getAllByText(project.title).length).toBeGreaterThan(0);
  });

  test('groups course sources in a collapsed folder', async () => {
    globalThis.history.replaceState({}, '', '/library');
    const user = userEvent.setup();
    const file = {
      data: 'ZmlsZQ==',
      mimeType: 'application/pdf',
      name: 'dispensa.pdf',
      sourceId: 'source-1',
    };
    const snapshot = {
      id: project.id,
      source: {
        file,
        kind: 'pdf',
        sources: [
          {
            file,
            hash: 'hash-source-1',
            id: 'source-1',
            kind: 'pdf',
            name: file.name,
            outline: [],
            outlineOrigin: 'none',
            position: 0,
            status: 'ready',
          },
        ],
      },
    } as unknown as ProjectSnapshot;

    render(
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isLibraryLoading={false}
        libraryFolders={[folder]}
        libraryTree={tree}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => file)}
        loadProjectsById={vi.fn(async () => [snapshot])}
        onCreateFolder={vi.fn(async () => {})}
        onOpenProject={vi.fn()}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={[project]}
        saveProjectCover={vi.fn(async () => {})}
      />
    );

    const sourceFolder = await screen.findByRole('button', { name: /Corso Mobile/ });
    expect(sourceFolder).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: /dispensa.pdf/ })).toBeNull();

    await user.click(sourceFolder);
    expect(sourceFolder).toHaveAttribute('aria-expanded', 'true');
    const source = screen.getByRole('button', { name: /dispensa.pdf/ });
    expect(source).toBeInTheDocument();
    expect(source).toHaveClass('dark:border-stone-700');
    expect(sourceFolder.parentElement).toHaveClass('dark:border-stone-700');
  });

  test('shows and opens the original ZIP for an existing codebase course', async () => {
    globalThis.history.replaceState({}, '', '/library');
    const user = userEvent.setup();
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:archive');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const file = {
      data: 'UEs=',
      mimeType: 'application/zip',
      name: 'src.zip',
      sourceId: 'source-archive',
    };
    const archiveProject = { ...project, sourceKind: 'codebase' as const };
    const snapshot = {
      id: archiveProject.id,
      source: {
        file,
        index: { entries: [] },
        kind: 'archive',
        name: file.name,
      },
    } as unknown as ProjectSnapshot;

    render(
      <NewHomeView
        chatProps={chatProps}
        isDarkMode={false}
        isExportingProject={false}
        isLibraryLoading={false}
        libraryFolders={[folder]}
        libraryTree={tree}
        loadProjectCover={vi.fn(async () => null)}
        loadProjectSource={vi.fn(async () => file)}
        loadProjectsById={vi.fn(async () => [snapshot])}
        onCreateFolder={vi.fn(async () => {})}
        onOpenProject={vi.fn()}
        onToggleDarkMode={vi.fn()}
        openingProjectId={null}
        projects={[archiveProject]}
        saveProjectCover={vi.fn(async () => {})}
      />
    );

    const sourceFolder = await screen.findByRole('button', { name: /Corso Mobile/ });
    await user.click(sourceFolder);
    const archiveButton = screen.getByRole('button', { name: /src.zip/ });
    expect(archiveButton).toHaveTextContent(/Archivio|Archive/);

    await user.click(archiveButton);
    const downloadLink = await screen.findByRole('link', {
      name: /Scarica archivio originale|Download original archive/,
    });
    expect(downloadLink).toHaveAttribute('href', 'blob:archive');
    expect(downloadLink).toHaveAttribute('download', 'src.zip');
    expect(createObjectUrl).toHaveBeenCalled();
  });
});
