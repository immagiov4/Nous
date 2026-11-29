import {
  lazy,
  type MouseEvent,
  memo,
  type RefObject,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  READER_MOBILE_TOP_FADE_ALPHA_PROPERTY,
  READER_MOBILE_TOP_FADE_SCROLL_RANGE_PX,
  READER_SIDEBAR_WIDTH_PX,
} from '../../constants/layout.ts';
import { unlockLessonPlaybackAudio } from '../../hooks/reader/useLessonPlayback.ts';
import { useMobileKeyboardOffset } from '../../hooks/useMobileKeyboardOffset.ts';
import { LessonPlaybackAudio } from '../../utils/reader/lessonPlaybackAudio.ts';
import type { WorkspaceReaderShellProps } from './shell/types.ts';
import WorkspaceReaderBanners from './shell/WorkspaceReaderBanners.tsx';
import WorkspaceReaderContent from './shell/WorkspaceReaderContent.tsx';
import WorkspaceReaderHeader from './shell/WorkspaceReaderHeader.tsx';
import WorkspaceReaderOverlays from './shell/WorkspaceReaderOverlays.tsx';
import WorkspaceReaderSidebar from './shell/WorkspaceReaderSidebar.tsx';

const LessonPlayer = lazy(() => import('./playback/LessonPlayer.tsx'));

function isLessonPlayable(
  content: WorkspaceReaderShellProps['content'],
  header: WorkspaceReaderShellProps['header']
) {
  return (
    !content.activeExercise &&
    !content.isLoading &&
    !header.isLoading &&
    Boolean(content.sectionContent.trim() || content.sectionContentBlocks?.length)
  );
}

function useReaderPlaybackSession(lessonKey: string | null, canPlayLesson: boolean) {
  const prewarmSession = useMemo(
    () => (lessonKey && canPlayLesson ? { current: new LessonPlaybackAudio() } : null),
    [lessonKey, canPlayLesson]
  );
  const [player, setPlayer] = useState<{
    lessonKey: string;
    audioSessionRef: RefObject<LessonPlaybackAudio> | null;
    opener: HTMLButtonElement | null;
  } | null>(null);
  const activePlayer = lessonKey && player?.lessonKey === lessonKey ? player : null;
  const audioSessionRef = activePlayer ? activePlayer.audioSessionRef : prewarmSession;
  const playerOpen = Boolean(activePlayer?.audioSessionRef);
  const activeAudioSession = useRef<LessonPlaybackAudio | null>(null);
  useEffect(() => {
    const session = audioSessionRef?.current ?? null;
    const activeSession = activeAudioSession;
    activeSession.current = session;
    return () => {
      activeSession.current = null;
      // A development effect reconnect can reclaim the same session before this runs.
      queueMicrotask(() => {
        if (activeSession.current !== session) session?.close();
      });
    };
  }, [audioSessionRef]);
  const open = (opener: HTMLButtonElement) => {
    if (!lessonKey) return;
    const session = audioSessionRef ?? { current: new LessonPlaybackAudio() };
    unlockLessonPlaybackAudio(session.current);
    setPlayer({ lessonKey, audioSessionRef: session, opener });
  };
  const close = () => {
    if (lessonKey) setPlayer({ lessonKey, audioSessionRef: null, opener: null });
  };
  return { audioSessionRef, playerOpen, opener: activePlayer?.opener, open, close };
}

const WorkspaceReaderShell = memo(function WorkspaceReaderShell({
  banners,
  content,
  displayMode = 'application',
  header,
  overlays,
  shouldUseDesktopSidebar,
  sidebar,
}: WorkspaceReaderShellProps) {
  useAppLocale();
  const sectionId = sidebar.activeSectionId;
  const projectId = content.projectId;
  const lessonKey =
    projectId && sectionId ? JSON.stringify([projectId, sectionId, content.sectionContent]) : null;
  const canPlayLesson = isLessonPlayable(content, header);
  const player = useReaderPlaybackSession(lessonKey, canPlayLesson);
  const hasBanners = Boolean(
    banners.lessonError ||
      banners.needsSourceFile ||
      banners.storageError ||
      banners.pdfMappingWarning
  );
  const openPlayer = (event: MouseEvent<HTMLButtonElement>) => {
    if (!lessonKey || !canPlayLesson) return;
    header.tts.onStop();
    overlays.onCloseContextAnswer();
    overlays.onCloseContextMenu();
    player.open(event.currentTarget);
  };
  const { viewportHeight } = useMobileKeyboardOffset();

  useEffect(() => {
    if (displayMode === 'embedded' || !header.isMobileViewport || hasBanners) {
      return;
    }

    const scrollContainer = content.scrollContainerRef.current;
    if (!scrollContainer) {
      return;
    }

    let previousFadeAlpha = '';
    const handleScroll = () => {
      const fadeProgress = Math.min(
        scrollContainer.scrollTop / READER_MOBILE_TOP_FADE_SCROLL_RANGE_PX,
        1
      );
      const fadeAlpha = (1 - fadeProgress).toFixed(3);
      if (fadeAlpha === previousFadeAlpha) {
        return;
      }

      previousFadeAlpha = fadeAlpha;
      scrollContainer.style.setProperty(READER_MOBILE_TOP_FADE_ALPHA_PROPERTY, fadeAlpha);
    };

    handleScroll();
    scrollContainer.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      scrollContainer.removeEventListener('scroll', handleScroll);
      scrollContainer.style.removeProperty(READER_MOBILE_TOP_FADE_ALPHA_PROPERTY);
    };
  }, [content.scrollContainerRef, displayMode, hasBanners, header.isMobileViewport]);

  useLayoutEffect(() => {
    if (displayMode === 'embedded' || typeof document === 'undefined') {
      return;
    }

    const html = document.documentElement;
    const body = document.body;
    const previousHtmlOverflow = html.style.overflow;
    const previousBodyOverflow = body.style.overflow;
    const previousHtmlOverscroll = html.style.overscrollBehavior;
    const previousBodyOverscroll = body.style.overscrollBehavior;

    html.style.overflow = 'hidden';
    body.style.overflow = 'hidden';
    html.style.overscrollBehavior = 'none';
    body.style.overscrollBehavior = 'none';

    return () => {
      html.style.overflow = previousHtmlOverflow;
      body.style.overflow = previousBodyOverflow;
      html.style.overscrollBehavior = previousHtmlOverscroll;
      body.style.overscrollBehavior = previousBodyOverscroll;
    };
  }, [displayMode]);

  useLayoutEffect(() => {
    if (displayMode === 'embedded' || typeof globalThis.window === 'undefined') {
      return;
    }

    const resetScrollPosition = () => {
      globalThis.window.scrollTo(0, 0);
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
      content.scrollContainerRef.current?.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    };

    // The reader swaps from document scrolling to an internal scroll container; resetting once now
    // and once after layout prevents the previous screen position from leaking into the lesson view.
    resetScrollPosition();
    const frameId = globalThis.window.requestAnimationFrame(resetScrollPosition);

    return () => {
      globalThis.window.cancelAnimationFrame(frameId);
    };
  }, [content.scrollContainerRef, displayMode]);

  const isEmbedded = displayMode === 'embedded';
  const sidebarModel = isEmbedded ? { ...sidebar, placement: 'container' as const } : sidebar;
  const contentModel = isEmbedded ? { ...content, scrollMode: 'document' as const } : content;
  const viewportHeightStyle = viewportHeight === null ? '100dvh' : `${viewportHeight}px`;
  const embeddedClassName = `${header.isDarkMode ? 'dark ' : ''}min-h-[34rem] overflow-visible`;

  return (
    <div
      data-reader-display-mode={displayMode}
      className={`relative flex max-w-full overscroll-none bg-paper-light font-sans transition-colors duration-300 dark:bg-paper-dark ${
        isEmbedded ? embeddedClassName : 'h-screen overflow-hidden'
      }`}
      style={
        isEmbedded
          ? undefined
          : {
              height: viewportHeightStyle,
              maxHeight: viewportHeightStyle,
            }
      }
    >
      {!header.isMobileViewport ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-16 bg-white/80 backdrop-blur dark:bg-zinc-800/80"
        />
      ) : null}
      <WorkspaceReaderSidebar {...sidebarModel} onPlayLesson={openPlayer} />

      <div
        className="relative flex min-h-0 min-w-0 max-w-full flex-1 flex-col overflow-x-hidden bg-paper-light transition-[margin] duration-300 dark:bg-paper-dark"
        style={{ marginLeft: shouldUseDesktopSidebar ? READER_SIDEBAR_WIDTH_PX : 0 }}
      >
        <WorkspaceReaderHeader
          {...header}
          reserveSpace={hasBanners}
          onPlayLesson={canPlayLesson ? openPlayer : undefined}
        />
        <WorkspaceReaderBanners {...banners} />
        <div
          data-reader-content-layer="true"
          className="relative flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <WorkspaceReaderContent {...contentModel} hasFloatingHeader={!hasBanners} />
          <WorkspaceReaderOverlays {...overlays} />
        </div>
      </div>
      {player.audioSessionRef && projectId && sectionId ? (
        <Suspense fallback={null}>
          <LessonPlayer
            key={lessonKey}
            sectionId={sectionId}
            projectId={projectId}
            content={content}
            overlays={overlays}
            tts={header.tts}
            open={player.playerOpen}
            autoPlay={player.playerOpen}
            audioSessionRef={player.audioSessionRef}
            opener={player.opener}
            onClose={player.close}
          />
        </Suspense>
      ) : null}
    </div>
  );
});

export default WorkspaceReaderShell;

import { useAppLocale } from '../../hooks/useAppLocale.ts';
