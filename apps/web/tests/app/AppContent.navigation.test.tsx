// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import AppContent from '../../app/AppContent.tsx';
import type { useReaderShellProps } from '../../app/useReaderShellProps.ts';
import { getFeedbackDiagnosticsSnapshot } from '../../services/feedback/browserDiagnostics.ts';
import {
  readUiPreferences,
  UI_PREFERENCES_KEY,
} from '../../services/preferences/uiPreferencesStorage.ts';
import { AppState } from '../../types.ts';

const {
  beforeOpenProject,
  closeAnswer,
  loadContext,
  loadPicker,
  loadTts,
  mountContext,
  mountPicker,
  mountTts,
  stopAudio,
} = vi.hoisted(() => ({
  beforeOpenProject: vi.fn<() => Promise<void> | undefined>(),
  closeAnswer: vi.fn(),
  loadContext: vi.fn(),
  loadPicker: vi.fn(),
  loadTts: vi.fn(),
  mountContext: vi.fn(),
  mountPicker: vi.fn(),
  mountTts: vi.fn(),
  stopAudio: vi.fn(),
}));

vi.mock('../../hooks/reader/useReaderContext.ts', async importOriginal => {
  loadContext();
  const { useReaderContext } =
    await importOriginal<typeof import('../../hooks/reader/useReaderContext.ts')>();
  return {
    useReaderContext: (args: Parameters<typeof useReaderContext>[0]) => {
      mountContext();
      const state = useReaderContext(args);
      return {
        ...state,
        closeContextAnswer: () => {
          closeAnswer();
          state.closeContextAnswer();
        },
      };
    },
  };
});
vi.mock('../../hooks/reader/useTtsPlayer.ts', () => {
  loadTts();
  return {
    useTtsPlayer: () => {
      mountTts();
      const [currentVoice, handleVoiceChange] = useState('Zephyr');
      const [playbackRate, handleSpeedChange] = useState(1);
      return {
        audioState: { currentVoice, playbackRate },
        handleSpeedChange,
        handleVoiceChange,
        stopAudio,
      };
    },
  };
});
vi.mock('../../hooks/reader/useTtsTextPicker.ts', () => {
  loadPicker();
  return { useTtsTextPicker: () => mountPicker() };
});

type ReaderShellInputs = Parameters<typeof useReaderShellProps>[0];

vi.mock('../../app/useReaderShellProps.ts', () => ({
  useReaderShellProps: (inputs: ReaderShellInputs) => inputs,
}));
vi.mock('../../components/workspace/WorkspaceReaderShell.tsx', () => ({
  default: ({ handleBackToLibrary, readerState }: ReaderShellInputs) => (
    <>
      <button type="button" onClick={handleBackToLibrary}>
        Back to Home
      </button>
      <button
        type="button"
        onClick={() =>
          readerState.readerContext.openContextAnswer({
            initialQuestion: 'Question',
            selectedText: '',
          })
        }
      >
        Open answer
      </button>
      <button type="button" onClick={() => readerState.ttsPlayer.handleSpeedChange(1)}>
        Reset playback rate
      </button>
      <button type="button" onClick={() => readerState.setMusicVolume(40)}>
        Set music volume
      </button>
      <button
        type="button"
        onPointerDown={readerState.readerContext.handleContextAnswerResizeStart}
      >
        Resize answer panel
      </button>
      <output>
        {readerState.ttsPlayer.audioState.currentVoice} at{' '}
        {readerState.ttsPlayer.audioState.playbackRate}
      </output>
      <output>Music volume {readerState.musicVolume}</output>
      <output>
        Answer panel {readerState.readerContext.contextAnswerSize.width} ×{' '}
        {readerState.readerContext.contextAnswerSize.height}
      </output>
    </>
  ),
}));
vi.mock('../../components/library/LibraryScreenContainer.tsx', () => ({
  LibraryScreenContainer: ({
    controller,
    navigation,
    theme,
  }: Pick<
    import('react').ComponentProps<
      typeof import('../../components/library/LibraryScreenContainer.tsx').LibraryScreenContainer
    >,
    'controller' | 'navigation' | 'theme'
  >) => (
    <>
      <button
        type="button"
        onClick={() => void navigation.handleOpenProject('course', { source: 'library' })}
      >
        Open course
      </button>
      <button type="button" onClick={() => theme.setIsDarkMode(!theme.isDarkMode)}>
        Toggle theme
      </button>
      <button type="button" onClick={() => void controller.confirmPlanGeneration()}>
        Confirm course plan
      </button>
    </>
  ),
}));
vi.mock('../../components/newHome/NewHomeView.tsx', () => ({
  getNewHomePageFromPathname: () => 'home',
}));
vi.mock('../../hooks/workspace/controller/state.ts', () => ({
  useWorkspaceControllerState: () => useState(AppState.LIBRARY),
}));
vi.mock('../../hooks/workspace/useWorkspaceController.ts', () => ({
  useWorkspaceController: ({
    controllerState: [screenState, setScreenState],
    stopAudio: stopReaderAudio,
  }: {
    controllerState: [AppState, (screen: AppState) => void];
    stopAudio: (reset: boolean) => void;
  }) => {
    const [currentProjectId, setCurrentProjectId] = useState<string | null>(null);
    return {
      activeSection: null,
      activeSectionId: null,
      assessmentMessages: [],
      blockingMessage: screenState === AppState.PLANNING ? 'Creazione Piano Studi...' : null,
      confirmPlanGeneration: async () => setScreenState(AppState.PLANNING),
      currentProjectId,
      learningPlan: null,
      quiz: [],
      savedProjects: [],
      screenState,
      sectionContent: '',
      syllabus: [],
      workflowState: {
        assessment: { status: 'idle' },
        loadSection: { status: 'idle' },
        planning: { status: 'idle' },
        syllabus: { status: 'idle' },
      },
      openProject: async () => {
        const opening = beforeOpenProject();
        if (opening) await opening;
        setCurrentProjectId('course');
        setScreenState(AppState.READING);
        return { outcome: 'opened' };
      },
      goToLibrary: async () => {
        stopReaderAudio(true);
        setScreenState(AppState.LIBRARY);
      },
    };
  },
}));
vi.mock('../../hooks/workspace/useWorkspaceDomain.ts', () => ({ useWorkspaceDomain: () => ({}) }));
vi.mock('../../hooks/library/useProjectLibrary.ts', () => ({
  useProjectLibrary: () => ({ projectSyncState: { kind: 'idle' } }),
}));
vi.mock('../../hooks/library/useLibraryAssistantChat.ts', () => ({
  useLibraryAssistantChat: () => ({}),
}));
vi.mock('../../app/useInitialSectionAutoOpen.ts', () => ({
  useInitialSectionAutoOpen: () => ({ isNotesDialogOpen: false }),
}));
vi.mock('../../hooks/workspace/useWorkspaceFileActions.ts', () => ({
  useWorkspaceFileActions: () => ({}),
}));
vi.mock('../../hooks/workspace/useWorkspaceReaderActions.ts', () => ({
  useWorkspaceReaderActions: () => ({}),
}));
vi.mock('../../hooks/library/useLearningActivity.ts', () => ({
  useStudyTimeTracking: () => undefined,
}));
vi.mock('../../hooks/workspace/useSyncIndicator.ts', () => ({
  useSyncIndicator: () => ({ syncState: null }),
}));
vi.mock('../../services/workspace/workflow.ts', () => ({
  selectBlockingProgress: () => undefined,
  selectBlockingReasoning: () => undefined,
}));

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => new EventTarget());
  globalThis.history.replaceState({}, '', '/');
});

test('preloads the Reader during course open and activates hooks only in the Reader', async () => {
  document.documentElement.classList.remove('dark');
  localStorage.setItem(
    UI_PREFERENCES_KEY,
    JSON.stringify({
      isDarkMode: false,
      preferredTtsVoice: 'Puck',
      playbackRate: 1.25,
      lastAudioTab: 'ambiente',
      settingsPanelExpandedSections: [],
    })
  );
  const app = render(<AppContent />);

  const openCourse = screen.getByRole('button', { name: 'Open course' });
  const readerModules = [loadContext, loadTts, loadPicker];
  const readerHooks = [mountContext, mountTts, mountPicker];
  for (const load of [...readerModules, ...readerHooks]) expect(load).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Toggle theme' }));
  expect(document.documentElement).toHaveClass('dark');
  expect(readUiPreferences(localStorage)).toEqual({
    isDarkMode: true,
    preferredTtsVoice: 'Puck',
    playbackRate: 1.25,
    lastAudioTab: 'ambiente',
    settingsPanelExpandedSections: [],
  });

  let finishOpening = () => {};
  const opening = new Promise<void>(resolve => {
    finishOpening = resolve;
  });
  beforeOpenProject.mockReturnValueOnce(opening);
  fireEvent.click(openCourse);
  await act(async () => vi.dynamicImportSettled());
  expect(openCourse).toBeVisible();
  for (const load of readerModules) expect(load).toHaveBeenCalledTimes(1);
  for (const mount of readerHooks) expect(mount).not.toHaveBeenCalled();
  await act(async () => finishOpening());
  expect(await screen.findByText('Puck at 1.25')).toBeVisible();
  for (const load of readerModules) expect(load).toHaveBeenCalledTimes(1);
  for (const mount of readerHooks) expect(mount).toHaveBeenCalled();
  expect(getFeedbackDiagnosticsSnapshot().productContext?.surface).toBe('reader');
  fireEvent.click(screen.getByRole('button', { name: 'Open answer' }));
  await waitFor(() =>
    expect(getFeedbackDiagnosticsSnapshot().productContext?.surface).toBe('contextual-chat')
  );
  const resizeHandle = screen.getByRole('button', { name: 'Resize answer panel' });
  Object.assign(resizeHandle, { setPointerCapture: vi.fn() });
  fireEvent.pointerDown(resizeHandle, { pointerId: 1, clientX: 200, clientY: 200 });
  fireEvent.pointerMove(globalThis.window, { pointerId: 1, clientX: 160, clientY: 230 });
  fireEvent.pointerUp(globalThis.window, { pointerId: 1 });
  expect(screen.getByText('Answer panel 552 × 574')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Reset playback rate' }));
  expect(readUiPreferences(localStorage)?.playbackRate).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Set music volume' }));

  const readerRenderCounts = readerHooks.map(mount => mount.mock.calls.length);
  fireEvent.click(screen.getByRole('button', { name: 'Back to Home' }));
  expect(await screen.findByRole('button', { name: 'Open course' })).toBeVisible();
  expect(closeAnswer).toHaveBeenCalledTimes(1);
  expect(stopAudio).toHaveBeenCalledWith(true);
  expect(readerHooks.map(mount => mount.mock.calls.length)).toEqual(readerRenderCounts);
  expect(getFeedbackDiagnosticsSnapshot().productContext?.surface).toBe('home');
  expect(document.documentElement).toHaveClass('dark');
  vi.stubGlobal('innerHeight', 580);
  fireEvent.click(screen.getByRole('button', { name: 'Open course' }));
  expect(await screen.findByText('Music volume 40')).toBeVisible();
  expect(screen.getByText('Answer panel 552 × 548')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Back to Home' }));

  app.unmount();
  render(<AppContent />);
  expect(document.documentElement).toHaveClass('dark');
  expect(readUiPreferences(localStorage)?.preferredTtsVoice).toBe('Puck');
  globalThis.history.replaceState({}, '', '/');
  document.documentElement.classList.remove('dark');
});

test.each([false, true])('shows planning progress with dark mode %s', isDarkMode => {
  localStorage.setItem(UI_PREFERENCES_KEY, JSON.stringify({ isDarkMode }));
  render(<AppContent />);

  expect(document.documentElement.classList.contains('dark')).toBe(isDarkMode);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm course plan' }));
  const planning = screen.getByRole('main');
  expect(planning).toContainElement(screen.getByRole('heading', { name: /Corso in preparazione/ }));
  expect(screen.getByRole('status')).toHaveTextContent('Creazione Piano Studi...');
  expect(screen.queryByText(/^Caricamento\.\.\.$/)).not.toBeInTheDocument();
});

test.each([false, true])('shows the cold Reader shell with dark mode %s', async isDarkMode => {
  vi.resetModules();
  const { default: CourseApp } = await import('../../app/AppContent.tsx');
  localStorage.setItem(UI_PREFERENCES_KEY, JSON.stringify({ isDarkMode }));
  render(<CourseApp />);

  expect(document.documentElement.classList.contains('dark')).toBe(isDarkMode);
  fireEvent.click(screen.getByRole('button', { name: 'Open course' }));
  expect(screen.getByRole('main')).toHaveAttribute('aria-busy', 'true');
  const openingStatus = screen.getByRole('status');
  expect(openingStatus).toHaveTextContent('Apertura progetto...');
  expect(screen.queryByText(/^Caricamento\.\.\.$/)).not.toBeInTheDocument();
  await act(async () => vi.dynamicImportSettled());
  expect(await screen.findByRole('button', { name: 'Back to Home' })).toBeVisible();
  expect(openingStatus).not.toBeInTheDocument();
});
