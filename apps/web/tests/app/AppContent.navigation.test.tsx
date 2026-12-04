// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { expect, test, vi } from 'vitest';
import AppContent from '../../app/AppContent.tsx';
import { AppState } from '../../types.ts';

const { loadReader } = vi.hoisted(() => ({ loadReader: vi.fn() }));

vi.mock('../../components/workspace/ReadingScreenContainer.tsx', () => {
  loadReader();
  return {
    ReadingScreenContainer: ({ controller }: { controller: { goToLibrary(): void } }) => (
      <button type="button" onClick={controller.goToLibrary}>
        Back to Home
      </button>
    ),
  };
});
vi.mock('../../components/library/LibraryScreenContainer.tsx', () => ({
  LibraryScreenContainer: ({ controller }: { controller: { openProject(): void } }) => (
    <button type="button" onClick={controller.openProject}>
      Open course
    </button>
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
  }: {
    controllerState: [AppState, (screen: AppState) => void];
  }) => ({
    assessmentMessages: [],
    currentProjectId: 'course',
    savedProjects: [],
    screenState,
    workflowState: {
      assessment: { status: 'idle' },
      planning: { status: 'idle' },
      syllabus: { status: 'idle' },
    },
    openProject: () => setScreenState(AppState.READING),
    goToLibrary: () => setScreenState(AppState.LIBRARY),
  }),
}));
vi.mock('../../hooks/workspace/useWorkspaceDomain.ts', () => ({ useWorkspaceDomain: () => ({}) }));
vi.mock('../../hooks/library/useProjectLibrary.ts', () => ({
  useProjectLibrary: () => ({ projectSyncState: { kind: 'idle' } }),
}));
vi.mock('../../hooks/library/useLibraryAssistantChat.ts', () => ({
  useLibraryAssistantChat: () => ({}),
}));
vi.mock('../../hooks/workspace/useWorkspaceReaderState.ts', () => ({
  useWorkspaceReaderState: () => ({ readerChrome: {}, readerContext: {}, ttsPlayer: {} }),
}));
vi.mock('../../hooks/workspace/useUiPreferencesPersistence.ts', () => ({
  useUiPreferencesPersistence: () => undefined,
}));
vi.mock('../../hooks/workspace/useWorkspaceFileActions.ts', () => ({
  useWorkspaceFileActions: () => ({}),
}));
vi.mock('../../hooks/workspace/useWorkspaceNavigation.ts', () => ({
  useWorkspaceNavigation: () => ({}),
}));
vi.mock('../../services/workspace/workflow.ts', () => ({
  selectBlockingProgress: () => undefined,
  selectBlockingReasoning: () => undefined,
}));

test('loads the reader when opening a course and returns to Home', async () => {
  const scrollTo = vi.spyOn(globalThis, 'scrollTo').mockImplementation(() => {});
  try {
    render(<AppContent />);

    const openCourse = screen.getByRole('button', { name: 'Open course' });
    expect(loadReader).not.toHaveBeenCalled();

    fireEvent.click(openCourse);
    fireEvent.click(await screen.findByRole('button', { name: 'Back to Home' }));
    expect(loadReader).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Open course' })).toBeVisible();
  } finally {
    scrollTo.mockRestore();
  }
});
