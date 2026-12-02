import {
  appendStudioSpeech,
  type LessonPlaybackBlock,
  playbackNonProseVisuals,
  resolvePlaybackNarration,
  segmentLessonPlayback,
} from '@shared/playback/lessonPlayback';
import { LESSON_SCENE_DIAGRAM_TYPES } from '@shared/playback/lessonScene';
import type { PlaybackQuestionContext } from '@shared/playback/playbackQuestionContext';
import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import { ArrowLeft, Check, RotateCcw, RotateCw } from 'lucide-react';
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useLessonPlayback } from '../../../hooks/reader/useLessonPlayback.ts';
import { useMobileKeyboardOffset } from '../../../hooks/useMobileKeyboardOffset.ts';
import { useSpeechInput } from '../../../hooks/useSpeechInput.ts';
import { translateUiMessage as t } from '../../../i18n/uiMessages.ts';
import { resolveSelectedSegments } from '../../../utils/learning/sectionAnnotationProjection.ts';
import { useShouldAnimate } from '../../../utils/motion/useShouldAnimate.ts';
import { playbackSentenceSelector } from '../../../utils/reader/lessonPlayback.ts';
import type { LessonPlaybackAudio } from '../../../utils/reader/lessonPlaybackAudio.ts';
import { waitForPlaybackCancellation } from '../../../utils/reader/lessonPlaybackBuffer.ts';
import {
  type MermaidRenderCache,
  MermaidRenderCacheContext,
  prewarmPlaybackMermaid,
  renderMermaidDiagram,
} from '../../../utils/visuals/mermaidRenderer.ts';
import {
  getStoredLessonVisualCode,
  getStoredLessonVisualKind,
  getStoredLessonVisualScene,
} from '../../../utils/visuals/storedLessonVisual.ts';
import { prepareSceneDiagrams } from '../../shared/lessonScene/SceneDiagram.tsx';
import { appendSpeechTranscription } from '../../shared/SpeechInputButton.tsx';
import ContextMenu from '../ContextMenu.tsx';
import ContextAnswerPanel from '../shell/ContextAnswerPanel.tsx';
import type {
  ContextAnswerState,
  WorkspaceReaderContentModel,
  WorkspaceReaderOverlaysModel,
  WorkspaceReaderTtsModel,
} from '../shell/types.ts';
import { PlaybackPlayButton, PlaybackTimeline, PlaybackVoiceSpeed } from '../UnifiedAudioPanel.tsx';
import LessonPlaybackStage from './LessonPlaybackStage.tsx';

const NOTE_SAVED_MS = 3_000;
const SKIP_SECONDS = 5;
// Height of the single-row floating composer (40px buttons, 6px padding, 1px border), so the
// playback controls and the Space hint share its axis on desktop.
const COMPOSER_BAR_HEIGHT = 'md:h-[3.375rem]';
const noAction = () => {};

function playbackDiagramSources(
  blocks: readonly LessonPlaybackBlock[],
  visualsById: WorkspaceReaderContentModel['activeSectionGeneratedVisualsById']
) {
  const narrations = blocks.map(block => resolvePlaybackNarration(block));
  const visuals = narrations.flatMap(playbackNonProseVisuals);
  const stored = visuals
    .filter(visual => visual.kind === 'generated-visual')
    .flatMap(visual => {
      const source = visualsById?.[visual.visualId];
      return source ? [source] : [];
    });
  const scenes = [
    ...narrations.flatMap(block => [
      ...(block.prepared?.scene ? [block.prepared.scene] : []),
      ...(block.prepared?.sections?.map(section => section.scene) ?? []),
    ]),
    ...visuals.filter(visual => visual.kind === 'scene').map(visual => visual.scene),
    ...stored.flatMap(visual => {
      const scene = getStoredLessonVisualScene(visual);
      return scene ? [scene] : [];
    }),
  ].filter(scene => LESSON_SCENE_DIAGRAM_TYPES.has(scene.type));
  const codes = new Set([
    ...visuals.filter(visual => visual.kind === 'mermaid').map(visual => visual.code),
    ...stored.flatMap(visual => {
      const code =
        getStoredLessonVisualKind(visual) === 'mermaid' ? getStoredLessonVisualCode(visual) : null;
      return code ? [code] : [];
    }),
  ]);
  return { scenes, codes };
}

interface SpokenFollowUpQuestion {
  readonly id: string;
  readonly text: string;
}

/** Connects the conversation generation state and spoken questions to the player. */
function ConversationBridge({
  blocked,
  question,
  send,
  deliver,
}: Readonly<{
  blocked: boolean;
  question: SpokenFollowUpQuestion | null;
  send: (text: string) => void;
  deliver: (question: SpokenFollowUpQuestion, send: (text: string) => void) => void;
}>) {
  useEffect(() => {
    if (question && !blocked) deliver(question, send);
  }, [blocked, deliver, question, send]);
  return null;
}

function AnswerPanelTransition({
  children,
  shouldAnimate,
}: Readonly<{
  children: ReactNode;
  shouldAnimate: boolean;
}>) {
  const isPresent = useIsPresent();
  return (
    <motion.div
      className="absolute inset-x-0 bottom-full mb-2.5 rounded-2xl"
      inert={!isPresent || undefined}
      aria-hidden={!isPresent || undefined}
      initial={{ height: shouldAnimate ? 0 : 'auto', opacity: shouldAnimate ? 0 : 1 }}
      animate={{ height: 'auto', opacity: 1 }}
      exit={{ height: 0, opacity: 0 }}
      transition={{ duration: shouldAnimate ? 0.2 : 0, ease: 'easeOut' }}
      style={{ overflow: 'hidden' }}
    >
      {children}
    </motion.div>
  );
}

type LessonPlayerProps = Readonly<{
  sectionId: string;
  projectId: string;
  content: WorkspaceReaderContentModel;
  overlays: Pick<
    WorkspaceReaderOverlaysModel,
    | 'contextAnswerSize'
    | 'libraryAssistantDataSource'
    | 'currentLessonArtifactPayloads'
    | 'onOpenLibraryReference'
    | 'onSaveConversationNote'
    | 'onUpdateConversationNote'
    | 'onSaveArtifactToLesson'
    | 'onReplaceArtifactInLesson'
  >;
  tts: Pick<
    WorkspaceReaderTtsModel,
    'currentVoice' | 'playbackRate' | 'availableVoices' | 'onVoiceChange' | 'onSpeedChange'
  >;
  onClose: () => void;
  opener?: HTMLButtonElement | null;
  autoPlay?: boolean;
  open?: boolean;
  audioSessionRef?: RefObject<LessonPlaybackAudio>;
}>;

export default function LessonPlayer({
  content,
  projectId,
  sectionId,
  tts,
  open = true,
  audioSessionRef,
  ...dialogProps
}: LessonPlayerProps) {
  const sourceBlocks = useMemo(
    () =>
      content.sectionContentBlocks?.length
        ? content.sectionContentBlocks
        : [{ type: 'markdown' as const, markdown: content.sectionContent }],
    [content.sectionContentBlocks, content.sectionContent]
  );
  const savedVisuals = content.activeSectionGeneratedVisualsById;
  const initialBlocks = useMemo(
    () =>
      segmentLessonPlayback(sourceBlocks).map(block =>
        appendStudioSpeech(block, id => {
          const visual = savedVisuals?.[id];
          return visual && getStoredLessonVisualScene(visual);
        })
      ),
    [sourceBlocks, savedVisuals]
  );
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [dialogMounted] = useState(() => {
    let markMounted = () => {};
    const ready = new Promise<void>(resolve => {
      markMounted = resolve;
    });
    return { ready, markMounted };
  });
  const [diagramCache] = useState<MermaidRenderCache>(() => new Map());
  const diagramWarmup = useRef<ReturnType<typeof prewarmPlaybackMermaid> | null>(null);
  useEffect(() => {
    const { scenes, codes } = playbackDiagramSources(initialBlocks, savedVisuals);
    diagramWarmup.current = scenes.length || codes.size ? prewarmPlaybackMermaid() : null;
  }, [initialBlocks, savedVisuals]);
  const visualInputs = useRef({
    visuals: content.activeSectionGeneratedVisualsById,
    isDarkMode: content.isDarkMode,
  });
  useLayoutEffect(() => {
    visualInputs.current = {
      visuals: content.activeSectionGeneratedVisualsById,
      isDarkMode: content.isDarkMode,
    };
  }, [content.activeSectionGeneratedVisualsById, content.isDarkMode]);
  const prepareVisuals = useCallback(
    async (blocks: readonly LessonPlaybackBlock[], signal: AbortSignal) => {
      signal.throwIfAborted();
      // Progressive preparation can introduce a diagram absent from the starting snapshot.
      const { scenes, codes } = playbackDiagramSources(blocks, visualInputs.current.visuals);
      if (!scenes.length && !codes.size) return;
      // Draw a newly prepared diagram directly so a synthetic probe cannot block it.
      const warmup = diagramWarmup.current;
      if (warmup) {
        await waitForPlaybackCancellation(warmup.wait, signal);
        if (!warmup.canPrepare()) return;
      }
      await waitForPlaybackCancellation(dialogMounted.ready, signal);
      const parent = dialogRef.current?.querySelector<HTMLElement>('.lesson-player-stage');
      if (!parent) throw new Error('Playback stage must be mounted before preparing diagrams');
      const report = (error: unknown) => {
        signal.throwIfAborted();
        console.error('Lesson diagram preparation failed.', error);
      };
      await prepareSceneDiagrams({ scenes, parent, cache: diagramCache, signal }).catch(report);
      for (const code of codes) {
        signal.throwIfAborted();
        await renderMermaidDiagram(
          code,
          visualInputs.current.isDarkMode,
          signal,
          diagramCache
        ).catch(report);
      }
    },
    [diagramCache, dialogMounted]
  );
  const playback = useLessonPlayback({
    projectId,
    sectionId,
    voice: tts.currentVoice,
    speed: tts.playbackRate,
    initialBlocks,
    prewarm: !open,
    audioSessionRef,
    prepareVisuals,
  });
  return open ? (
    <LessonPlayerDialog
      {...dialogProps}
      content={content}
      projectId={projectId}
      sectionId={sectionId}
      tts={tts}
      sourceBlocks={sourceBlocks}
      initialBlocks={initialBlocks}
      playback={playback}
      pendingStageTime={playback.loading ? playback.time : 0}
      dialogRef={dialogRef}
      onMounted={dialogMounted.markMounted}
      diagramCache={diagramCache}
    />
  ) : null;
}

function LessonPlayerDialog({
  content,
  projectId,
  sectionId,
  overlays,
  tts,
  onClose,
  opener,
  autoPlay = true,
  sourceBlocks,
  initialBlocks,
  playback,
  pendingStageTime,
  dialogRef,
  onMounted,
  diagramCache,
}: Omit<LessonPlayerProps, 'open' | 'audioSessionRef'> & {
  initialBlocks: readonly LessonPlaybackBlock[];
  sourceBlocks: NonNullable<WorkspaceReaderContentModel['sectionContentBlocks']>;
  playback: ReturnType<typeof useLessonPlayback>;
  pendingStageTime: number;
  dialogRef: RefObject<HTMLDialogElement | null>;
  onMounted: () => void;
  diagramCache: MermaidRenderCache;
}) {
  useLayoutEffect(onMounted, [onMounted]);
  const [noteMode, setNoteMode] = useState(false);
  const [draft, setDraft] = useState('');
  const anchor = useRef<ReturnType<typeof currentAnchor>>(null);
  const draftVersion = useRef(0);
  const activeSaveId = useRef(0);
  const questionContextRef = useRef<(() => PlaybackQuestionContext) | null>(null);
  const [noteStatus, setNoteStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [answer, setAnswer] = useState<ContextAnswerState | null>(null);
  const [holdingSpace, setHoldingSpace] = useState(false);
  const spaceDown = useRef(false);
  const spokenQuestion = useRef<ContextAnswerState | null>(null);
  const heldTranscription = useRef<string | null>(null);
  const [spokenFollowUp, setSpokenFollowUp] = useState<SpokenFollowUpQuestion | null>(null);
  const deliveredFollowUps = useRef(new Set<string>());
  const receiveTranscription = (text: string) => {
    const question = spokenQuestion.current;
    if (question?.initialQuestion) {
      const id = crypto.randomUUID();
      // Keep completed captures together while the conversation is busy.
      setSpokenFollowUp(previous => ({
        id,
        text: appendSpeechTranscription(previous?.text ?? '', text),
      }));
    } else if (question) setAnswer({ ...question, initialQuestion: text });
    else changeDraft(appendSpeechTranscription(draft, text));
  };
  const speech = useSpeechInput({
    onTranscription: text => {
      if (spaceDown.current) heldTranscription.current = text;
      else receiveTranscription(text);
    },
  });
  const [composerPortal, setComposerPortal] = useState<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const openedOnMobile = useRef(content.isMobileViewport);
  const mounted = useRef(true);
  const { viewportHeight } = useMobileKeyboardOffset();
  const block = playback.blocks[playback.index];
  const canAsk = Boolean(block || content.sectionContent.trim());
  const mobile = content.isMobileViewport;
  const focusPlayer = useCallback(() => {
    if (mobile) return;
    // Closing an overlay must not steal focus from a field the user just selected.
    if (
      dialogRef.current?.contains(document.activeElement) &&
      document.activeElement?.closest(
        'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]'
      )
    )
      return;
    dialogRef.current?.focus({ preventScroll: true });
  }, [dialogRef, mobile]);
  const shouldAnimate = useShouldAnimate();
  const { play } = playback;
  useEffect(() => {
    if (autoPlay && initialBlocks.length) void play();
  }, [autoPlay, initialBlocks.length, play]);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) throw new Error('Lesson player dialog must be mounted');
    mounted.current = true;
    const previous = document.activeElement;
    const returnFocusTo = opener ?? previous;
    dialog.showModal();
    if (openedOnMobile.current) backButton.current?.focus();
    else dialog.focus({ preventScroll: true });
    return () => {
      mounted.current = false;
      dialog.close();
      // Let the browser finish the close request and React remove the dialog before restoring focus.
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (
          !dialog.open &&
          returnFocusTo instanceof HTMLElement &&
          (active === document.body || active === previous)
        )
          returnFocusTo.focus({ preventScroll: true });
      });
    };
  }, [dialogRef, opener]);
  useEffect(() => {
    if (noteStatus !== 'saved') return;
    const timer = setTimeout(() => setNoteStatus('idle'), NOTE_SAVED_MS);
    return () => clearTimeout(timer);
  }, [noteStatus]);

  const currentAnchor = () => {
    const position = playback.readPosition();
    const block = playback.blocks[position.index];
    const original = initialBlocks[position.index];
    if (
      !block?.speech ||
      block.speech !== original?.speech ||
      block.spans.length !== original.spans.length ||
      block.spans.some((span, index) => {
        const sourceSpan = original.spans[index];
        return (
          span.sourceBlockIndex !== sourceSpan.sourceBlockIndex ||
          span.speech.start !== sourceSpan.speech.start ||
          span.speech.end !== sourceSpan.speech.end ||
          span.source.start !== sourceSpan.source.start ||
          span.source.end !== sourceSpan.source.end
        );
      })
    )
      return null;
    const selector = playbackSentenceSelector(
      block,
      position.time,
      position.duration,
      sourceBlocks,
      playback.recording?.wordAlignment
    );
    if (!selector) return null;
    return {
      ...selector,
      exactTarget: {
        content: content.sectionContent,
        selector,
        segments: resolveSelectedSegments({
          content: content.sectionContent,
          selectedText: selector.exact,
          selectedTextStart: selector.selectionStart,
          contextBefore: selector.prefix,
          contextAfter: selector.suffix,
        }),
      },
    };
  };
  const changeDraft = (value: string) => {
    draftVersion.current += 1;
    if (!draft && value) anchor.current = currentAnchor();
    if (!value) anchor.current = null;
    setDraft(value);
  };
  const saveNote = async () => {
    if (noteStatus === 'saving') return;
    const selector = anchor.current;
    if (!selector) {
      setNoteStatus('error');
      return;
    }
    const saveVersion = draftVersion.current;
    const saveId = activeSaveId.current + 1;
    activeSaveId.current = saveId;
    const isCurrentDraft = () =>
      mounted.current && anchor.current === selector && draftVersion.current === saveVersion;
    const resetSupersededSave = () => {
      if (mounted.current && activeSaveId.current === saveId) setNoteStatus('idle');
    };
    setNoteStatus('saving');
    try {
      const result = await overlays.onSaveConversationNote(
        { projectId, lessonId: sectionId },
        {
          note: draft,
          exactTarget: selector.exactTarget,
          selectedText: selector.exact,
          selectedTextStart: selector.selectionStart,
          contextBefore: selector.prefix,
          contextAfter: selector.suffix,
        }
      );
      if (!isCurrentDraft()) {
        resetSupersededSave();
        return;
      }
      if (!result.saved) {
        setNoteStatus('error');
        return;
      }
      draftVersion.current += 1;
      setDraft('');
      anchor.current = null;
      setNoteMode(false);
      setNoteStatus('saved');
    } catch (error) {
      console.error('Playback note save failed', error);
      if (isCurrentDraft()) setNoteStatus('error');
      else resetSupersededSave();
    }
  };
  const createQuestion = (
    question: string,
    selector = anchor.current ?? currentAnchor()
  ): ContextAnswerState => {
    const position = playback.readPosition();
    const currentBlock = playback.blocks[position.index];
    const readContext = questionContextRef.current;
    if (block && !readContext) throw new Error('Playback stage context must be mounted');
    const playbackContext = readContext?.();
    return {
      id: crypto.randomUUID(),
      initialQuestion: question,
      projectId,
      lessonId: sectionId,
      lessonTitle: content.activeSectionTitle || currentBlock?.heading,
      projectTitle: content.projectTitle,
      playbackContext,
      lessonContent: content.sectionContent,
      contextScope: currentBlock ? 'selection' : 'lesson',
      selectedText:
        selector?.exact ??
        (currentBlock ? resolvePlaybackNarration(currentBlock).speech : content.sectionContent),
      selectedTextStart: selector?.selectionStart,
      contextBefore: selector?.prefix,
      contextAfter: selector?.suffix,
      documentSourceReferences: content.documentSourceReferences,
    };
  };
  const ask = (question: string) => {
    playback.pause();
    spokenQuestion.current = null;
    setAnswer(createQuestion(question));
  };
  const submit = (send: (text: string) => void) => {
    if (noteMode) {
      void saveNote();
      return;
    }
    send(draft.trim());
    draftVersion.current += 1;
    setDraft('');
    anchor.current = null;
  };
  const listening = holdingSpace && !speech.speechInputError;
  const hintRef = useRef<HTMLParagraphElement>(null);
  const hintTextRef = useRef<HTMLSpanElement>(null);
  const [hintFits, setHintFits] = useState(false);
  useLayoutEffect(() => {
    const hint = hintRef.current;
    const text = hintTextRef.current;
    if (!hint || !text) return;
    const updateFit = () => setHintFits(hint.clientWidth >= text.scrollWidth);
    const observer = new ResizeObserver(updateFit);
    observer.observe(hint);
    observer.observe(text);
    updateFit();
    return () => observer.disconnect();
  }, []);
  const spaceHintHidden = !hintFits || Boolean(answer) || listening || noteMode || Boolean(draft);
  const questionActive = Boolean(answer) || holdingSpace;
  const pendingQuestion = Boolean(answer && !answer.initialQuestion && speech.state !== 'idle');
  // The effect that delivers a follow-up can run more than once (re-renders, Strict Mode), so
  // each accumulated follow-up is sent exactly once by id.
  const deliverSpokenFollowUp = useCallback(
    (question: SpokenFollowUpQuestion, send: (text: string) => void) => {
      if (deliveredFollowUps.current.has(question.id)) return;
      deliveredFollowUps.current.add(question.id);
      send(question.text);
      setSpokenFollowUp(previous => (previous?.id === question.id ? null : previous));
    },
    []
  );
  const renderComposer = ({
    send = ask,
    disabled = false,
    conversation = false,
    stopResponse,
    tools,
  }: {
    send?: (text: string) => void;
    disabled?: boolean;
    conversation?: boolean;
    stopResponse?: () => void;
    tools?: ReactNode;
  } = {}) => (
    <>
      {conversation ? (
        <ConversationBridge
          blocked={disabled || Boolean(stopResponse)}
          question={spokenFollowUp}
          send={send}
          deliver={deliverSpokenFollowUp}
        />
      ) : null}
      <ContextMenu
        type="lesson"
        placement="desktop-floating"
        selectedText=""
        isDarkMode={content.isDarkMode}
        isLoading={
          !canAsk ||
          noteStatus === 'saving' ||
          holdingSpace ||
          pendingQuestion ||
          (!noteMode && disabled)
        }
        lessonCreationBlockReason={null}
        onAsk={send}
        onClose={noAction}
        onCreateLesson={noAction}
        onDeleteAnnotation={noAction}
        onHighlight={noAction}
        onSaveNote={noAction}
        playbackComposer={{
          isMobileViewport: mobile,
          speech: mobile ? undefined : speech,
          onStartRecording: () => {
            playback.pause();
            spokenQuestion.current = null;
          },
          listening,
          value: draft,
          noteMode,
          onChange: changeDraft,
          onToggleNote: () => {
            if (!noteMode && draft) anchor.current = currentAnchor();
            setNoteMode(!noteMode);
            if (noteStatus === 'error') setNoteStatus('idle');
          },
          onSubmit: () => {
            if (!stopResponse || noteMode) submit(send);
          },
          onStopResponse: stopResponse,
          tools,
        }}
      />
    </>
  );
  const { reset: resetSpeech } = speech;
  const cancelCapture = useCallback(() => {
    resetSpeech();
    spokenQuestion.current = null;
    heldTranscription.current = null;
    spaceDown.current = false;
    setHoldingSpace(false);
    setAnswer(previous => (previous?.initialQuestion ? previous : null));
  }, [resetSpeech]);
  const closeAnswer = () => {
    cancelCapture();
    setSpokenFollowUp(null);
    setAnswer(null);
    if (!mobile) dialogRef.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (mobile) return;
    // Leaving desktop mode releases the capture session and its pending question together.
    return cancelCapture;
  }, [cancelCapture, mobile]);

  useEffect(() => {
    if (mobile) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.code !== 'Space') return;
      const target = event.target instanceof Element ? event.target : document.activeElement;
      // Native selects own Space for option selection, including their browser popup.
      if (
        target?.closest(
          'input:read-write, textarea:read-write, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]'
        )
      )
        return;
      event.preventDefault();
      if (!canAsk || event.repeat || spaceDown.current) return;
      playback.pause();
      speech.reset();
      heldTranscription.current = null;
      spaceDown.current = true;
      setHoldingSpace(true);
      setNoteMode(false);
      // With a conversation open, the spoken question continues it instead of starting a new one.
      spokenQuestion.current = answer ?? createQuestion('', currentAnchor());
      void speech.startRecording();
    };
    const keyup = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || !spaceDown.current) return;
      event.preventDefault();
      spaceDown.current = false;
      setHoldingSpace(false);
      if (speech.cancelPendingRecording()) {
        spokenQuestion.current = null;
        return;
      }
      const captureState = speech.readState();
      if (
        captureState === 'recording' ||
        captureState === 'transcribing' ||
        heldTranscription.current !== null
      ) {
        setAnswer(previous => previous ?? spokenQuestion.current);
        if (heldTranscription.current !== null) {
          receiveTranscription(heldTranscription.current);
          heldTranscription.current = null;
        }
        speech.stopRecording();
      }
    };
    const blur = () => {
      if (spaceDown.current) cancelCapture();
    };
    // Reserve Space before focused controls handle it; Enter keeps their native activation.
    window.addEventListener('keydown', keydown, true);
    window.addEventListener('keyup', keyup, true);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', keydown, true);
      window.removeEventListener('keyup', keyup, true);
      window.removeEventListener('blur', blur);
    };
  });
  const togglePlay = () => {
    if (questionActive) return;
    if (playback.playing || playback.loading) playback.pause();
    else void playback.play();
  };

  const dismissPlaybackLayer = () => {
    if (draft) {
      changeDraft('');
      setNoteMode(false);
      setNoteStatus('idle');
    } else if (questionActive) closeAnswer();
    else onClose();
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) throw new Error('Lesson player dialog must be mounted');
    const handleDialogKeyDown = (event: KeyboardEvent) => {
      if (!(event.target instanceof Node) || !dialog.contains(event.target)) return;
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        if (
          event.target instanceof Element &&
          event.target.closest('dialog, [role="dialog"]') !== dialog
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        dismissPlaybackLayer();
      }
      if (event.key === 'Tab') {
        const controls = Array.from(
          dialog.querySelectorAll<HTMLElement>(
            'button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),a[href]'
          )
        ).filter(element => !element.closest('[inert]') && element.getClientRects().length > 0);
        if (
          event.shiftKey &&
          (document.activeElement === dialog || document.activeElement === controls[0])
        ) {
          event.preventDefault();
          controls.at(-1)?.focus();
        } else if (!event.shiftKey && document.activeElement === controls.at(-1)) {
          event.preventDefault();
          controls[0]?.focus();
        }
      }
    };
    // React child controls handle Escape first, including the speed menu and previews.
    document.addEventListener('keydown', handleDialogKeyDown);
    return () => document.removeEventListener('keydown', handleDialogKeyDown);
  });

  return createPortal(
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      aria-modal="true"
      aria-label={t('Riproduci lezione')}
      onCancel={event => {
        if (event.target !== event.currentTarget || event.defaultPrevented || !event.cancelable)
          return;
        event.preventDefault();
        dismissPlaybackLayer();
      }}
      onClose={event => {
        if (mounted.current && event.target === event.currentTarget && !event.currentTarget.open)
          onClose();
      }}
      className={`lesson-player-dialog ${content.isDarkMode ? 'dark' : ''} fixed inset-0 z-[80] m-0 w-full max-w-none max-h-none flex-col border-0 bg-paper-light p-0 font-sans text-stone-800 open:flex dark:bg-paper-dark dark:text-stone-100`}
      style={{ height: viewportHeight ?? '100dvh' }}
    >
      <header className="lesson-player-header flex shrink-0 items-center gap-3 px-4 py-3 md:pt-6">
        <button
          ref={backButton}
          type="button"
          onClick={onClose}
          aria-label={t('Torna alla lezione')}
          className="rounded-full p-2 text-stone-500 hover:bg-stone-100 dark:text-stone-300 dark:hover:bg-zinc-800"
        >
          <ArrowLeft className="h-5 w-5" />
        </button>
        <h1 className="truncate text-sm font-medium text-stone-500 dark:text-stone-300">
          {content.activeSectionTitle}
        </h1>
      </header>
      {block ? (
        <MermaidRenderCacheContext.Provider value={diagramCache}>
          <LessonPlaybackStage
            questionContextRef={questionContextRef}
            key={playback.lessonKey}
            lessonKey={playback.lessonKey}
            block={block}
            time={pendingStageTime}
            duration={playback.duration}
            content={content}
            speed={tts.playbackRate}
            readTime={playback.readTime}
            seekRevision={playback.seekRevision}
            loading={playback.loading}
            requestMissingVisual={block.audio.length > 0}
            deferNewVisual={playback.loading || playback.playing}
            alignment={playback.recording?.wordAlignment}
          />
        </MermaidRenderCacheContext.Provider>
      ) : (
        <p className="flex-1 p-4">{t('Questa lezione non contiene testo da ascoltare.')}</p>
      )}
      <div className="shrink-0 px-2 pb-2 md:relative md:flex md:items-end md:justify-between md:gap-4 md:px-[4%] md:pb-6">
        <div
          className={`min-w-0 pb-2 md:relative md:flex md:items-center md:pb-0 ${COMPOSER_BAR_HEIGHT}`}
        >
          {/* On desktop, status lines sit above the controls so the bottom row keeps one axis. */}
          <div className="md:absolute md:bottom-full md:left-0 md:w-max md:max-w-[45vw]">
            {playback.loading ? (
              <output className="mb-2 block text-xs text-stone-500 dark:text-stone-300">
                {t('Preparo voce e visualizzazione…')}
              </output>
            ) : null}
            {playback.failed ? (
              <p
                role="alert"
                className="mb-2 flex items-center gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-sm text-[var(--ink-primary)]"
              >
                <span>{t('Impossibile preparare l’ascolto della lezione.')}</span>{' '}
                <button
                  type="button"
                  onClick={() => {
                    if (!questionActive) void playback.play();
                  }}
                  disabled={questionActive}
                  className="shrink-0 rounded-full border border-[var(--border-subtle)] px-3 py-1 font-medium disabled:opacity-50"
                >
                  {t('Riprova')}
                </button>
              </p>
            ) : null}
          </div>
          <div className="flex flex-col-reverse gap-2 md:flex-row md:items-center md:gap-3">
            <div className="flex items-center gap-2 md:gap-3">
              <button
                type="button"
                onClick={() => playback.seek(playback.elapsed - SKIP_SECONDS)}
                disabled={playback.loading || !playback.duration}
                aria-label={t('Indietro di {seconds} secondi', { seconds: SKIP_SECONDS })}
                className="relative rounded-md p-1 text-gray-600 transition-colors hover:bg-gray-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
              >
                <RotateCcw className="h-6 w-6" />
                <span className="absolute inset-0 grid place-items-center pt-px text-[8px] font-bold">
                  {SKIP_SECONDS}
                </span>
              </button>
              <PlaybackPlayButton
                stationary
                onClick={togglePlay}
                disabled={questionActive || !block}
                loading={playback.loading}
                playing={playback.playing}
              />
              <button
                type="button"
                onClick={() => playback.seek(playback.elapsed + SKIP_SECONDS)}
                disabled={playback.loading || !playback.duration}
                aria-label={t('Avanti di {seconds} secondi', { seconds: SKIP_SECONDS })}
                className="relative rounded-md p-1 text-gray-600 transition-colors hover:bg-gray-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
              >
                <RotateCw className="h-6 w-6" />
                <span className="absolute inset-0 grid place-items-center pt-px text-[8px] font-bold">
                  {SKIP_SECONDS}
                </span>
              </button>
              <div className="ml-auto md:ml-0">
                <PlaybackVoiceSpeed tts={tts} pill onMenuClose={focusPlayer} />
              </div>
            </div>
            <div
              className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none md:w-52 ${mobile && playback.playing ? 'grid-rows-[0fr] opacity-0' : 'grid-rows-[1fr] opacity-100'}`}
              inert={(mobile && playback.playing) || undefined}
            >
              <div className="overflow-hidden">
                <PlaybackTimeline
                  time={playback.elapsed}
                  duration={playback.total}
                  estimated={playback.estimated}
                  onSeek={playback.seek}
                />
              </div>
            </div>
          </div>
        </div>
        {/* Desktop only: push-to-talk has no equivalent on touch screens. */}
        <p
          ref={hintRef}
          aria-hidden={spaceHintHidden}
          className={`pointer-events-none hidden min-w-0 flex-1 overflow-hidden items-center justify-center gap-1 whitespace-nowrap ${COMPOSER_BAR_HEIGHT} text-xs text-stone-500 transition-opacity duration-200 ease-out motion-reduce:transition-none md:flex dark:text-stone-400 ${spaceHintHidden ? 'opacity-0' : 'opacity-100'}`}
        >
          <span ref={hintTextRef} className="inline-flex shrink-0 items-center gap-1">
            {t('Tieni premuto')}
            <kbd className="font-sans">{t('Spazio')}</kbd>
            {t('per fare una domanda a voce')}
          </span>
        </p>
        <div className="relative flex min-w-0 flex-col gap-2.5 md:w-[30rem] md:max-w-[45vw]">
          <AnimatePresence>
            {answer ? (
              <AnswerPanelTransition key={answer.id} shouldAnimate={shouldAnimate}>
                <ContextAnswerPanel
                  readPlaybackContext={() => questionContextRef.current?.()}
                  contextAnswer={answer}
                  pendingQuestion={pendingQuestion}
                  contextAnswerPanelRef={panelRef}
                  contextAnswerSize={overlays.contextAnswerSize}
                  handleContextAnswerResizeStart={noAction}
                  isDarkMode={content.isDarkMode}
                  isMobileViewport={mobile}
                  docked
                  composerPortal={composerPortal}
                  artifactPortalContainer={composerPortal}
                  onReuseDraft={text => changeDraft(appendSpeechTranscription(draft, text))}
                  renderComposer={(send, disabled, stopResponse, tools) =>
                    renderComposer({ send, disabled, conversation: true, stopResponse, tools })
                  }
                  libraryAssistantDataSource={overlays.libraryAssistantDataSource}
                  currentLessonArtifactPayloads={overlays.currentLessonArtifactPayloads}
                  onClose={closeAnswer}
                  onOverlayClose={focusPlayer}
                  onOpenLibraryReference={reference => {
                    onClose();
                    overlays.onOpenLibraryReference(reference);
                  }}
                  onSaveConversationNote={overlays.onSaveConversationNote}
                  onUpdateConversationNote={overlays.onUpdateConversationNote}
                  onSaveArtifactToLesson={overlays.onSaveArtifactToLesson}
                  onReplaceArtifactInLesson={overlays.onReplaceArtifactInLesson}
                />
              </AnswerPanelTransition>
            ) : null}
          </AnimatePresence>
          {noteStatus === 'saved' ? (
            <output className="inline-flex items-center gap-2 self-end rounded-full bg-white px-3 py-2 text-xs font-semibold text-amber-800 shadow-sm dark:bg-zinc-800 dark:text-amber-200">
              <Check className="h-3.5 w-3.5" />
              {t('Nota salvata')}
            </output>
          ) : null}
          {noteStatus === 'error' ? (
            <p
              role="alert"
              className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
            >
              {t('Non sono riuscito a salvare la nota.')}{' '}
              <button
                type="button"
                onClick={() => void saveNote()}
                className="font-semibold underline"
              >
                {t('Riprova')}
              </button>
            </p>
          ) : null}
          <div ref={setComposerPortal} />
          {!answer ? renderComposer() : null}
        </div>
      </div>
    </dialog>,
    document.body
  );
}
