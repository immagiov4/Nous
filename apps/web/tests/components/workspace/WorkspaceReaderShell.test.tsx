// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef, type RefObject } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { WorkspaceReaderShellProps } from '../../../components/workspace/shell/types.ts';
import WorkspaceReaderShell from '../../../components/workspace/WorkspaceReaderShell.tsx';
import type { LessonPlaybackAudio } from '../../../utils/reader/lessonPlaybackAudio.ts';

const playerProps = vi.hoisted(() => vi.fn());
const clock = vi.hoisted(() => ({ unlock: vi.fn(async () => {}), close: vi.fn() }));
vi.mock('../../../utils/reader/lessonPlaybackAudio.ts', () => ({
  LessonPlaybackAudio: vi.fn(function MockLessonPlaybackAudio() {
    return clock;
  }),
}));

afterEach(() => vi.restoreAllMocks());

vi.mock('../../../components/workspace/AudioPlayer.tsx', () => ({
  default: (props: { currentVoice: string; isPlaying: boolean }) => (
    <div
      data-testid="audio-player"
      data-playing={String(props.isPlaying)}
      data-voice={props.currentVoice}
    />
  ),
}));

vi.mock('../../../hooks/useMobileKeyboardOffset.ts', () => ({
  useMobileKeyboardOffset: () => ({ keyboardOffset: 0, viewportHeight: 612 }),
}));

vi.mock('../../../components/workspace/shell/WorkspaceReaderBanners.tsx', () => ({
  default: () => <div data-testid="workspace-banners" />,
}));

vi.mock('../../../components/workspace/shell/WorkspaceReaderContent.tsx', () => ({
  default: () => <div data-testid="workspace-content" />,
}));

vi.mock('../../../components/workspace/shell/WorkspaceReaderHeader.tsx', () => ({
  default: ({ onPlayLesson }: { onPlayLesson: () => void }) => (
    <button data-testid="workspace-header" onClick={onPlayLesson} type="button">
      Header play
    </button>
  ),
}));

vi.mock('../../../components/workspace/shell/WorkspaceReaderOverlays.tsx', () => ({
  default: () => <div data-testid="workspace-overlays" />,
}));

vi.mock('../../../components/workspace/shell/WorkspaceReaderSidebar.tsx', () => ({
  default: ({ onPlayLesson }: { onPlayLesson: () => void }) => (
    <button data-testid="workspace-sidebar" onClick={onPlayLesson} type="button">
      Sidebar play
    </button>
  ),
}));

vi.mock('../../../components/workspace/playback/LessonPlayer.tsx', () => ({
  default: (props: {
    open?: boolean;
    autoPlay: boolean;
    audioSessionRef: RefObject<LessonPlaybackAudio>;
    onClose: () => void;
  }) => {
    playerProps(props);
    return props.open === false ? null : (
      <div role="dialog" data-autoplay={String(props.autoPlay)}>
        <button type="button" onClick={props.onClose}>
          Close playback
        </button>
      </div>
    );
  },
}));

const buildProps = (): WorkspaceReaderShellProps => {
  const scrollContainerRef = createRef<HTMLDivElement>();
  const scrollTo = vi.fn();
  const scrollContainer = document.createElement('div');
  scrollContainer.scrollTo = scrollTo;
  scrollContainerRef.current = scrollContainer;

  return {
    banners: {
      needsSourceFile: false,
      onAttachSourceFile: vi.fn(),
      onBackToLibrary: vi.fn(),
      onExportProject: vi.fn(),
      pdfMappingWarning: null,
      storageError: null,
    },
    content: {
      activeSectionAssetsById: {},
      activeSectionImageRefsById: {},
      contentRef: createRef<HTMLDivElement>(),
      hasNextSection: false,
      isDarkMode: false,
      isFocusMode: false,
      isLoading: false,
      isMobileViewport: false,
      isQuizSubmitted: false,
      onAdvanceSection: vi.fn(),
      onCompleteSection: vi.fn(),
      onAttachExerciseFiles: vi.fn(),
      onContentClick: vi.fn(),
      onContentContextMenu: vi.fn(),
      onContentPointerDownCapture: vi.fn(),
      onRequestExerciseFeedback: vi.fn(),
      onSelectQuizAnswer: vi.fn(),
      onRemoveExerciseAttachment: vi.fn(),
      onSetIsQuizSubmitted: vi.fn(),
      onUpdateExerciseInternalText: vi.fn(),
      quiz: [],
      quizAnswers: [],
      scrollContainerRef,
      sectionAnnotations: [],
      sectionContent: '# Lezione',
      ttsTextPicker: {
        hoveredChunkIndex: null,
        isActive: false,
        overlayRects: [],
      },
    },
    header: {
      hasActiveSection: false,
      courseGenerationNotes: '',
      isDarkMode: false,
      isFocusMode: false,
      isLoading: false,
      isMobileSidebarOpen: false,
      isMobileViewport: false,
      isMusicPlaying: false,
      isSettingsOpen: false,
      syncState: 'saved',
      learningAids: [],
      loadingStatus: '',
      musicUrl: '',
      musicVolume: 0.3,
      onOpenSidebar: vi.fn(),
      onRegenerateActiveSection: vi.fn(),
      onSaveLearningAids: vi.fn(async () => true),
      onSetDarkMode: vi.fn(),
      onSetCourseGenerationNotes: vi.fn(),
      onSetFocusMode: vi.fn(),
      onSetIsMusicPlaying: vi.fn(),
      onSetMusicUrl: vi.fn(),
      onSetMusicVolume: vi.fn(),
      onSetSettingsOpen: vi.fn(),
      onSetSettingsPanelExpandedSections: vi.fn(),
      lastAudioTab: 'voce',
      onSetLastAudioTab: vi.fn(),
      settingsPanelExpandedSections: ['course-notes'],
      tts: {
        availableVoices: [],
        chunkOptions: [],
        currentChunkIndex: 0,
        currentTime: 0,
        currentVoice: 'coral' as const,
        duration: 0,
        isPlaying: false,
        isLoading: false,
        isTextPickerActive: false,
        playbackRate: 1,
        sectionContent: '',
        ttsConnected: false,
        onPlayPause: vi.fn(),
        onStop: vi.fn(),
        onSeek: vi.fn(),
        onSelectChunk: vi.fn(),
        onSetTextPickerActive: vi.fn(),
        onSkipChunk: vi.fn(),
        onSpeedChange: vi.fn(),
        onVoiceChange: vi.fn(),
      },
    },
    overlays: {
      contextAnswer: null,
      contextAnswerPanelRef: createRef<HTMLDivElement>(),
      contextAnswerResizePreviewRef: createRef<HTMLDivElement>(),
      contextAnswerSize: { width: 320, height: 220 },
      contextMenu: {
        type: 'selection',
        placement: 'desktop-floating',
        selectedText: '',
        visible: false,
        contextBefore: '',
        contextAfter: '',
      },
      contextMenuRef: createRef<HTMLDivElement>(),
      handleContextAnswerResizeStart: vi.fn(),
      isContextLoading: false,
      isDarkMode: false,
      isMobileViewport: false,
      libraryAssistantDataSource: {
        attachedContextRefs: [],
        folders: [],
        loadProjectsById: vi.fn(async () => []),
        projects: [],
        tree: {
          descendantProjectIdsByFolderId: {},
          folderById: {},
          placementByProjectId: {},
          rootNodes: [],
        },
      },
      lessonCreationBlockReason: null,
      onAskContextQuestion: vi.fn(),
      onAttachArtifactToAnnotation: vi.fn(),
      onCloseContextAnswer: vi.fn(),
      onCloseContextMenu: vi.fn(),
      onCreateLesson: vi.fn(),
      onDeleteAnnotation: vi.fn(),
      onDetachArtifactFromAnnotation: vi.fn(),
      onHighlight: vi.fn(),
      onOpenLibraryReference: vi.fn(),
      onSaveConversationNote: vi.fn(),
      onUpdateConversationNote: vi.fn(),
      onSaveNote: vi.fn(),
      onSaveArtifactToLesson: vi.fn(),
    },
    shouldUseDesktopSidebar: true,
    sidebar: {
      activeSectionId: null,
      canRepairApplicationExercises: false,
      expandedModuleId: null,
      generatingSectionId: null,
      isRepairingApplicationExercises: false,
      isLoading: false,
      isSectionLoading: false,
      isMobileViewport: false,
      learningPlanTitle: 'Titolo',
      repairApplicationExercisesLabel: 'Pianifica esercizi',
      onBackToLibrary: vi.fn(),
      onExportProject: vi.fn(),
      onModuleToggle: vi.fn(),
      onRepairApplicationExercises: vi.fn(),
      onSelectExercise: vi.fn(),
      onSelectSection: vi.fn(),
      onSetFocusMode: vi.fn(),
      onSetIsMobileSidebarOpen: vi.fn(),
      shouldShowSidebar: true,
      sidebarGroups: [],
    },
  };
};

describe('WorkspaceReaderShell', () => {
  test.each([
    'workspace-header',
    'workspace-sidebar',
  ])('%s opens the player with autoplay', async entry => {
    const props = buildProps();
    props.sidebar.activeSectionId = 'lesson';
    props.content.projectId = 'project';
    props.content.sectionContent = 'Una frase.';
    render(<WorkspaceReaderShell {...props} />);
    fireEvent.click(screen.getByTestId(entry));
    expect(clock.unlock).toHaveBeenCalledOnce();
    expect(await screen.findByRole('dialog')).toHaveAttribute('data-autoplay', 'true');
    expect(playerProps.mock.lastCall?.[0].audioSessionRef.current).toBe(clock);
  });

  test('resets both window and content scroll positions on mount', () => {
    const props = buildProps();
    vi.spyOn(globalThis, 'scrollTo').mockImplementation(() => {});
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => {
      callback(0);
      return 1;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});

    render(<WorkspaceReaderShell {...props} />);

    expect(globalThis.scrollTo).toHaveBeenCalledWith(0, 0);
    expect(props.content.scrollContainerRef.current?.scrollTo).toHaveBeenCalledWith({
      behavior: 'auto',
      left: 0,
      top: 0,
    });
  });

  test('locks document scrolling while the reader shell is mounted', () => {
    const props = buildProps();

    document.documentElement.style.overflow = 'auto';
    document.body.style.overflow = 'auto';
    document.documentElement.style.overscrollBehavior = 'auto';
    document.body.style.overscrollBehavior = 'auto';

    const { unmount } = render(<WorkspaceReaderShell {...props} />);

    expect(document.documentElement.style.overflow).toBe('hidden');
    expect(document.body.style.overflow).toBe('hidden');
    expect(document.documentElement.style.overscrollBehavior).toBe('none');
    expect(document.body.style.overscrollBehavior).toBe('none');

    unmount();

    expect(document.documentElement.style.overflow).toBe('auto');
    expect(document.body.style.overflow).toBe('auto');
    expect(document.documentElement.style.overscrollBehavior).toBe('auto');
    expect(document.body.style.overscrollBehavior).toBe('auto');
  });

  test('applies desktop sidebar spacing to the main reading column', () => {
    const props = buildProps();
    render(<WorkspaceReaderShell {...props} />);

    const shellColumn = screen.getByTestId('workspace-header').parentElement;

    expect(shellColumn).toHaveStyle({ marginLeft: '384px' });
    expect(screen.getByTestId('workspace-sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('workspace-overlays')).toBeInTheDocument();
  });

  test('confines reader overlays to the content layer below the header', () => {
    render(<WorkspaceReaderShell {...buildProps()} />);

    const contentLayer = screen.getByTestId('workspace-content').parentElement;

    expect(contentLayer).toHaveAttribute('data-reader-content-layer', 'true');
    expect(contentLayer).toContainElement(screen.getByTestId('workspace-overlays'));
    expect(contentLayer).not.toContainElement(screen.getByTestId('workspace-header'));
  });

  test('uses the visual viewport height for the application shell', () => {
    const { container } = render(<WorkspaceReaderShell {...buildProps()} />);

    expect(container.firstElementChild).toHaveStyle({ height: '612px', maxHeight: '612px' });
  });

  test('gradually reduces the mobile top fade alpha over the initial scroll range', () => {
    const props = buildProps();
    props.header.isMobileViewport = true;
    const scrollContainer = props.content.scrollContainerRef.current;

    render(<WorkspaceReaderShell {...props} />);

    expect(scrollContainer?.style.getPropertyValue('--reader-mobile-top-fade-alpha')).toBe('1.000');

    if (scrollContainer) {
      scrollContainer.scrollTop = 25;
      fireEvent.scroll(scrollContainer);
      expect(scrollContainer.style.getPropertyValue('--reader-mobile-top-fade-alpha')).toBe(
        '0.500'
      );

      scrollContainer.scrollTop = 50;
      fireEvent.scroll(scrollContainer);
      expect(scrollContainer.style.getPropertyValue('--reader-mobile-top-fade-alpha')).toBe(
        '0.000'
      );
    }
  });

  test('clears the floating-header fade while a banner reserves layout space', () => {
    const props = buildProps();
    props.header.isMobileViewport = true;
    const scrollContainer = props.content.scrollContainerRef.current;
    if (!scrollContainer) throw new Error('Expected the reader scroll container');
    const { rerender } = render(<WorkspaceReaderShell {...props} />);
    scrollContainer.scrollTop = 50;
    fireEvent.scroll(scrollContainer);
    expect(scrollContainer.style.getPropertyValue('--reader-mobile-top-fade-alpha')).toBe('0.000');

    rerender(
      <WorkspaceReaderShell {...props} banners={{ ...props.banners, needsSourceFile: true }} />
    );
    fireEvent.scroll(scrollContainer);
    expect(scrollContainer.style.getPropertyValue('--reader-mobile-top-fade-alpha')).toBe('');

    rerender(<WorkspaceReaderShell {...props} />);
    expect(scrollContainer.style.getPropertyValue('--reader-mobile-top-fade-alpha')).toBe('0.000');
  });

  test('supports an embedded reader without locking or resetting the document viewport', () => {
    const props = buildProps();
    const windowScrollSpy = vi.spyOn(globalThis, 'scrollTo').mockImplementation(() => {});
    document.documentElement.style.overflow = 'auto';
    document.body.style.overflow = 'auto';

    const { container } = render(<WorkspaceReaderShell {...props} displayMode="embedded" />);

    expect(windowScrollSpy).not.toHaveBeenCalled();
    expect(document.documentElement.style.overflow).toBe('auto');
    expect(document.body.style.overflow).toBe('auto');
    expect(container.firstElementChild).toHaveAttribute('data-reader-display-mode', 'embedded');
    expect(container.firstElementChild).toHaveClass('overflow-visible');
  });
});

test.each([
  'empty',
  'exercise',
  'loading',
])('both entry points reject an unavailable %s lesson', kind => {
  const props = buildProps();
  props.sidebar.activeSectionId = 'lesson';
  props.content.projectId = 'project';
  props.content.sectionContent = kind === 'empty' ? '' : 'Una frase.';
  if (kind === 'exercise')
    props.content.activeExercise = { id: 'exercise' } as NonNullable<
      typeof props.content.activeExercise
    >;
  if (kind === 'loading') props.content.isLoading = true;
  render(<WorkspaceReaderShell {...props} />);
  fireEvent.click(screen.getByTestId('workspace-header'));
  fireEvent.click(screen.getByTestId('workspace-sidebar'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(props.header.tts.onStop).not.toHaveBeenCalled();
});

test.each([
  'workspace-header',
  'workspace-sidebar',
])('%s opens the same playback session that prepared the lesson', async control => {
  const props = buildProps();
  props.sidebar.activeSectionId = 'lesson';
  props.content.projectId = 'project';
  props.content.sectionContent = 'Una frase.';
  playerProps.mockClear();
  render(<WorkspaceReaderShell {...props} />);
  await waitFor(() =>
    expect(playerProps).toHaveBeenCalledWith(
      expect.objectContaining({ open: false, autoPlay: false })
    )
  );
  expect(screen.queryByRole('dialog')).toBeNull();
  const preparing = playerProps.mock.lastCall?.[0];
  fireEvent.click(screen.getByTestId(control));
  await screen.findByRole('dialog');
  expect(playerProps.mock.lastCall?.[0]).toMatchObject({ open: true, autoPlay: true });
  expect(playerProps.mock.lastCall?.[0].audioSessionRef).toBe(preparing.audioSessionRef);
  fireEvent.click(screen.getByRole('button', { name: 'Close playback' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(playerProps.mock.lastCall?.[0].open).toBe(true);
});

test('opening playback cancels paused legacy generation with an explicit stop', async () => {
  const props = buildProps();
  props.sidebar.activeSectionId = 'lesson';
  props.content.projectId = 'project';
  props.content.sectionContent = 'Una frase.';
  props.header.tts.isPlaying = false;
  props.header.tts.isLoading = true;
  render(<WorkspaceReaderShell {...props} />);
  fireEvent.click(screen.getByTestId('workspace-header'));
  await screen.findByRole('dialog');
  expect(props.header.tts.onStop).toHaveBeenCalledOnce();
  expect(props.header.tts.onPlayPause).not.toHaveBeenCalled();
});

test('recreates the prewarm audio session after temporary unplayability on the same lesson', async () => {
  const { LessonPlaybackAudio: mockedAudio } = await import(
    '../../../utils/reader/lessonPlaybackAudio.ts'
  );
  const props = buildProps();
  props.sidebar.activeSectionId = 'lesson';
  props.content.projectId = 'project';
  props.content.sectionContent = 'Una frase.';
  playerProps.mockClear();
  clock.close.mockClear();
  vi.mocked(mockedAudio).mockClear();
  const { rerender } = render(<WorkspaceReaderShell {...props} />);
  await waitFor(() =>
    expect(playerProps).toHaveBeenCalledWith(expect.objectContaining({ open: false }))
  );
  const firstSession = playerProps.mock.lastCall?.[0].audioSessionRef;
  expect(mockedAudio).toHaveBeenCalledTimes(1);

  rerender(<WorkspaceReaderShell {...props} content={{ ...props.content, isLoading: true }} />);
  await waitFor(() => expect(clock.close).toHaveBeenCalledTimes(1));
  rerender(<WorkspaceReaderShell {...props} content={{ ...props.content, isLoading: false }} />);
  await waitFor(() =>
    expect(playerProps.mock.lastCall?.[0].audioSessionRef).not.toBe(firstSession)
  );
  expect(playerProps.mock.lastCall?.[0]).toMatchObject({ open: false, autoPlay: false });
  expect(mockedAudio).toHaveBeenCalledTimes(2);
});
