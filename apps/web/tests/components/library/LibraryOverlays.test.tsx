// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { useAppDialogs } from '../../../app/useAppDialogs.tsx';
import HomeChatComposer, {
  type HomeChatSurfaceState,
} from '../../../components/library/HomeChatComposer.tsx';
import { setAccountLocale } from '../../../i18n/uiMessages.ts';
import type { LibraryContextRef } from '../../../types.ts';
import { buildLibraryTree } from '../../../utils/library/tree.ts';

const libraryTree = buildLibraryTree({
  folders: [],
  placements: [],
  projects: [
    {
      id: 'course',
      title: 'Sample course',
      sourceKind: 'document',
      createdAt: '',
      updatedAt: '',
      lastOpenedAt: '',
      lessonCount: 1,
      completedCount: 0,
      exerciseCount: 0,
      completedExercises: 0,
      hasSourceFile: false,
      coverLabel: 'PDF',
    },
  ],
});

const ignore = () => {};

function Composer({ mobile = false }: { mobile?: boolean }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [surface, setSurface] = useState<HomeChatSurfaceState>(null);
  const [webSearch, setWebSearch] = useState(false);
  const [sources, setSources] = useState<LibraryContextRef[]>([]);
  return (
    <HomeChatComposer
      activeSurface={surface}
      assessmentComplete={false}
      assessmentMessages={[]}
      homeChatMode="library-query"
      inputRef={inputRef}
      isLibraryLoading={false}
      isLoading={false}
      isMobileViewport={mobile}
      libraryAttachedContextRefs={sources}
      libraryGenerateArtifacts={false}
      libraryTree={libraryTree}
      libraryWebSearch={webSearch}
      onActiveSurfaceChange={setSurface}
      onClearPendingFile={ignore}
      onLibraryGenerateArtifactsChange={ignore}
      onLibraryMessageSend={ignore}
      onLibraryWebSearchChange={setWebSearch}
      onSendAssessmentMessage={async () => {}}
      onToggleLibraryContextRef={source => setSources([source])}
      onUploadSourceClick={ignore}
      pendingFileName={null}
      viewportHeight={null}
    />
  );
}

function Confirmation({ onDelete }: { onDelete: () => void }) {
  const { appOverlays, notify, requestConfirmation } = useAppDialogs();
  return (
    <>
      <button
        type="button"
        onClick={async () => {
          if (
            await requestConfirmation({
              title: 'Delete sample course?',
              message: 'This removes it from the library.',
              confirmLabel: 'Delete',
            })
          )
            onDelete();
        }}
      >
        Remove course
      </button>
      <button type="button" onClick={() => notify('Export failed.')}>
        Report export failure
      </button>
      {appOverlays}
    </>
  );
}

beforeEach(() => {
  setAccountLocale('en');
  return () => setAccountLocale(null);
});

test('names the destructive modal and cancels without deleting on a native close request', async () => {
  const showModal = vi.spyOn(HTMLDialogElement.prototype, 'showModal');
  const close = vi.spyOn(HTMLDialogElement.prototype, 'close');
  const onDelete = vi.fn();
  render(<Confirmation onDelete={onDelete} />);
  const opener = screen.getByRole('button', { name: 'Remove course' });
  await userEvent.click(opener);
  const dialog = screen.getByRole('dialog', { name: 'Delete sample course?' });
  expect(showModal.mock.instances).toContain(dialog);
  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  expect(dialog).not.toBeInTheDocument();
  expect(close.mock.instances).toContain(dialog);
  expect(onDelete).not.toHaveBeenCalled();

  await userEvent.click(opener);
  await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
  expect(onDelete).toHaveBeenCalledOnce();
});

test.each([
  0, 1_000,
])('gives a notification the full visible lifetime when a modal covers it after %i ms', elapsedBeforeModal => {
  const visibleLifetime = 5_200;
  vi.useFakeTimers();
  try {
    render(<Confirmation onDelete={ignore} />);
    const reportFailure = () =>
      fireEvent.click(screen.getByRole('button', { name: 'Report export failure' }));
    if (elapsedBeforeModal) {
      reportFailure();
      act(() => vi.advanceTimersByTime(elapsedBeforeModal));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Remove course' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete sample course?' });
    if (!elapsedBeforeModal) reportFailure();
    act(() => vi.advanceTimersByTime(visibleLifetime));
    expect(screen.getByText('Export failed.')).toBeInTheDocument();
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    act(() => vi.advanceTimersByTime(visibleLifetime - elapsedBeforeModal - 1));
    expect(screen.getByText('Export failed.')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText('Export failed.')).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  ['Open library tools', 'Answer preferences'],
  ['Open the library context browser', 'Library context'],
])('opens and cancels the mobile %s sheet as a native modal', async (triggerName, dialogName) => {
  const showModal = vi.spyOn(HTMLDialogElement.prototype, 'showModal');
  render(<Composer mobile />);
  const opener = screen.getByRole('button', { name: triggerName });
  await userEvent.click(opener);
  const dialog = screen.getByRole('dialog', { name: dialogName });
  expect(showModal.mock.instances).toContain(dialog);
  const preventPageEscape = vi.fn((event: KeyboardEvent) => event.preventDefault());
  const listener = new AbortController();
  globalThis.addEventListener('keydown', preventPageEscape, { signal: listener.signal });
  try {
    expect(fireEvent.keyDown(dialog, { key: 'Escape' })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(true);
    expect(preventPageEscape).not.toHaveBeenCalled();
  } finally {
    listener.abort();
  }
  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  expect(dialog).not.toBeInTheDocument();
  expect(opener).toHaveAttribute('aria-expanded', 'false');
});

test('operates desktop tool toggles by keyboard and returns focus on Escape', async () => {
  const user = userEvent.setup();
  render(<Composer />);
  const opener = screen.getByRole('button', { name: 'Open library tools' });
  opener.focus();
  await user.keyboard('{Enter}');
  const panel = screen.getByRole('dialog', { name: 'Library tools' });
  const search = within(panel).getByRole('button', { name: /Search the web/ });
  expect(search).toHaveFocus();
  await user.keyboard(' ');
  expect(search).toHaveAttribute('aria-pressed', 'true');
  await user.tab();
  expect(within(panel).getByRole('button', { name: /Generate visual artifacts/ })).toHaveFocus();
  const pageEscape = vi.fn();
  const listener = new AbortController();
  globalThis.addEventListener('keydown', pageEscape, { signal: listener.signal });
  try {
    await user.keyboard('{Escape}');
    expect(pageEscape).not.toHaveBeenCalled();
  } finally {
    listener.abort();
  }
  expect(panel).not.toBeInTheDocument();
  expect(opener).toHaveAccessibleName('Open library tools');
  expect(opener).toHaveAccessibleDescription('1');
  expect(opener).toHaveFocus();
});

test('tabs through desktop Sources controls and toggles a course using Space', async () => {
  const user = userEvent.setup();
  render(<Composer />);
  const draft = screen.getByRole('textbox');
  await user.type(draft, 'Keep this draft');
  const opener = screen.getByRole('button', { name: 'Open the library context browser' });
  opener.focus();
  await user.keyboard('{Enter}');
  const panel = screen.getByRole('dialog', { name: 'Library context' });
  expect(within(panel).getByRole('button', { name: 'Close context selector' })).toHaveFocus();
  await user.tab();
  expect(within(panel).getByRole('button', { name: /Attach files/ })).toHaveFocus();
  await user.tab();
  const course = within(panel).getByRole('checkbox', { name: 'Sample course' });
  expect(course).toHaveFocus();
  await user.keyboard(' ');
  expect(course).toBeChecked();
  await user.keyboard('{Enter}');
  expect(draft).toHaveValue('Keep this draft');
  await user.keyboard('{Escape}');
  expect(panel).not.toBeInTheDocument();
  expect(opener).toHaveAccessibleName('Open the library context browser');
  expect(opener).toHaveAccessibleDescription('1');
  expect(opener).toHaveFocus();

  await user.keyboard('{Enter}');
  within(screen.getByRole('dialog', { name: 'Library context' }))
    .getByRole('button', { name: 'Close context selector' })
    .blur();
  await user.keyboard('{Escape}');
  expect(opener).toHaveFocus();

  await user.keyboard('{Enter}');
  await user.tab();
  await user.tab();
  await user.tab();
  expect(screen.getByRole('button', { name: 'Open library tools' })).toHaveFocus();
  expect(screen.queryByRole('dialog', { name: 'Library context' })).not.toBeInTheDocument();
});

test('keeps the active chat panel operable when the viewport widens', async () => {
  const user = userEvent.setup();
  const { rerender } = render(<Composer mobile />);
  const opener = screen.getByRole('button', { name: 'Open library tools' });
  await user.click(opener);
  rerender(<Composer />);
  const panel = screen.getByRole('dialog', { name: 'Library tools' });
  expect(within(panel).getByRole('button', { name: /Search the web/ })).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(opener).toHaveFocus();
});
