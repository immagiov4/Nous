import { useChat } from '@ai-sdk/react';
import type { ContextSourceReference } from '@shared/source/lessonSourceContext';
import { sanitizeContextSourceDisplayName } from '@shared/source/lessonSourceContext';
import {
  type ContextNoteResult,
  createContextNoteValidationError,
  readContextNoteResult,
} from '@shared/text/contextNote';
import { serializeContextNoteView } from '@shared/text/contextNoteCatalog';
import {
  isTextUIPart,
  isToolUIPart,
  lastAssistantMessageIsCompleteWithToolCalls,
  type UIMessage,
} from 'ai';
import { motion, useIsPresent } from 'framer-motion';
import {
  Check,
  Globe,
  LoaderCircle,
  NotebookPen,
  Plus,
  Sparkles,
  Square,
  StickyNote,
  X,
} from 'lucide-react';
import {
  type CSSProperties,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  type ChatToolCallGuard,
  cancelledToolOutput,
  useChatResponseControl,
  useLatestValue,
} from '../../../hooks/chat/useChatResponseControl.ts';
import { useMobileKeyboardOffset } from '../../../hooks/useMobileKeyboardOffset.ts';
import {
  CONTEXT_NOTE_MESSAGES,
  getAppLocale,
  translateUiMessage as t,
} from '../../../i18n/uiMessages.ts';
import { fetchWithSupabaseAuth } from '../../../services/auth/supabaseAuth.ts';
import { createContextNoteDiagnostics } from '../../../services/context/contextNoteDiagnostics.ts';
import {
  executeLibraryAssistantTool,
  isLibraryAssistantToolName,
  type LibraryAssistantDataSource,
} from '../../../services/library/toolExecutor.ts';
import type { GeneratedLessonArtifactDraft } from '../../../services/openrouter/artifacts/artifactDrafts.ts';
import { generateLessonArtifactDraft } from '../../../services/openrouter/artifacts/artifactDrafts.ts';
import { getBackendUrl } from '../../../services/openrouter/transport/config.ts';
import type {
  LearningArtifactRenderPayload,
  LearningSection,
  LessonGeneratedVisualKind,
  StoredLessonVisual,
} from '../../../types.ts';
import {
  ContextNoteChatTransport,
  preserveContextNoteInput,
  readContextNoteCorrection,
  readContextNoteDraft,
  refreshContextNoteMessages,
} from '../../../utils/context/contextNoteCorrection.ts';
import {
  buildConversationNoteCatalog,
  restoreConversationNotePassage,
  validateConversationNotePassage,
} from '../../../utils/context/conversationNoteCatalog.ts';
import {
  buildGeneratedVisualLearningArtifactPayload,
  filterLearningArtifactPayloads,
  summarizeLearningArtifacts,
} from '../../../utils/learning/artifacts.ts';
import {
  dedupeUiMessagesById,
  getUiMessageRenderableParts,
  getUiMessageText,
  hasOnlySuccessfulToolOutputs,
} from '../../../utils/uiChat.ts';
import {
  getStoredLessonVisualKind,
  isStoredLessonVisualKind,
} from '../../../utils/visuals/storedLessonVisual.ts';
import type {
  ChatArtifactActionRequest,
  ChatArtifactRegenerateRequest,
  ChatArtifactRegenerationLifecycle,
  ChatArtifactRegenerationStates,
  ChatArtifactReplaceRequest,
} from '../../shared/ChatArtifactRenderer.tsx';
import ChatArtifactRenderer from '../../shared/ChatArtifactRenderer.tsx';
import ChatToolActivityStrip from '../../shared/ChatToolActivityStrip.tsx';
import LibraryToolReferences, {
  type LibraryNavigationTarget,
} from '../../shared/LibraryToolReferences.tsx';
import {
  appendSpeechTranscription,
  default as SpeechInputButton,
} from '../../shared/SpeechInputButton.tsx';
import StreamingMarkdownRenderer from '../../shared/StreamingMarkdownRenderer.tsx';
import ChatTextComposer from '../chat/ChatTextComposer.tsx';
import type {
  ContextAnswerSize,
  ContextAnswerState,
  ContextArtifactMutationResult,
  ContextChatToolPreferences,
  ContextLessonMutationTarget,
  SaveConversationNoteInput,
  SaveConversationNoteResult,
} from './types.ts';

interface RequestAddToNotesInput {
  artifactIds?: string[];
  noteDraft: string;
  rationale: string;
  passageId?: string;
  selectedTextDraft?: string;
}

const CONTEXT_ANSWER_INPUT_TARGET = 'context-answer-input';
const CONTEXT_ANSWER_SUBMIT_TARGET = 'context-answer-submit';

const resolveRequestedNoteArtifactIds = (
  requestedArtifactIds: string[] | undefined,
  latestGeneratedArtifactId: string | null
): string[] => {
  if (requestedArtifactIds?.length) {
    return requestedArtifactIds;
  }
  return latestGeneratedArtifactId ? [latestGeneratedArtifactId] : [];
};

interface CurrentLessonArtifactsToolInput {
  artifactIds?: string[];
  kinds?: LearningArtifactRenderPayload['summary']['kind'][];
  maxResults?: number;
  query?: string;
  renderMode?: 'attachments' | 'metadata-only';
}

interface GenerateCurrentLessonArtifactInput {
  mode: 'new' | 'replacement-draft';
  prompt: string;
  requestedVisualKind?: LessonGeneratedVisualKind;
  revisionInstructions?: string;
  sourceArtifactId?: string;
}

const isRequestAddToNotesInput = (value: unknown): value is RequestAddToNotesInput => {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Partial<RequestAddToNotesInput>;
  return (
    typeof candidate.noteDraft === 'string' &&
    typeof candidate.rationale === 'string' &&
    (typeof candidate.passageId === 'string' || typeof candidate.selectedTextDraft === 'string') &&
    (candidate.artifactIds === undefined ||
      (Array.isArray(candidate.artifactIds) &&
        candidate.artifactIds.every(item => typeof item === 'string')))
  );
};

const hasPendingAddToNotesRequest = (messages: ContextChatMessage[]): boolean =>
  messages.some(message =>
    message.parts.some(
      part =>
        isToolUIPart(part) &&
        part.type === 'tool-requestAddToNotes' &&
        part.state === 'input-available'
    )
  );

const shouldContinueContextResponse = (
  messages: ContextChatMessage[],
  correctingNote = false
): boolean => {
  const lastMessage = messages.at(-1);
  const lastStepStart = lastMessage?.parts.reduce(
    (lastIndex, part, index) => (part.type === 'step-start' ? index : lastIndex),
    -1
  );
  const lastStepParts = lastMessage?.parts.slice((lastStepStart ?? -1) + 1) ?? [];
  const hasTerminalNote = lastStepParts.some(
    part =>
      part.type === 'tool-requestAddToNotes' &&
      part.state === 'output-available' &&
      [
        'saved',
        ...(correctingNote ? [] : ['validation_error']),
        'save_error',
        'cancelled',
      ].includes(readContextNoteResult(part.output)?.status ?? '')
  );
  const isReplacementStep = lastStepParts.some(
    part =>
      part.type === 'tool-generateCurrentLessonArtifact' &&
      readGenerateCurrentLessonArtifactInput(part.input)?.mode === 'replacement-draft'
  );
  // Replacement approval belongs to the card; new generation can still lead to a save tool.
  const completionMessages =
    isReplacementStep && lastMessage ? [{ ...lastMessage, parts: lastStepParts }] : messages;
  return (
    !hasTerminalNote &&
    !hasOnlySuccessfulToolOutputs(completionMessages, 'tool-generateCurrentLessonArtifact') &&
    lastAssistantMessageIsCompleteWithToolCalls({ messages })
  );
};

const hasPendingResponsePart = (message: ContextChatMessage): boolean =>
  message.parts.some(part => {
    if (isTextUIPart(part)) {
      return part.state === 'streaming';
    }
    if (!isToolUIPart(part)) {
      return false;
    }
    return (
      part.state !== 'output-available' &&
      part.state !== 'output-error' &&
      part.state !== 'output-denied'
    );
  });

const readArtifactId = (artifact: unknown): string | null => {
  if (!artifact || typeof artifact !== 'object' || !('id' in artifact)) return null;
  return typeof artifact.id === 'string' ? artifact.id : null;
};

type ContextGeneratedArtifact = Extract<LearningArtifactRenderPayload, { visual: unknown }>;

// A draft chain belongs to one lesson and ends at the artifact that approval replaces.
const resolveContextArtifact = (
  payloads: ReadonlyMap<string, LearningArtifactRenderPayload>,
  artifactId: string,
  origin: Pick<ContextAnswerState, 'projectId' | 'lessonId'>
): {
  artifact: ContextGeneratedArtifact;
  root: ContextGeneratedArtifact;
  replacedIds: Set<string>;
} | null => {
  const replacedIds = new Set<string>();
  let currentId: string | undefined = artifactId;
  let artifact: ContextGeneratedArtifact | undefined;
  while (currentId) {
    const payload = payloads.get(currentId);
    if (
      !payload ||
      !('visual' in payload) ||
      payload.summary.projectId !== origin.projectId ||
      payload.summary.lessonId !== origin.lessonId ||
      replacedIds.has(currentId)
    )
      return null;
    replacedIds.add(currentId);
    artifact ??= payload;
    currentId = payload.summary.replacementOfArtifactId;
    if (!currentId) return { artifact, root: payload, replacedIds };
  }
  return null;
};

// Subsequent turns must reference the approved artifact and its current content.
const updateApprovedArtifactReference = (
  part: ContextChatMessage['parts'][number],
  replacedIds: ReadonlySet<string>,
  summary: LearningArtifactRenderPayload['summary']
): ContextChatMessage['parts'][number] => {
  if (!isToolUIPart(part)) return part;
  if (
    part.type === 'tool-requestAddToNotes' &&
    part.state === 'input-available' &&
    isRequestAddToNotesInput(part.input)
  ) {
    return {
      ...part,
      input: {
        ...part.input,
        artifactIds: part.input.artifactIds
          ? [...new Set(part.input.artifactIds.map(id => (replacedIds.has(id) ? summary.id : id)))]
          : undefined,
      },
    };
  }
  if (part.state !== 'output-available') return part;
  const output = part.output;
  if (!output || typeof output !== 'object') return part;
  if (
    part.type === 'tool-generateCurrentLessonArtifact' &&
    'artifactId' in output &&
    typeof output.artifactId === 'string' &&
    replacedIds.has(output.artifactId)
  ) {
    return { ...part, output: { ...output, artifact: summary, artifactId: summary.id } };
  }
  if (
    part.type === 'tool-getCurrentLessonArtifacts' &&
    'artifacts' in output &&
    Array.isArray(output.artifacts)
  ) {
    return {
      ...part,
      output: {
        ...output,
        artifacts: output.artifacts.map(artifact =>
          replacedIds.has(readArtifactId(artifact) ?? '') ? summary : artifact
        ),
      },
    };
  }
  return part;
};

const applyApprovedArtifactPayloads = (
  currentPayloads: Record<string, LearningArtifactRenderPayload[]>,
  {
    artifactId,
    approvedPayload,
    replacedIds,
    isSavedSource,
  }: {
    artifactId: string;
    approvedPayload: ContextGeneratedArtifact;
    replacedIds: ReadonlySet<string>;
    isSavedSource: boolean;
  }
): Record<string, LearningArtifactRenderPayload[]> => {
  const next = { ...currentPayloads };
  for (const [key, payloads] of Object.entries(next)) {
    next[key] = payloads
      .filter(payload => {
        if (!replacedIds.has(payload.summary.id)) return true;
        // Direct drafts close after persistence; temporary approval keeps its revised card.
        return isSavedSource
          ? !key.startsWith(REPLACEMENT_DRAFT_TOOL_CALL_PREFIX)
          : payload.summary.id === artifactId;
      })
      .map(payload => {
        if (replacedIds.has(payload.summary.id)) return approvedPayload;
        if (
          'visual' in payload &&
          payload.summary.replacementOfArtifactId &&
          replacedIds.has(payload.summary.replacementOfArtifactId)
        ) {
          return {
            ...payload,
            summary: {
              ...payload.summary,
              replacementOfArtifactId: approvedPayload.summary.id,
            },
          };
        }
        return payload;
      });
    if (next[key].length === 0) delete next[key];
  }
  return next;
};

const readArtifactIds = (output: unknown): string[] => {
  if (!output || typeof output !== 'object') return [];
  const artifacts = (output as { artifacts?: unknown }).artifacts;
  return Array.isArray(artifacts)
    ? artifacts.flatMap(artifact => {
        const artifactId = readArtifactId(artifact);
        return artifactId ? [artifactId] : [];
      })
    : [];
};

const getRetrievedArtifactIds = (messages: ContextChatMessage[]): Set<string> =>
  new Set(
    messages.flatMap(message =>
      message.parts.flatMap(part =>
        isToolUIPart(part) &&
        part.type === 'tool-getLearningArtifacts' &&
        part.state === 'output-available'
          ? readArtifactIds(part.output)
          : []
      )
    )
  );

const readCurrentLessonArtifactsToolInput = (value: unknown): CurrentLessonArtifactsToolInput => {
  if (!value || typeof value !== 'object') {
    return {};
  }

  const candidate = value as Partial<CurrentLessonArtifactsToolInput>;
  return {
    artifactIds: Array.isArray(candidate.artifactIds)
      ? candidate.artifactIds.filter((item): item is string => typeof item === 'string')
      : undefined,
    kinds: Array.isArray(candidate.kinds)
      ? candidate.kinds.filter(
          (kind): kind is LearningArtifactRenderPayload['summary']['kind'] =>
            kind === 'generated-visual' || kind === 'pdf-image' || kind === 'future-asset'
        )
      : undefined,
    maxResults: typeof candidate.maxResults === 'number' ? candidate.maxResults : undefined,
    query: typeof candidate.query === 'string' ? candidate.query : undefined,
    renderMode: candidate.renderMode === 'attachments' ? 'attachments' : 'metadata-only',
  };
};

const readGenerateCurrentLessonArtifactInput = (
  value: unknown
): GenerateCurrentLessonArtifactInput | null => {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const candidate = value as Partial<GenerateCurrentLessonArtifactInput>;
  if (candidate.prompt !== undefined && typeof candidate.prompt !== 'string') return null;
  const sourceArtifactId =
    typeof candidate.sourceArtifactId === 'string' ? candidate.sourceArtifactId : undefined;
  let mode = candidate.mode;
  if (mode === undefined) mode = sourceArtifactId ? 'replacement-draft' : 'new';
  if (mode !== 'new' && mode !== 'replacement-draft') return null;
  return {
    mode,
    prompt: candidate.prompt?.trim() ?? '',
    requestedVisualKind: isStoredLessonVisualKind(candidate.requestedVisualKind)
      ? candidate.requestedVisualKind
      : undefined,
    revisionInstructions:
      typeof candidate.revisionInstructions === 'string'
        ? candidate.revisionInstructions.trim()
        : undefined,
    sourceArtifactId,
  };
};

interface ContextChatTools {
  [key: string]: {
    input: unknown;
    output: unknown | undefined;
  };
  requestAddToNotes: {
    input: RequestAddToNotesInput;
    output: ContextNoteResult;
  };
  getCurrentLessonArtifacts: {
    input: unknown;
    output: unknown;
  };
  generateCurrentLessonArtifact: {
    input: unknown;
    output: unknown;
  };
}

type ContextChatMessage = UIMessage<unknown, Record<string, never>, ContextChatTools>;

interface ContextRequestState {
  attachedAnnotationNote?: string;
  attachedAnnotationText?: string;
  contextAfter?: string;
  contextBefore?: string;
  contextScope?: ContextAnswerState['contextScope'];
  noteCatalog: ReturnType<typeof buildConversationNoteCatalog>;
  lessonContent?: string;
  lessonDescription?: string;
  lessonTitle?: string;
  lessonId?: string;
  projectId?: string;
  projectTitle?: string;
  selectedText: string;
  selectedTextStart?: number;
  sourceKind?: ContextAnswerState['sourceKind'];
  sourceMaterial?: string;
  sourceName?: string;
  sourceReferences?: ContextSourceReference[];
  toolPreferences: ContextChatToolPreferences;
}

const serializeContextSourceReferences = (
  references: ContextAnswerState['documentSourceReferences']
): ContextSourceReference[] | undefined =>
  references?.map(
    ({ archiveSelectors, archiveVersion, chunkIds, name, pageEnd, pageStart, sourceId }) => ({
      ...(archiveSelectors ? { archiveSelectors } : {}),
      ...(archiveVersion ? { archiveVersion } : {}),
      chunkIds,
      name,
      pageEnd,
      pageStart,
      sourceId,
    })
  );

const buildLegacySourceName = (
  references: ContextAnswerState['documentSourceReferences']
): string | undefined => {
  if (!references?.length) {
    return undefined;
  }
  const names = references.map(reference => sanitizeContextSourceDisplayName(reference.name));
  return names.length === 1 ? names[0] : `${names.length} fonti originali: ${names.join(' | ')}`;
};

const buildContextDraftLesson = (
  contextAnswer: ContextAnswerState,
  requestState: ContextRequestState | undefined
): LearningSection | null => {
  if (!contextAnswer.lessonId || !requestState?.lessonTitle) {
    return null;
  }

  return {
    id: contextAnswer.lessonId,
    title: requestState.lessonTitle,
    description: requestState.lessonDescription || '',
    isCompleted: false,
    type: 'core',
    content: requestState.lessonContent || '',
  };
};

interface ContextAnswerPanelProps {
  readonly readPlaybackContext?: () => ContextAnswerState['playbackContext'];
  readonly pendingQuestion?: boolean;
  readonly docked?: boolean;
  readonly composerPortal?: HTMLElement | null;
  /** stopResponse is set while an answer is being generated. */
  readonly renderComposer?: (
    send: (text: string) => void,
    disabled: boolean,
    stopResponse?: () => void,
    tools?: ReactNode
  ) => ReactNode;
  /** Appends a recovered draft to the externally controlled composer. */
  readonly onReuseDraft?: (text: string) => void;
  readonly artifactActionFeedbackOverride?: 'saved';
  readonly artifactPreviewIdOverride?: string | null;
  readonly artifactPortalContainer?: HTMLElement | null;
  readonly autoScrollKey?: string;
  readonly contextAnswer: ContextAnswerState;
  readonly contextAnswerPanelRef: RefObject<HTMLDivElement | null>;
  readonly contextAnswerSize: ContextAnswerSize;
  readonly displayMessages?: UIMessage[];
  readonly handleContextAnswerResizeStart: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  readonly isDarkMode: boolean;
  readonly inputValueOverride?: string;
  readonly isMobileViewport: boolean;
  readonly libraryAssistantDataSource: LibraryAssistantDataSource;
  readonly messagesScrollTopOverride?: number;
  readonly currentLessonArtifactPayloads?: LearningArtifactRenderPayload[];
  readonly onClose: () => void;
  readonly onOverlayClose?: () => void;
  readonly onOpenLibraryReference: (reference: LibraryNavigationTarget) => void;
  readonly onSaveConversationNote: (
    target: ContextLessonMutationTarget,
    input: SaveConversationNoteInput
  ) => Promise<SaveConversationNoteResult>;
  readonly onUpdateConversationNote: (
    target: ContextLessonMutationTarget,
    input: SaveConversationNoteInput
  ) => Promise<SaveConversationNoteResult>;
  /** Saves a generated visual artifact directly as a lesson-level annotation. */
  readonly onSaveArtifactToLesson?: (
    target: ContextLessonMutationTarget,
    visual: StoredLessonVisual,
    artifactRef: { artifactId: string; kind: 'generated-visual'; title: string }
  ) => Promise<ContextArtifactMutationResult>;
  /** Replaces an already saved generated visual while preserving its artifact identity. */
  readonly onReplaceArtifactInLesson?: (
    target: ContextLessonMutationTarget,
    artifactId: string,
    visual: StoredLessonVisual
  ) => Promise<ContextArtifactMutationResult>;
}

const toolCardClassName =
  'rounded-[1.4rem] border border-stone-200/90 bg-[#fbf7ef] px-4 py-3 text-sm text-stone-700 shadow-[0_12px_28px_-22px_rgba(46,34,16,0.55)] dark:border-stone-400/95 dark:bg-stone-700/90 dark:text-stone-200';
const autoSubmittedInitialQuestionIds = new Set<string>();

// If a requestAddToNotes tool stays in input-available without valid input,
// show fallback buttons after this many ms and auto-reject after HARD_TIMEOUT_MS.
const STUCK_TOOL_GRACE_MS = 2_000;
const STUCK_TOOL_HARD_TIMEOUT_MS = 15_000;
const REPLACEMENT_DRAFT_TOOL_CALL_PREFIX = 'replacement-draft';

const upsertLearningArtifactPayload = (
  payloads: LearningArtifactRenderPayload[],
  payload: LearningArtifactRenderPayload
) => {
  const existingIndex = payloads.findIndex(
    currentPayload => currentPayload.summary.id === payload.summary.id
  );
  if (existingIndex < 0) {
    return [...payloads, payload];
  }

  const nextPayloads = [...payloads];
  nextPayloads[existingIndex] = payload;
  return nextPayloads;
};

export default function ContextAnswerPanel({ ...props }: ContextAnswerPanelProps) {
  return <ContextAnswerPanelSession key={props.contextAnswer.id} {...props} />;
}

function ContextAnswerPanelSession({
  readPlaybackContext,
  pendingQuestion = false,
  docked = false,
  composerPortal,
  renderComposer,
  onReuseDraft,
  artifactActionFeedbackOverride,
  artifactPreviewIdOverride,
  artifactPortalContainer,
  autoScrollKey,
  contextAnswer,
  contextAnswerPanelRef,
  contextAnswerSize,
  displayMessages,
  handleContextAnswerResizeStart,
  isDarkMode,
  inputValueOverride,
  isMobileViewport,
  libraryAssistantDataSource,
  messagesScrollTopOverride,
  currentLessonArtifactPayloads = [],
  onClose,
  onOverlayClose,
  onOpenLibraryReference,
  onSaveConversationNote,
  onUpdateConversationNote,
  onSaveArtifactToLesson,
  onReplaceArtifactInLesson,
}: ContextAnswerPanelProps) {
  const isPresent = useIsPresent();
  const [originLessonArtifactPayloads, setOriginLessonArtifactPayloads] = useState(
    () => currentLessonArtifactPayloads
  );
  const [input, setInput] = useState('');
  const [playbackContext, setPlaybackContext] = useState(contextAnswer.playbackContext);
  // The transport can read the new question's snapshot before React commits its header update.
  const requestPlaybackContextRef = useRef(playbackContext);
  const readCurrentPlaybackContext = useLatestValue(readPlaybackContext);
  const [readRequestPlaybackContext] = useState(() => () => requestPlaybackContextRef.current);
  const [capturePlaybackContext] = useState(() => () => {
    const snapshot = readCurrentPlaybackContext()?.();
    if (!snapshot) return;
    requestPlaybackContextRef.current = snapshot;
    setPlaybackContext(snapshot);
  });
  const [hasRequestedResponseStop, setHasRequestedResponseStop] = useState(false);
  const mutationTarget: ContextLessonMutationTarget = {
    lessonId: contextAnswer.lessonId,
    projectId: contextAnswer.projectId,
  };
  const displayedInput = inputValueOverride ?? input;
  const hasExternalComposer = Boolean(
    composerPortal && renderComposer && (docked || !isMobileViewport)
  );
  const [isToolMenuOpen, setIsToolMenuOpen] = useState(false);
  const [, setIsChatScrolled] = useState(false);
  const [isChatNotAtBottom, setIsChatNotAtBottom] = useState(false);
  const handleChatScroll = () => {
    if (messagesScrollTopOverride !== undefined) return;
    const el = messagesContainerRef.current;
    if (!el) return;
    const scrolled = el.scrollTop > 0;
    const notAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight > 1;
    setIsChatScrolled(scrolled);
    setIsChatNotAtBottom(notAtBottom);
  };
  const [toolPreferences, setToolPreferences] = useState<ContextChatToolPreferences>({
    annotate: false,
    generateArtifacts: false,
    webSearch: false,
  });
  const [artifactPayloadsByToolCallId, setArtifactPayloadsByToolCallId] = useState<
    Record<string, LearningArtifactRenderPayload[]>
  >({});
  const [generatedVisualsByArtifactId, setGeneratedVisualsByArtifactId] = useState<
    Record<string, StoredLessonVisual>
  >({});
  const [artifactRegenerationStates, setArtifactRegenerationStates] =
    useState<ChatArtifactRegenerationStates>({});
  const [generatingArtifactToolCallIds, setGeneratingArtifactToolCallIds] = useState<Set<string>>(
    new Set()
  );
  const hasSubmittedInitialQuestionRef = useRef(false);
  const responseControl = useChatResponseControl();
  const [pendingNoteCorrection] = useState(() => {
    type Correction = NonNullable<ReturnType<typeof readContextNoteCorrection>> & {
      guard: ChatToolCallGuard;
      snapshotId: Promise<string>;
    };
    let pending: Correction | undefined;
    let active: Correction | undefined;
    return {
      activate: (correction: Correction | undefined) => {
        active = correction;
      },
      read: () => active,
      capture: (correction: Correction) => {
        pending = correction;
        active = correction;
      },
      take: () => {
        const correction = pending;
        pending = undefined;
        return correction;
      },
    };
  });
  const contextStopButtonRef = useRef<HTMLButtonElement>(null);
  const [focusStopAfterSubmit, setFocusStopAfterSubmit] = useState(false);
  const toolMenuRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);

  // Tracks when each requestAddToNotes part entered input-available without
  // valid input, so we can show fallback buttons after GRACE and auto-reject
  // after HARD_TIMEOUT.
  const stuckToolTimestampsRef = useRef<Map<string, number>>(new Map());
  const latestGeneratedArtifactIdRef = useRef<string | null>(null);
  const conversationMessagesRef = useRef<ContextChatMessage[]>([]);
  const readUserRequest = () =>
    conversationMessagesRef.current
      .filter(message => message.role === 'user')
      .map(getUiMessageText)
      .join('\n\n') || contextAnswer.initialQuestion;
  const pendingArtifactSavesRef = useRef(new Map<string, Promise<boolean>>());

  const trackArtifactSave = (artifactIds: string[], completion: Promise<boolean>) => {
    // The original caller reports failures; approval needs the settled persistence state.
    const settledCompletion = completion.catch(() => false);
    for (const artifactId of artifactIds) {
      const pending = Promise.all([
        pendingArtifactSavesRef.current.get(artifactId),
        settledCompletion,
      ]).then(results => results.includes(true));
      pendingArtifactSavesRef.current.set(artifactId, pending);
      void pending.then(() => {
        if (pendingArtifactSavesRef.current.get(artifactId) === pending) {
          pendingArtifactSavesRef.current.delete(artifactId);
        }
      });
    }
  };

  const waitForArtifactSaves = async (artifactId: string): Promise<boolean> => {
    let pending = pendingArtifactSavesRef.current.get(artifactId);
    let saved = false;
    while (pending !== undefined) {
      const succeeded = await pending;
      saved = saved || succeeded;
      // Another save may have started while this operation settled.
      const next = pendingArtifactSavesRef.current.get(artifactId);
      pending = next === pending ? undefined : next;
    }
    return saved;
  };
  const [expiredGraceTools, setExpiredGraceTools] = useState<Set<string>>(new Set());
  const pendingNoteSaves = useRef(new Set<string>());
  const [processingNoteToolCallIds, setProcessingNoteToolCallIds] = useState<Set<string>>(
    new Set()
  );

  const { keyboardOffset, viewportHeight } = useMobileKeyboardOffset();

  const locale = getAppLocale();
  const noteCatalog = useMemo(
    () =>
      buildConversationNoteCatalog({
        content: contextAnswer.lessonContent ?? '',
        annotationId: contextAnswer.attachedAnnotationId,
        annotationSelector: contextAnswer.attachedAnnotationSelector,
        hasExistingNote: Boolean(
          contextAnswer.attachedAnnotationId || contextAnswer.attachedAnnotationNote?.trim()
        ),
        origin: { projectId: contextAnswer.projectId, lessonId: contextAnswer.lessonId },
        locale,
        selection:
          contextAnswer.contextScope === 'lesson'
            ? undefined
            : {
                selectedText: contextAnswer.selectedText,
                selectedTextStart: contextAnswer.selectedTextStart,
                contextBefore: contextAnswer.contextBefore,
                contextAfter: contextAnswer.contextAfter,
              },
      }),
    [
      contextAnswer.lessonContent,
      contextAnswer.attachedAnnotationId,
      contextAnswer.attachedAnnotationSelector,
      contextAnswer.attachedAnnotationNote,
      contextAnswer.projectId,
      contextAnswer.lessonId,
      contextAnswer.selectedText,
      contextAnswer.selectedTextStart,
      contextAnswer.contextBefore,
      contextAnswer.contextAfter,
      contextAnswer.contextScope,
      locale,
    ]
  );
  const [noteCatalogSnapshot] = useState(() => {
    let sent = noteCatalog;
    return {
      read: () => sent,
      capture: (catalog: typeof noteCatalog) => {
        sent = catalog;
      },
    };
  });
  const [noteTargets, setNoteTargets] = useState<
    Record<string, ReturnType<typeof validateConversationNotePassage>['target']>
  >({});
  const [recoveredNoteToolCallIds, setRecoveredNoteToolCallIds] = useState<Set<string>>(new Set());
  const [noteDiagnostics] = useState(createContextNoteDiagnostics);
  const currentContextRequestState = useMemo<ContextRequestState>(
    () => ({
      attachedAnnotationNote: contextAnswer.attachedAnnotationNote,
      attachedAnnotationText: contextAnswer.attachedAnnotationText,
      contextAfter: contextAnswer.contextAfter,
      contextBefore: contextAnswer.contextBefore,
      contextScope: contextAnswer.contextScope,
      sourceReferences: serializeContextSourceReferences(contextAnswer.documentSourceReferences),
      sourceName: buildLegacySourceName(contextAnswer.documentSourceReferences),
      noteCatalog,
      lessonContent: contextAnswer.lessonContent,
      lessonDescription: contextAnswer.lessonDescription,
      lessonTitle: contextAnswer.lessonTitle,
      lessonId: contextAnswer.lessonId,
      projectId: contextAnswer.projectId,
      projectTitle: contextAnswer.projectTitle,
      selectedText: contextAnswer.selectedText,
      selectedTextStart: contextAnswer.selectedTextStart,
      sourceKind: contextAnswer.sourceKind,
      sourceMaterial: contextAnswer.sourceMaterial,
      toolPreferences,
    }),
    [
      noteCatalog,
      contextAnswer.attachedAnnotationNote,
      contextAnswer.attachedAnnotationText,
      contextAnswer.contextAfter,
      contextAnswer.contextBefore,
      contextAnswer.contextScope,
      contextAnswer.documentSourceReferences,
      contextAnswer.lessonContent,
      contextAnswer.lessonDescription,
      contextAnswer.lessonTitle,
      contextAnswer.lessonId,
      contextAnswer.projectId,
      contextAnswer.projectTitle,
      contextAnswer.selectedText,
      contextAnswer.selectedTextStart,
      contextAnswer.sourceKind,
      contextAnswer.sourceMaterial,
      toolPreferences,
    ]
  );
  const readContextRequestState = useLatestValue(currentContextRequestState);

  const transport = useMemo(
    () =>
      new ContextNoteChatTransport<ContextChatMessage>({
        api: `${getBackendUrl()}/api/chat/context`,
        fetch: fetchWithSupabaseAuth,
        normalizeNoteInput: input => {
          const correction = pendingNoteCorrection.read();
          return correction?.guard.isCurrent()
            ? preserveContextNoteInput(input, correction.input, correction.recovery)
            : input;
        },
        // `useChat` keeps the initial transport instance, so request data comes from its stable store.
        prepareSendMessagesRequest: async ({ headers, id, messages }) => {
          const correction = pendingNoteCorrection.take();
          const finishCorrection =
            correction && noteDiagnostics.measureCorrection(correction.toolCallId);
          const currentRequestState = readContextRequestState();
          const snapshotChanged =
            correction &&
            (await correction.snapshotId) !== (await currentRequestState.noteCatalog.snapshotId);
          if (snapshotChanged) correction.recovery = 'refresh_context';
          const catalog =
            correction?.recovery === 'refresh_context'
              ? buildConversationNoteCatalog(currentRequestState.noteCatalog)
              : currentRequestState.noteCatalog;
          let outcome: 'complete' | 'clipped' | 'unavailable' = 'complete';
          if (catalog.entries.length < catalog.totalEntries) outcome = 'clipped';
          if (!catalog.entries.length) outcome = 'unavailable';
          const snapshotId = await catalog.snapshotId;
          if (correction && !correction.guard.isCurrent()) {
            throw new DOMException('Response superseded', 'AbortError');
          }
          noteCatalogSnapshot.capture(catalog);
          pendingNoteCorrection.activate(correction);
          if (correction) {
            void finishCorrection?.({
              phase: 'correction',
              recovery: correction.recovery,
              outcome: 'requested',
              contextScope: currentRequestState.contextScope ?? 'selection',
            });
          }
          void noteDiagnostics.report(snapshotId, {
            phase: 'catalog',
            contextScope: currentRequestState.contextScope ?? 'selection',
            durationMs: catalog.durationMs,
            totalEntries: catalog.totalEntries,
            includedEntries: catalog.entries.length,
            serializedChars: serializeContextNoteView(catalog.records).length,
            outcome,
          });

          return {
            headers,
            body: {
              id,
              messages: snapshotChanged
                ? refreshContextNoteMessages(messages, correction.toolCallId)
                : messages,
              contextAfter: currentRequestState.contextAfter,
              contextBefore: currentRequestState.contextBefore,
              contextScope: currentRequestState.contextScope || 'selection',
              noteCatalog: {
                records: catalog.records,
                snapshotId,
                selectionId: catalog.selectionId,
              },
              lessonContent: currentRequestState.lessonContent,
              lessonDescription: currentRequestState.lessonDescription,
              lessonTitle: currentRequestState.lessonTitle,
              playbackContext: readRequestPlaybackContext(),
              projectId: currentRequestState.projectId,
              projectTitle: currentRequestState.projectTitle,
              selectedText: currentRequestState.selectedText,
              sourceKind: currentRequestState.sourceKind,
              sourceMaterial: currentRequestState.sourceMaterial,
              sourceName: currentRequestState.sourceName,
              sourceReferences: currentRequestState.sourceReferences,
              attachedAnnotationNote: currentRequestState.attachedAnnotationNote,
              attachedAnnotationText: currentRequestState.attachedAnnotationText,
              toolPreferences: currentRequestState.toolPreferences,
            },
          };
        },
      }),
    [
      noteCatalogSnapshot,
      noteDiagnostics,
      pendingNoteCorrection,
      readContextRequestState,
      readRequestPlaybackContext,
    ]
  );

  const artifactPayloadsById = useMemo(() => {
    const payloads = new Map(
      originLessonArtifactPayloads.map(payload => [payload.summary.id, payload])
    );
    for (const payload of Object.values(artifactPayloadsByToolCallId).flat()) {
      if (!payloads.has(payload.summary.id)) payloads.set(payload.summary.id, payload);
    }
    return payloads;
  }, [artifactPayloadsByToolCallId, originLessonArtifactPayloads]);

  const savedArtifactIds = useMemo(
    () => new Set(originLessonArtifactPayloads.map(payload => payload.summary.id)),
    [originLessonArtifactPayloads]
  );

  const contextChat = useChat<ContextChatMessage>({
    id: contextAnswer.id,
    transport,
    experimental_throttle: 96,
    sendAutomaticallyWhen: ({ messages }) => {
      if (!responseControl.canContinue()) return false;
      const correction = readContextNoteCorrection(messages);
      if (
        correction &&
        shouldContinueContextResponse(messages, true) &&
        responseControl.claimCorrection()
      ) {
        pendingNoteCorrection.capture({
          ...correction,
          snapshotId: noteCatalogSnapshot.read().snapshotId,
          guard: responseControl.guardToolCall({ ...correction, toolName: 'requestAddToNotes' }),
        });
        return true;
      }
      return shouldContinueContextResponse(messages);
    },
    onToolCall: async ({ toolCall }) => {
      if (toolCall.dynamic) {
        return;
      }
      const toolCallGuard = responseControl.guardToolCall(toolCall);
      const shouldContinueToolCall = toolCallGuard.isCurrent;
      const awaitTrackedToolCall = toolCallGuard.track;
      if (!shouldContinueToolCall()) {
        if (toolCall.toolName === 'requestAddToNotes') {
          void noteDiagnostics.report(toolCall.toolCallId, {
            phase: 'cancel',
            outcome: 'cancelled',
            contextScope: readContextRequestState().contextScope ?? 'selection',
            durationMs: 0,
          });
          void addToolOutput({
            tool: 'requestAddToNotes',
            toolCallId: toolCall.toolCallId,
            output: { status: 'cancelled' },
          });
          return;
        }
        void addToolOutput({
          tool: toolCall.toolName,
          toolCallId: toolCall.toolCallId,
          state: 'output-error',
          errorText: t('Annullato'),
        });
        return;
      }
      if (toolCall.toolName === 'requestAddToNotes') {
        const finishProposal = noteDiagnostics.measure(toolCall.toolCallId);
        const noteInput = isRequestAddToNotesInput(toolCall.input) ? toolCall.input : null;
        const currentState = readContextRequestState();
        if (noteInput) {
          const catalog = noteCatalogSnapshot.read();
          const { target, error } = validateConversationNotePassage({
            catalog,
            input: noteInput,
            current: currentState,
          });
          const accepted = !error;
          const correction = pendingNoteCorrection.read();
          if (accepted && correction?.guard.isCurrent()) {
            setRecoveredNoteToolCallIds(previous =>
              previous.has(correction.toolCallId)
                ? previous
                : new Set(previous).add(correction.toolCallId)
            );
          }
          void finishProposal({
            phase: 'proposal',
            outcome: accepted ? 'accepted' : 'validation_error',
            ...(error ? { code: error.code } : {}),
            candidateOutcomes: target ? ['anchorable'] : [],
            contextScope: currentState.contextScope ?? 'selection',
          });
          if (target) setNoteTargets(previous => ({ ...previous, [toolCall.toolCallId]: target }));
          if (error)
            void addToolOutput({
              tool: 'requestAddToNotes',
              toolCallId: toolCall.toolCallId,
              output: error,
            });
        }
        return;
      }
      if (toolCall.toolName === 'getCurrentLessonArtifacts') {
        const artifactInput = readCurrentLessonArtifactsToolInput(toolCall.input);
        const lessonPayloads = [...artifactPayloadsById.values()].filter(
          payload =>
            payload.summary.projectId === contextAnswer.projectId &&
            payload.summary.lessonId === contextAnswer.lessonId
        );
        const matchingPayloads = filterLearningArtifactPayloads(lessonPayloads, {
          artifactIds: artifactInput.artifactIds,
          kinds: artifactInput.kinds,
          maxResults: artifactInput.maxResults,
          query: artifactInput.query,
        });
        const renderPayloads = artifactInput.renderMode === 'attachments' ? matchingPayloads : [];
        setArtifactPayloadsByToolCallId(currentPayloads => ({
          ...currentPayloads,
          [toolCall.toolCallId]: renderPayloads,
        }));
        void addToolOutput({
          tool: 'getCurrentLessonArtifacts',
          toolCallId: toolCall.toolCallId,
          output: {
            artifactCount: matchingPayloads.length,
            artifacts: summarizeLearningArtifacts(matchingPayloads),
            renderMode: artifactInput.renderMode,
            renderedArtifactCount: renderPayloads.length,
          },
        });
      }

      if (toolCall.toolName === 'generateCurrentLessonArtifact') {
        const artifactInput = readGenerateCurrentLessonArtifactInput(toolCall.input);
        const projectId = contextAnswer.projectId;
        const currentState = readContextRequestState();
        const draftLesson = buildContextDraftLesson(contextAnswer, currentState);
        const userRequest = readUserRequest();
        const sourceArtifactId = artifactInput?.sourceArtifactId;
        const sourceArtifact = sourceArtifactId
          ? resolveContextArtifact(artifactPayloadsById, sourceArtifactId, contextAnswer)?.artifact
          : undefined;

        if (!artifactInput || !projectId || !draftLesson || !currentState) {
          void addToolOutput({
            tool: 'generateCurrentLessonArtifact',
            toolCallId: toolCall.toolCallId,
            output: {
              artifact: null,
              error: t('Non ho abbastanza contesto per generare un artefatto su questa lezione.'),
            },
          });
          return;
        }

        if (artifactInput.mode === 'replacement-draft' && !sourceArtifact) {
          void addToolOutput({
            tool: 'generateCurrentLessonArtifact',
            toolCallId: toolCall.toolCallId,
            output: {
              artifact: null,
              error: t('Non ho trovato un artefatto generato modificabile da usare come sorgente.'),
            },
          });
          return;
        }

        setGeneratingArtifactToolCallIds(prev => {
          const next = new Set(prev);
          next.add(toolCall.toolCallId);
          return next;
        });

        let draft: GeneratedLessonArtifactDraft | null = null;
        try {
          draft = await awaitTrackedToolCall(() =>
            generateLessonArtifactDraft({
              contextAfter: currentState.contextAfter,
              contextBefore: currentState.contextBefore,
              generationNotes: undefined,
              lesson: draftLesson,
              playbackContext: readRequestPlaybackContext(),
              userRequest,
              mode: artifactInput.mode,
              projectId,
              projectTitle: contextAnswer.projectTitle || t('Corso'),
              prompt: artifactInput.prompt || userRequest,
              requestKey: toolCall.toolCallId,
              requestedVisualKind: artifactInput.requestedVisualKind,
              revisionInstructions: artifactInput.revisionInstructions,
              selectedText: currentState.selectedText,
              sourceArtifact,
              sourceArtifactId,
            })
          );
        } catch (generationError) {
          if (shouldContinueToolCall()) {
            console.error('[Nous][Context artifact] Generation failed.', generationError);
          }
        } finally {
          if (shouldContinueToolCall()) {
            setGeneratingArtifactToolCallIds(prev => {
              if (!prev.has(toolCall.toolCallId)) return prev;
              const next = new Set(prev);
              next.delete(toolCall.toolCallId);
              return next;
            });
          }
        }
        if (!shouldContinueToolCall()) return;

        if (!draft) {
          void addToolOutput({
            tool: 'generateCurrentLessonArtifact',
            toolCallId: toolCall.toolCallId,
            output: {
              artifact: null,
              error: t(
                'Non sono riuscito a generare un artefatto visuale utile per questa richiesta.'
              ),
            },
          });
          return;
        }

        setGeneratedVisualsByArtifactId(currentVisuals => ({
          ...currentVisuals,
          [draft.artifactId]: draft.visual,
        }));
        latestGeneratedArtifactIdRef.current = draft.artifactId;
        setArtifactPayloadsByToolCallId(currentPayloads => ({
          ...currentPayloads,
          [toolCall.toolCallId]: [draft.payload],
        }));
        void addToolOutput({
          tool: 'generateCurrentLessonArtifact',
          toolCallId: toolCall.toolCallId,
          output: {
            artifact: draft.payload.summary,
            artifactId: draft.artifactId,
            renderedArtifactCount: 1,
          },
        });
      }

      if (isLibraryAssistantToolName(toolCall.toolName)) {
        const toolName = toolCall.toolName;
        let result: Awaited<ReturnType<typeof executeLibraryAssistantTool>>;
        try {
          result = await awaitTrackedToolCall(() =>
            executeLibraryAssistantTool({
              dataSource: libraryAssistantDataSource,
              input: toolCall.input,
              toolName,
            })
          );
        } catch (toolError) {
          if (!shouldContinueToolCall()) return;
          console.error('[Nous][Context library] Tool execution failed.', toolError);
          void addToolOutput({
            tool: toolCall.toolName,
            toolCallId: toolCall.toolCallId,
            state: 'output-error',
            errorText: t('Non sono riuscito a recuperare i dati della libreria.'),
          });
          return;
        }
        if (!shouldContinueToolCall()) return;

        if (toolName === 'getLearningArtifacts') {
          setArtifactPayloadsByToolCallId(currentPayloads => ({
            ...currentPayloads,
            [toolCall.toolCallId]: result.renderPayloads ?? [],
          }));
        }

        if (result.outputError) {
          void addToolOutput({
            tool: toolName,
            toolCallId: toolCall.toolCallId,
            state: 'output-error',
            errorText: result.outputError,
          });
          return;
        }

        void addToolOutput({
          tool: toolName,
          toolCallId: toolCall.toolCallId,
          output: result.output || {},
        });
      }
    },
  });
  const { addToolOutput, error, messages, sendMessage, status, stop } = contextChat;
  useLayoutEffect(() => {
    conversationMessagesRef.current = messages;
  }, [messages]);

  const retrievedArtifactIds = useMemo(() => getRetrievedArtifactIds(messages), [messages]);
  const replacementDraftPayloads = useMemo(
    () =>
      Object.entries(artifactPayloadsByToolCallId).flatMap(([toolCallId, payloads]) =>
        toolCallId.startsWith(REPLACEMENT_DRAFT_TOOL_CALL_PREFIX) ? payloads : []
      ),
    [artifactPayloadsByToolCallId]
  );
  const artifactRegenerationLifecycle = useMemo<ChatArtifactRegenerationLifecycle>(
    () => ({
      replacementSourceArtifactIds: new Set(
        replacementDraftPayloads.flatMap(payload =>
          payload.summary.kind === 'generated-visual' && payload.summary.replacementOfArtifactId
            ? [payload.summary.replacementOfArtifactId]
            : []
        )
      ),
      setStates: setArtifactRegenerationStates,
      states: artifactRegenerationStates,
    }),
    [artifactRegenerationStates, replacementDraftPayloads]
  );

  useEffect(() => {
    const initialQuestion = contextAnswer.initialQuestion.trim();
    if (
      hasSubmittedInitialQuestionRef.current ||
      !initialQuestion ||
      messages.length > 0 ||
      autoSubmittedInitialQuestionIds.has(contextAnswer.id)
    ) {
      return;
    }

    hasSubmittedInitialQuestionRef.current = true;
    autoSubmittedInitialQuestionIds.add(contextAnswer.id);
    responseControl.begin();
    void sendMessage({ text: initialQuestion });
  }, [
    contextAnswer.id,
    contextAnswer.initialQuestion,
    messages.length,
    sendMessage,
    responseControl,
  ]);

  useEffect(() => {
    if (!isToolMenuOpen) {
      return;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || toolMenuRef.current?.contains(target)) {
        return;
      }

      setIsToolMenuOpen(false);
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      onOverlayClose?.();
    };
  }, [isToolMenuOpen, onOverlayClose]);

  const handleRejectNoteRequest = (toolCallId: string) => {
    void noteDiagnostics.report(toolCallId, {
      phase: 'decision',
      outcome: 'declined',
      contextScope: readContextRequestState().contextScope ?? 'selection',
      durationMs: 0,
    });
    void addToolOutput({
      tool: 'requestAddToNotes',
      toolCallId,
      output: { status: 'declined' },
    });
  };

  const handleApproveNoteRequest = async (
    toolCallId: string,
    inputValue: RequestAddToNotesInput
  ) => {
    if (pendingNoteSaves.current.has(toolCallId)) {
      return;
    }

    const target = noteTargets[toolCallId];
    if (!target) {
      void addToolOutput({
        tool: 'requestAddToNotes',
        toolCallId,
        output: createContextNoteValidationError(
          'unknown_passage',
          readContextRequestState().noteCatalog.entries.map(entry => entry.id)
        ),
      });
      return;
    }
    const finishSave = noteDiagnostics.measure(toolCallId);
    const currentState = readContextRequestState();
    const contextScope = currentState.contextScope ?? 'selection';
    void noteDiagnostics.report(toolCallId, {
      phase: 'decision',
      outcome: 'approved',
      contextScope,
      durationMs: 0,
    });
    const hasExistingNote = target.hasExistingNote;
    const mode: 'new' | 'update' = hasExistingNote ? 'update' : 'new';
    const runMutation = mode === 'update' ? onUpdateConversationNote : onSaveConversationNote;

    pendingNoteSaves.current.add(toolCallId);
    setProcessingNoteToolCallIds(previous => {
      const next = new Set(previous);
      next.add(toolCallId);
      return next;
    });

    try {
      const noteArtifactIds = resolveRequestedNoteArtifactIds(
        inputValue.artifactIds,
        latestGeneratedArtifactIdRef.current
      );
      const hasUnsavableArtifact = noteArtifactIds.some(artifactId => {
        const payload = artifactPayloadsById.get(artifactId);
        if (!payload) return retrievedArtifactIds.has(artifactId);
        return (
          payload.summary.kind !== 'generated-visual' &&
          (payload.summary.projectId !== contextAnswer.projectId ||
            payload.summary.lessonId !== contextAnswer.lessonId)
        );
      });
      if (hasUnsavableArtifact) {
        void finishSave({
          phase: 'save',
          outcome: 'save_error',
          code: 'artifact_unavailable',
          contextScope,
        });
        void addToolOutput({
          tool: 'requestAddToNotes',
          toolCallId,
          output: { status: 'save_error', mode, code: 'artifact_unavailable' },
        });
        return;
      }
      const candidate: SaveConversationNoteInput = {
        ...target.anchor,
        exactTarget: {
          content: target.content,
          selector: target.selector,
          segments: target.segments,
        },
        annotationId: target.annotationId,
        artifactRefs: noteArtifactIds.flatMap(artifactId => {
          const payload = artifactPayloadsById.get(artifactId);
          return payload
            ? [
                {
                  artifactId,
                  kind: payload.summary.kind,
                  title: payload.summary.title,
                },
              ]
            : [];
        }),
        generatedVisuals: noteArtifactIds.flatMap(artifactId => {
          const generatedVisual = generatedVisualsByArtifactId[artifactId];
          if (generatedVisual) return [generatedVisual];

          const retrievedPayload = artifactPayloadsById.get(artifactId);
          return retrievedPayload?.summary.kind === 'generated-visual' &&
            'visual' in retrievedPayload
            ? [retrievedPayload.visual]
            : [];
        }),
        note: inputValue.noteDraft,
      };

      const saveRequest = runMutation(target.origin ?? mutationTarget, candidate);
      trackArtifactSave(
        noteArtifactIds,
        saveRequest.then(result => result.saved)
      );
      const result = await saveRequest;
      if (result.saved) {
        const originLesson = buildContextDraftLesson(contextAnswer, currentState);
        const originProjectId = contextAnswer.projectId;
        const savedVisuals = candidate.generatedVisuals;
        if (originLesson && originProjectId && savedVisuals?.length) {
          setOriginLessonArtifactPayloads(currentPayloads =>
            savedVisuals.reduce(
              (nextPayloads, visual) =>
                upsertLearningArtifactPayload(
                  nextPayloads,
                  buildGeneratedVisualLearningArtifactPayload({
                    lesson: originLesson,
                    projectId: originProjectId,
                    projectTitle: contextAnswer.projectTitle || t('Corso'),
                    visual,
                  })
                ),
              currentPayloads
            )
          );
        }
        void finishSave({
          phase: 'save',
          outcome: 'saved',
          contextScope,
        });
        void addToolOutput({
          tool: 'requestAddToNotes',
          toolCallId,
          output: {
            status: 'saved',
            mode,
            annotationId: result.annotationId,
          },
        });
        return;
      }

      void finishSave({
        phase: 'save',
        outcome: 'save_error',
        code: result.code ?? 'save_failed',
        contextScope,
      });
      void addToolOutput({
        tool: 'requestAddToNotes',
        toolCallId,
        output: { status: 'save_error', mode, code: result.code ?? 'save_failed' },
      });
    } catch {
      void finishSave({
        phase: 'save',
        outcome: 'save_error',
        code: 'save_failed',
        contextScope,
      });
      void addToolOutput({
        tool: 'requestAddToNotes',
        toolCallId,
        output: { status: 'save_error', mode, code: 'save_failed' },
      });
    } finally {
      pendingNoteSaves.current.delete(toolCallId);
      setProcessingNoteToolCallIds(previous => {
        if (!previous.has(toolCallId)) {
          return previous;
        }
        const next = new Set(previous);
        next.delete(toolCallId);
        return next;
      });
    }
  };

  const handleSaveGeneratedArtifact = async ({ artifactId }: ChatArtifactActionRequest) => {
    const payload = artifactPayloadsById.get(artifactId);
    if (!payload || !('visual' in payload)) {
      return { error: t("Non ho trovato l'artefatto da salvare."), succeeded: false };
    }

    const visual = generatedVisualsByArtifactId[artifactId];
    if (!visual) {
      return { error: t("Non ho trovato l'artefatto da salvare."), succeeded: false };
    }

    const artifactRef = {
      artifactId,
      kind: 'generated-visual',
      title: payload.summary.title,
    } as const;
    if (onSaveArtifactToLesson) {
      const saveRequest = onSaveArtifactToLesson(mutationTarget, visual, artifactRef);
      trackArtifactSave(
        [artifactId],
        saveRequest.then(result => result.succeeded)
      );
      const result = await saveRequest;
      if (result.succeeded) {
        setOriginLessonArtifactPayloads(currentPayloads =>
          upsertLearningArtifactPayload(currentPayloads, { ...payload, visual })
        );
      }
      return result;
    }
    return { error: t("Non sono riuscito a salvare l'artefatto."), succeeded: false };
  };

  const handleRegenerateArtifact = async ({
    artifactId,
    instructions,
  }: ChatArtifactRegenerateRequest): Promise<boolean> => {
    const playbackSnapshot = readPlaybackContext?.() ?? readRequestPlaybackContext();
    const payload = resolveContextArtifact(
      artifactPayloadsById,
      artifactId,
      contextAnswer
    )?.artifact;
    const currentState = readContextRequestState();
    const draftLesson = buildContextDraftLesson(contextAnswer, currentState);
    if (!payload || !('visual' in payload) || !contextAnswer.projectId || !draftLesson)
      return false;

    let draft: GeneratedLessonArtifactDraft | null;
    try {
      draft = await generateLessonArtifactDraft({
        contextAfter: currentState?.contextAfter,
        contextBefore: currentState?.contextBefore,
        lesson: draftLesson,
        playbackContext: playbackSnapshot,
        userRequest: readUserRequest(),
        mode: 'replacement-draft',
        projectId: contextAnswer.projectId,
        projectTitle: contextAnswer.projectTitle || t('Corso'),
        prompt: t('Modifica l artefatto "{artifactTitle}".', {
          artifactTitle: payload.summary.title,
        }),
        requestKey: `context-replacement-${artifactId}`,
        requestedVisualKind: getStoredLessonVisualKind(payload.visual),
        revisionInstructions: instructions,
        selectedText: currentState?.selectedText,
        sourceArtifact: payload,
        sourceArtifactId: artifactId,
      });
    } catch (error) {
      console.error('[Nous][Context artifact] Regeneration failed.', error);
      return false;
    }
    if (!draft) {
      return false;
    }

    setGeneratedVisualsByArtifactId(currentVisuals => ({
      ...currentVisuals,
      [draft.artifactId]: draft.visual,
    }));
    latestGeneratedArtifactIdRef.current = draft.artifactId;
    setArtifactPayloadsByToolCallId(currentPayloads => ({
      ...currentPayloads,
      [`${REPLACEMENT_DRAFT_TOOL_CALL_PREFIX}-${artifactId}-${Date.now()}`]: [draft.payload],
    }));
    return true;
  };

  const handleReplaceArtifact = async ({ artifactId }: ChatArtifactReplaceRequest) => {
    const replacement = resolveContextArtifact(artifactPayloadsById, artifactId, contextAnswer);
    const visual = generatedVisualsByArtifactId[artifactId];
    const originLesson = buildContextDraftLesson(contextAnswer, readContextRequestState());
    if (!replacement || !visual || !originLesson || !contextAnswer.projectId) {
      return { error: t("Non ho trovato l'artefatto da sostituire."), succeeded: false };
    }
    const { artifact, root, replacedIds } = replacement;
    const pendingSaveSucceeded = await waitForArtifactSaves(root.summary.id);
    const isSavedSource =
      pendingSaveSucceeded ||
      originLessonArtifactPayloads.some(source => source.summary.id === root.summary.id);
    let approvedPayload: ContextGeneratedArtifact = {
      ...artifact,
      summary: { ...artifact.summary, replacementOfArtifactId: undefined },
    };
    if (isSavedSource) {
      if (!onReplaceArtifactInLesson) {
        return { error: t("Non ho trovato l'artefatto da sostituire."), succeeded: false };
      }
      const result = await onReplaceArtifactInLesson(mutationTarget, root.summary.id, visual);
      if (!result.succeeded) return result;
      approvedPayload = buildGeneratedVisualLearningArtifactPayload({
        lesson: originLesson,
        projectId: contextAnswer.projectId,
        projectTitle: contextAnswer.projectTitle || t('Corso'),
        visual: { ...visual, id: root.visual.id },
      }) as ContextGeneratedArtifact;
      setOriginLessonArtifactPayloads(currentPayloads =>
        upsertLearningArtifactPayload(currentPayloads, approvedPayload)
      );
    }
    const updateMessageReferences = (message: ContextChatMessage): ContextChatMessage => ({
      ...message,
      parts: message.parts.map(part =>
        updateApprovedArtifactReference(part, replacedIds, approvedPayload.summary)
      ),
    });
    contextChat.setMessages(currentMessages => currentMessages.map(updateMessageReferences));
    setArtifactPayloadsByToolCallId(currentPayloads =>
      applyApprovedArtifactPayloads(currentPayloads, {
        artifactId,
        approvedPayload,
        replacedIds,
        isSavedSource,
      })
    );
    setGeneratedVisualsByArtifactId(currentVisuals => {
      const next = { ...currentVisuals };
      for (const replacedId of replacedIds) delete next[replacedId];
      next[approvedPayload.summary.id] = approvedPayload.visual;
      return next;
    });
    setArtifactRegenerationStates(currentStates => {
      const next = { ...currentStates };
      for (const replacedId of replacedIds) {
        if (next[replacedId] === 'succeeded') delete next[replacedId];
      }
      return next;
    });
    if (
      latestGeneratedArtifactIdRef.current &&
      replacedIds.has(latestGeneratedArtifactIdRef.current)
    ) {
      latestGeneratedArtifactIdRef.current = approvedPayload.summary.id;
    }
    return { succeeded: true };
  };

  const handleDiscardArtifact = ({ artifactId }: ChatArtifactActionRequest) => {
    setArtifactPayloadsByToolCallId(currentPayloads => {
      const next = { ...currentPayloads };
      for (const [key, payloads] of Object.entries(next)) {
        next[key] = payloads.filter(p => p.summary.id !== artifactId);
        if (next[key].length === 0) {
          delete next[key];
        }
      }
      return next;
    });
    setGeneratedVisualsByArtifactId(currentVisuals => {
      const next = { ...currentVisuals };
      delete next[artifactId];
      return next;
    });
    if (latestGeneratedArtifactIdRef.current === artifactId) {
      latestGeneratedArtifactIdRef.current = null;
    }
  };

  const settledHistoricalNotes = useRef(new Set<string>());
  useEffect(() => {
    let active = true;
    const pendingParts = messages.flatMap(message =>
      message.parts.map(part => ({ part, metadata: message.metadata }))
    );
    const restore = async () => {
      for (const { part, metadata } of pendingParts) {
        if (
          !isToolUIPart(part) ||
          part.type !== 'tool-requestAddToNotes' ||
          part.state !== 'input-available' ||
          !isRequestAddToNotesInput(part.input)
        )
          continue;
        if (noteTargets[part.toolCallId] || settledHistoricalNotes.current.has(part.toolCallId))
          continue;
        const result =
          part.input.passageId === undefined
            ? validateConversationNotePassage({
                catalog: noteCatalog,
                input: part.input,
                current: { lessonContent: noteCatalog.content, ...noteCatalog.origin },
              })
            : await restoreConversationNotePassage(noteCatalog, part.input, metadata);
        if (!active || !responseControl.canContinue()) return;
        settledHistoricalNotes.current.add(part.toolCallId);
        if (result.target && !result.error)
          setNoteTargets(previous => ({ ...previous, [part.toolCallId]: result.target }));
        if (!result.error) continue;
        void noteDiagnostics.report(part.toolCallId, {
          phase: 'proposal',
          outcome: 'validation_error',
          code: result.error.code,
          candidateOutcomes: [],
          contextScope: contextAnswer.contextScope ?? 'selection',
          durationMs: 0,
        });
        void addToolOutput({
          tool: 'requestAddToNotes',
          toolCallId: part.toolCallId,
          output: result.error,
        });
      }
    };
    void restore();
    return () => {
      active = false;
    };
  }, [
    messages,
    noteCatalog,
    noteTargets,
    responseControl,
    noteDiagnostics,
    addToolOutput,
    contextAnswer.contextScope,
  ]);

  // Detect stuck requestAddToNotes parts (input-available without valid input)
  // and schedule grace/hard fallback timers via a 1s polling interval.
  useEffect(() => {
    const intervalId = setInterval(() => {
      const stuckTimestamps = stuckToolTimestampsRef.current;
      const now = Date.now();

      // Track new stuck parts from current messages
      for (const message of messages) {
        if (message.role !== 'assistant') {
          continue;
        }
        for (const part of message.parts ?? []) {
          if (
            !isToolUIPart(part) ||
            part.type !== 'tool-requestAddToNotes' ||
            part.state !== 'input-available' ||
            isRequestAddToNotesInput(part.input)
          ) {
            continue;
          }

          if (!stuckTimestamps.has(part.toolCallId)) {
            stuckTimestamps.set(part.toolCallId, now);
          }
        }
      }

      // Identify active stuck parts
      const activeStuckIds = new Set<string>();
      for (const message of messages) {
        if (message.role !== 'assistant') {
          continue;
        }
        for (const part of message.parts ?? []) {
          if (
            !isToolUIPart(part) ||
            part.type !== 'tool-requestAddToNotes' ||
            part.state !== 'input-available' ||
            isRequestAddToNotesInput(part.input)
          ) {
            continue;
          }
          activeStuckIds.add(part.toolCallId);
        }
      }

      // Clean up resolved parts
      for (const id of stuckTimestamps.keys()) {
        if (!activeStuckIds.has(id)) {
          stuckTimestamps.delete(id);
        }
      }

      if (activeStuckIds.size === 0) {
        return;
      }

      const graceIds = new Set<string>();
      const hardIds = new Set<string>();

      for (const [id, timestamp] of stuckTimestamps) {
        const elapsed = now - timestamp;
        if (elapsed >= STUCK_TOOL_HARD_TIMEOUT_MS) {
          hardIds.add(id);
        } else if (elapsed >= STUCK_TOOL_GRACE_MS) {
          graceIds.add(id);
        }
      }

      // Incomplete tool input is an automatic validation failure, never a learner refusal.
      for (const id of hardIds) {
        const stuckSince = stuckTimestamps.get(id) ?? now;
        stuckTimestamps.delete(id);
        void noteDiagnostics.report(id, {
          phase: 'proposal',
          outcome: 'validation_error',
          code: 'invalid_input',
          contextScope: readContextRequestState().contextScope ?? 'selection',
          durationMs: now - stuckSince,
          candidateOutcomes: [],
        });
        addToolOutput({
          tool: 'requestAddToNotes',
          toolCallId: id,
          output: createContextNoteValidationError('invalid_input'),
        });
      }

      // Grace period: show fallback buttons (avoid set identity no-op)
      if (graceIds.size > 0) {
        setExpiredGraceTools(prev => {
          const changed = Array.from(graceIds).some(id => !prev.has(id));
          if (!changed) {
            return prev;
          }
          const next = new Set(prev);
          for (const id of graceIds) {
            next.add(id);
          }
          return next;
        });
      }
    }, 1_000);

    return () => clearInterval(intervalId);
  }, [messages, addToolOutput, noteDiagnostics, readContextRequestState]);

  const isLoading = status === 'submitted' || status === 'streaming';
  const isStoppingResponse = isLoading && hasRequestedResponseStop;
  const isWaitingForNoteDecision = hasPendingAddToNotesRequest(messages);
  const isComposerDisabled =
    status === 'submitted' || isStoppingResponse || isWaitingForNoteDecision;
  const hasActiveToolPreference =
    toolPreferences.annotate || toolPreferences.generateArtifacts || toolPreferences.webSearch;

  useEffect(() => {
    if (!isLoading || !focusStopAfterSubmit) return;
    const stopButton =
      composerPortal?.querySelector<HTMLElement>('[data-context-menu-target="stop"]') ??
      contextStopButtonRef.current;
    stopButton?.focus();
  }, [composerPortal, focusStopAfterSubmit, isLoading]);

  useEffect(() => {
    if (isLoading || !hasRequestedResponseStop) return;
    const input =
      composerPortal?.querySelector<HTMLElement>('[data-context-menu-target="input"]') ??
      document.querySelector<HTMLElement>(
        `[data-chat-composer-target="${CONTEXT_ANSWER_INPUT_TARGET}"]`
      );
    input?.focus();
  }, [composerPortal, hasRequestedResponseStop, isLoading]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: messages.length triggers scroll on new arrival
  useLayoutEffect(() => {
    if (!messagesContainerRef.current) return;
    messagesContainerRef.current.scrollTop =
      messagesScrollTopOverride === undefined ? messagesContainerRef.current.scrollHeight : 0;
  }, [autoScrollKey, messages.length, messagesScrollTopOverride]);

  const handleSubmit = (text = displayedInput) => {
    if (isComposerDisabled) {
      return;
    }

    const trimmedInput = text.trim();
    if (!trimmedInput) {
      return;
    }

    const focused = document.activeElement;
    setFocusStopAfterSubmit(
      !isMobileViewport &&
        focused instanceof HTMLElement &&
        (focused.dataset.chatComposerTarget === CONTEXT_ANSWER_SUBMIT_TARGET ||
          (focused.dataset.contextMenuTarget === 'submit' &&
            Boolean(composerPortal?.contains(focused))))
    );

    if (isMobileViewport && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }

    responseControl.begin();
    setHasRequestedResponseStop(false);
    setInput('');
    setIsToolMenuOpen(false);
    capturePlaybackContext();
    void sendMessage({ text: trimmedInput });
  };

  const handleStopResponse = () => {
    if (!isLoading || isStoppingResponse) return;
    setHasRequestedResponseStop(true);
    setIsToolMenuOpen(false);
    setGeneratingArtifactToolCallIds(new Set());
    const cancelledToolCalls = responseControl.halt({
      parts: messages.flatMap(message => message.parts),
    });
    void stop();
    for (const call of cancelledToolCalls) {
      if (call.tool === 'requestAddToNotes') {
        void noteDiagnostics.report(call.toolCallId, {
          phase: 'cancel',
          outcome: 'cancelled',
          contextScope: readContextRequestState().contextScope ?? 'selection',
          durationMs: 0,
        });
        void addToolOutput({
          tool: 'requestAddToNotes',
          toolCallId: call.toolCallId,
          output: { status: 'cancelled' },
        });
      } else {
        void addToolOutput(cancelledToolOutput(call));
      }
    }
  };

  const handleSpeechTranscription = (transcription: string) => {
    setInput(currentInput => appendSpeechTranscription(currentInput, transcription));
  };

  const renderedMessages = (displayMessages as ContextChatMessage[] | undefined) ?? messages;
  const visibleMessages = dedupeUiMessagesById(renderedMessages).filter(message => {
    if (message.role === 'user') {
      return true;
    }

    return getUiMessageRenderableParts(message).length > 0;
  });
  const latestVisibleMessage = visibleMessages.at(-1);
  const activeResponseMessageId =
    latestVisibleMessage?.role === 'assistant' &&
    (status === 'submitted' ||
      status === 'streaming' ||
      status === 'error' ||
      shouldContinueContextResponse(messages) ||
      hasPendingResponsePart(latestVisibleMessage))
      ? latestVisibleMessage.id
      : null;

  const renderToolPart = (part: ContextChatMessage['parts'][number], messageId: string) => {
    if (!isToolUIPart(part)) {
      return null;
    }

    if (part.type === 'tool-requestAddToNotes') {
      const inputValue = isRequestAddToNotesInput(part.input) ? part.input : null;
      const noteDraft = readContextNoteDraft(part.input);
      const target = noteTargets[part.toolCallId];
      const passageText =
        target?.text ??
        (inputValue?.passageId === undefined ? inputValue?.selectedTextDraft : undefined);
      const outputValue = readContextNoteResult(part.output);
      const isRecoveredNote = recoveredNoteToolCallIds.has(part.toolCallId);
      const correction = pendingNoteCorrection.read();
      const isCorrectingNote =
        (isLoading || isWaitingForNoteDecision) &&
        correction?.toolCallId === part.toolCallId &&
        correction.guard.isCurrent();
      const isProcessing = processingNoteToolCallIds.has(part.toolCallId);
      const hasExistingNote =
        target?.hasExistingNote ?? Boolean(contextAnswer.attachedAnnotationNote?.trim());
      const noteArtifactPayloads =
        inputValue?.artifactIds?.flatMap(artifactId => {
          const payload = artifactPayloadsById.get(artifactId);
          return payload ? [payload] : [];
        }) || [];
      let cardTitle = t(
        hasExistingNote ? 'Vuoi aggiornare la nota collegata?' : 'Vuoi aggiungerlo alle note?'
      );
      if (outputValue?.status === 'validation_error')
        cardTitle = t(isRecoveredNote ? 'Nota proposta' : CONTEXT_NOTE_MESSAGES.unavailable);
      const approveLabel = t(hasExistingNote ? 'Aggiorna nota' : 'Aggiungi alle note');

      const renderResultPill = () => {
        if (!outputValue || isRecoveredNote) {
          return null;
        }

        if (outputValue.status === 'declined') {
          return (
            <div className="mt-3 inline-flex items-center gap-2 rounded-full bg-white/80 px-3 py-2 text-xs font-semibold text-stone-600 dark:bg-stone-800/60 dark:text-stone-200">
              <Check className="h-3.5 w-3.5" />
              <span>{t('Richiesta rifiutata, la conversazione continua senza salvare.')}</span>
            </div>
          );
        }

        if (outputValue.status === 'saved') {
          return (
            <div className="mt-3 inline-flex items-center gap-2 rounded-full bg-white/80 px-3 py-2 text-xs font-semibold text-stone-600 dark:bg-stone-800/60 dark:text-stone-200">
              <Check className="h-3.5 w-3.5" />
              <span>{t(outputValue.mode === 'update' ? 'Nota aggiornata.' : 'Nota salvata.')}</span>
            </div>
          );
        }

        let message: string;
        if (outputValue.status === 'cancelled') message = t('Annullato');
        else if (outputValue.status === 'validation_error') {
          message = t(
            outputValue.code === 'invalid_input'
              ? CONTEXT_NOTE_MESSAGES.invalidInput
              : CONTEXT_NOTE_MESSAGES.invalidAnchor
          );
        } else {
          message = t(
            outputValue.mode === 'update'
              ? 'Non sono riuscito ad aggiornare la nota.'
              : 'Non sono riuscito a salvare la nota.'
          );
        }
        return (
          <output className="mt-3 block rounded-2xl bg-red-50 px-3 py-2 text-xs font-semibold text-red-700 dark:bg-red-950/30 dark:text-red-200">
            {message}
          </output>
        );
      };

      const renderNoteDecision = () => {
        if (part.state === 'input-available' && inputValue && target) {
          if (isProcessing) {
            return (
              <output className="mt-3 inline-flex items-center gap-2 rounded-full bg-white/80 px-3 py-2 text-xs font-semibold text-stone-600 dark:bg-stone-800/60 dark:text-stone-200">
                <LoaderCircle className="h-3.5 w-3.5 motion-safe:animate-spin" />
                {t('Salvataggio…')}
              </output>
            );
          }
          return (
            <div className="mt-3 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => handleRejectNoteRequest(part.toolCallId)}
                className="rounded-full px-3 py-2 text-xs font-semibold text-stone-500 transition-colors hover:bg-stone-200/70 hover:text-stone-700 dark:text-stone-400 dark:hover:bg-stone-600 dark:hover:text-stone-100"
              >
                {t('No grazie')}
              </button>
              <button
                type="button"
                data-context-answer-target="note-approve"
                onClick={() => void handleApproveNoteRequest(part.toolCallId, inputValue)}
                className="rounded-full bg-stone-900 px-4 py-2 text-xs font-semibold text-stone-50 transition-colors hover:bg-stone-700 dark:bg-stone-100 dark:text-stone-900 dark:hover:bg-white"
              >
                {approveLabel}
              </button>
            </div>
          );
        }
        if (part.state === 'input-available' && expiredGraceTools.has(part.toolCallId)) {
          return (
            <div className="mt-3 space-y-2">
              <div className="rounded-full bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-700 dark:bg-amber-950/30 dark:text-amber-200">
                {t('Suggerimento non disponibile. Puoi riprovare.')}
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <button
                  type="button"
                  onClick={() => handleRejectNoteRequest(part.toolCallId)}
                  className="rounded-full px-3 py-2 text-xs font-semibold text-stone-500 transition-colors hover:bg-stone-200/70 hover:text-stone-700 dark:text-stone-400 dark:hover:bg-stone-600 dark:hover:text-stone-100"
                >
                  {t('No grazie')}
                </button>
              </div>
            </div>
          );
        }
        if (part.state === 'input-available') {
          return (
            <div className="mt-3 inline-flex items-center gap-2 rounded-full bg-white/80 px-3 py-2 text-xs font-semibold text-stone-600 dark:bg-stone-800/60 dark:text-stone-200">
              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
              <span>{t('Sto caricando i dettagli della nota proposta...')}</span>
            </div>
          );
        }
        if (part.state === 'output-available') {
          return renderResultPill();
        }
        if (part.state === 'output-error') {
          return (
            <div className="mt-3 rounded-full bg-red-50 px-3 py-2 text-xs font-semibold text-red-700 dark:bg-red-950/30 dark:text-red-200">
              {t('Non sono riuscito a salvare la nota.')}
            </div>
          );
        }
        return null;
      };

      return (
        <div key={`${messageId}-${part.toolCallId}`} className={toolCardClassName}>
          <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-stone-900 dark:text-stone-100">
            <StickyNote className="h-4 w-4" />
            <span>{cardTitle}</span>
          </div>

          {!outputValue || inputValue?.rationale ? (
            <p className="text-xs leading-5 text-stone-500 dark:text-stone-400">
              {inputValue?.rationale || t('Sto preparando il suggerimento da salvare nelle note.')}
            </p>
          ) : null}

          {noteDraft !== undefined ? (
            <div className="mt-3 space-y-2 rounded-[1rem] bg-white/70 px-3 py-2 dark:bg-stone-800/50">
              {passageText ? (
                <>
                  <p className="text-[0.7rem] font-semibold uppercase tracking-[0.16em] text-stone-400 dark:text-stone-500">
                    {t('Passaggio proposto')}
                  </p>
                  <p className="text-sm leading-6 text-stone-700 dark:text-stone-200">
                    "{passageText}"
                  </p>
                </>
              ) : null}
              <p className="text-[0.7rem] font-semibold uppercase tracking-[0.16em] text-stone-400 dark:text-stone-500">
                {t(hasExistingNote ? 'Nuova versione della nota' : 'Nota proposta')}
              </p>
              <p className="whitespace-pre-wrap text-sm leading-6 text-stone-700 dark:text-stone-200">
                {noteDraft}
              </p>
              {noteArtifactPayloads.length > 0 ? (
                <div className="pt-1">
                  <ChatArtifactRenderer
                    onOverlayClose={onOverlayClose}
                    portalContainer={artifactPortalContainer}
                    artifacts={noteArtifactPayloads}
                    isDarkMode={isDarkMode}
                    regenerationLifecycle={artifactRegenerationLifecycle}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          {renderNoteDecision()}
          {outputValue?.status === 'validation_error' &&
          noteDraft !== undefined &&
          !isCorrectingNote &&
          !isRecoveredNote ? (
            <button
              type="button"
              disabled={isComposerDisabled}
              onClick={() => {
                if (hasExternalComposer && onReuseDraft) onReuseDraft(noteDraft);
                else setInput(current => appendSpeechTranscription(current, noteDraft));
                const input =
                  composerPortal?.querySelector<HTMLElement>(
                    '[data-context-menu-target="input"]'
                  ) ??
                  document.querySelector<HTMLElement>(
                    `[data-chat-composer-target="${CONTEXT_ANSWER_INPUT_TARGET}"]`
                  );
                input?.focus();
              }}
              className="mt-3 rounded-full px-3 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-200/70 disabled:opacity-50 dark:text-stone-300 dark:hover:bg-stone-600"
            >
              {t('Riprendi bozza')}
            </button>
          ) : null}
        </div>
      );
    }

    if (
      part.type === 'tool-getCurrentLessonArtifacts' ||
      part.type === 'tool-getLearningArtifacts' ||
      part.type === 'tool-generateCurrentLessonArtifact'
    ) {
      const shouldRenderAttachments =
        part.type === 'tool-generateCurrentLessonArtifact' ||
        (part.output &&
          typeof part.output === 'object' &&
          (part.output as { renderMode?: unknown }).renderMode === 'attachments');
      if (!shouldRenderAttachments) {
        return null;
      }

      const outputArtifacts =
        part.output &&
        typeof part.output === 'object' &&
        Array.isArray((part.output as { artifacts?: unknown }).artifacts)
          ? (part.output as { artifacts: Array<{ id?: unknown }> }).artifacts || []
          : [];
      const outputArtifactIds = new Set(
        outputArtifacts
          .map(artifact => (typeof artifact.id === 'string' ? artifact.id : ''))
          .filter(Boolean)
      );
      const isGenerating = generatingArtifactToolCallIds.has(part.toolCallId);
      const artifactPayloads =
        artifactPayloadsByToolCallId[part.toolCallId] ||
        (outputArtifactIds.size > 0
          ? originLessonArtifactPayloads.filter(artifact =>
              outputArtifactIds.has(artifact.summary.id)
            )
          : []);
      // For generateCurrentLessonArtifact, treat any "tool waiting for output"
      // state as loading too — the React batching after onToolCall can otherwise
      // delay the skeleton until the slow draft call completes, leaving the user
      // staring at an empty chat for several seconds.
      const isAwaitingArtifactOutput =
        part.type === 'tool-generateCurrentLessonArtifact' &&
        (part.state === 'input-streaming' || part.state === 'input-available');
      const canMutateArtifacts = part.type !== 'tool-getLearningArtifacts';
      return (
        <ChatArtifactRenderer
          key={`${messageId}-${part.toolCallId}`}
          actionFeedbackOverride={artifactActionFeedbackOverride}
          artifacts={artifactPayloads}
          isDarkMode={isDarkMode}
          isLoading={(isGenerating || isAwaitingArtifactOutput) && artifactPayloads.length === 0}
          openArtifactIdOverride={artifactPreviewIdOverride}
          onOverlayClose={onOverlayClose}
          portalContainer={artifactPortalContainer}
          regenerationLifecycle={artifactRegenerationLifecycle}
          savedArtifactIds={savedArtifactIds}
          onDiscardArtifact={canMutateArtifacts ? handleDiscardArtifact : undefined}
          onRegenerateArtifact={canMutateArtifacts ? handleRegenerateArtifact : undefined}
          onReplaceArtifact={canMutateArtifacts ? handleReplaceArtifact : undefined}
          onSaveArtifact={
            part.type === 'tool-generateCurrentLessonArtifact'
              ? handleSaveGeneratedArtifact
              : undefined
          }
        />
      );
    }

    return null;
  };

  const conversationTools = (
    <div ref={toolMenuRef} className="relative flex shrink-0 items-center">
      <button
        type="button"
        onClick={() => setIsToolMenuOpen(currentValue => !currentValue)}
        disabled={isComposerDisabled}
        className={`flex h-10 w-10 items-center justify-center rounded-full transition-colors ${
          hasActiveToolPreference
            ? 'bg-orange-100 text-orange-700 hover:bg-orange-200 dark:bg-orange-500/15 dark:text-orange-200 dark:hover:bg-orange-500/25'
            : 'text-stone-400 hover:bg-stone-100 hover:text-stone-600 dark:text-stone-500 dark:hover:bg-zinc-700 dark:hover:text-stone-300'
        }`}
        title={t('Apri strumenti conversazione')}
        aria-expanded={isToolMenuOpen}
        aria-haspopup="menu"
      >
        <Plus className="h-4 w-4" />
      </button>

      {isToolMenuOpen ? (
        <div
          className="absolute bottom-[calc(100%+0.55rem)] left-0 z-20 w-[min(18.5rem,calc(100vw-5rem))] overflow-hidden rounded-2xl border border-stone-200/90 bg-white p-2 shadow-[0_18px_50px_-24px_rgba(24,24,27,0.4)] dark:border-zinc-600/80 dark:bg-stone-800"
          role="menu"
        >
          <button
            type="button"
            onClick={() =>
              setToolPreferences(currentPreferences => ({
                ...currentPreferences,
                annotate: !currentPreferences.annotate,
              }))
            }
            className="flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-stone-100/80 dark:hover:bg-stone-700/80"
            role="menuitemcheckbox"
            disabled={noteCatalog.entries.length === 0}
            aria-checked={toolPreferences.annotate}
          >
            <span
              className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md border ${
                toolPreferences.annotate
                  ? 'border-orange-500 bg-orange-500 text-white dark:border-orange-400 dark:bg-orange-400 dark:text-stone-900'
                  : 'border-stone-300 text-transparent dark:border-zinc-500'
              }`}
            >
              <Check className="h-3.5 w-3.5" />
            </span>
            <span className="min-w-0">
              <span className="flex items-center gap-2 text-sm font-medium text-stone-800 dark:text-zinc-100">
                <NotebookPen className="h-4 w-4 shrink-0 text-orange-600 dark:text-orange-300" />
                {t('Annota')}
              </span>
              <span className="mt-1 block text-xs leading-5 text-stone-500 dark:text-zinc-400">
                {t(
                  noteCatalog.entries.length === 0
                    ? CONTEXT_NOTE_MESSAGES.noPassages
                    : 'Segnala con forza che vuoi trasformare il chiarimento in una nota o aggiornare quella già collegata al passaggio.'
                )}
              </span>
            </span>
          </button>

          <button
            type="button"
            onClick={() =>
              setToolPreferences(currentPreferences => ({
                ...currentPreferences,
                webSearch: !currentPreferences.webSearch,
              }))
            }
            className="flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-stone-100/80 dark:hover:bg-stone-700/80"
            role="menuitemcheckbox"
            aria-checked={toolPreferences.webSearch}
          >
            <span
              className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md border ${
                toolPreferences.webSearch
                  ? 'border-orange-500 bg-orange-500 text-white dark:border-orange-400 dark:bg-orange-400 dark:text-stone-900'
                  : 'border-stone-300 text-transparent dark:border-zinc-500'
              }`}
            >
              <Check className="h-3.5 w-3.5" />
            </span>
            <span className="min-w-0">
              <span className="flex items-center gap-2 text-sm font-medium text-stone-800 dark:text-zinc-100">
                <Globe className="h-4 w-4 shrink-0 text-orange-600 dark:text-orange-300" />
                {t('Cerca sul web')}
              </span>
              <span className="mt-1 block text-xs leading-5 text-stone-500 dark:text-zinc-400">
                {t(
                  'Dai priorita a grounding e verifica con fonti esterne quando servono informazioni aggiornate o non presenti nel testo.'
                )}
              </span>
            </span>
          </button>

          <button
            type="button"
            onClick={() =>
              setToolPreferences(currentPreferences => ({
                ...currentPreferences,
                generateArtifacts: !currentPreferences.generateArtifacts,
              }))
            }
            className="flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-stone-100/80 dark:hover:bg-stone-700/80"
            role="menuitemcheckbox"
            aria-checked={toolPreferences.generateArtifacts}
          >
            <span
              className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md border ${
                toolPreferences.generateArtifacts
                  ? 'border-orange-500 bg-orange-500 text-white dark:border-orange-400 dark:bg-orange-400 dark:text-stone-900'
                  : 'border-stone-300 text-transparent dark:border-zinc-500'
              }`}
            >
              <Check className="h-3.5 w-3.5" />
            </span>
            <span className="min-w-0">
              <span className="flex items-center gap-2 text-sm font-medium text-stone-800 dark:text-zinc-100">
                <Sparkles className="h-4 w-4 shrink-0 text-orange-600 dark:text-orange-300" />
                {t('Genera artefatti visuali')}
              </span>
              <span className="mt-1 block text-xs leading-5 text-stone-500 dark:text-zinc-400">
                {t(
                  'Crea automaticamente mappe, grafici, diagrammi e widget per visualizzare i concetti del follow-up.'
                )}
              </span>
            </span>
          </button>
        </div>
      ) : null}
    </div>
  );
  const conversationTrailingControl = isLoading ? (
    <button
      ref={contextStopButtonRef}
      type="button"
      onClick={handleStopResponse}
      disabled={isStoppingResponse}
      aria-busy={isStoppingResponse || undefined}
      aria-label={t('Annulla')}
      title={t('Annulla')}
      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-orange-500 text-white transition-colors hover:bg-orange-600 disabled:cursor-not-allowed disabled:opacity-70 dark:bg-orange-400 dark:text-stone-950 dark:hover:bg-orange-300"
    >
      {isStoppingResponse ? (
        <LoaderCircle className="h-4 w-4 motion-safe:animate-spin" />
      ) : (
        <Square className="h-4 w-4 fill-current" />
      )}
    </button>
  ) : (
    <SpeechInputButton disabled={isComposerDisabled} onTranscription={handleSpeechTranscription} />
  );
  let panelPlacementClassName =
    'right-8 top-6 rounded-2xl animate-in slide-in-from-bottom-10 duration-500';
  let panelStyle: CSSProperties | undefined = docked ? undefined : contextAnswerSize;
  if (isMobileViewport && !docked) {
    panelPlacementClassName =
      'inset-x-0 h-[80dvh] rounded-t-[2rem] rounded-b-none border-x-0 border-b-0';
    panelStyle = {
      bottom: `${keyboardOffset}px`,
      maxHeight:
        viewportHeight === null ? `calc(100dvh - ${keyboardOffset}px)` : `${viewportHeight}px`,
    };
  } else if (docked) {
    panelPlacementClassName = 'rounded-2xl';
  }
  const stopComposerResponse = isLoading ? handleStopResponse : undefined;
  const answerPanel = (
    <motion.div
      ref={contextAnswerPanelRef}
      data-context-answer-panel="true"
      inert={!isPresent || undefined}
      className={`${docked ? 'relative h-[58dvh] max-h-[58dvh] w-full' : 'fixed'} z-50 flex flex-col overflow-hidden border border-stone-200 bg-white px-6 pb-5 pt-5 shadow-[0_10px_40px_-10px_rgba(0,0,0,0.2)] dark:border-zinc-700/60 dark:bg-zinc-800 ${panelPlacementClassName}`}
      style={panelStyle}
      initial={
        isMobileViewport && !docked ? { opacity: 0, transform: 'translate3d(0, 100%, 0)' } : false
      }
      animate={
        isMobileViewport && !docked ? { opacity: 1, transform: 'translate3d(0, 0, 0)' } : undefined
      }
      transition={isMobileViewport ? { duration: 0.15, ease: [0.2, 0.85, 0.25, 1] } : undefined}
    >
      <button
        type="button"
        data-context-answer-target="close"
        aria-label={t('Chiudi')}
        onClick={onClose}
        className="absolute right-4 top-4 rounded-full bg-gray-50 p-1 text-gray-400 hover:text-gray-600 dark:bg-zinc-700 dark:hover:text-gray-200"
      >
        <X className="h-4 w-4" />
      </button>

      <div className="mb-5 shrink-0 border-b border-stone-100/90 pb-4 pr-12 dark:border-zinc-700/60">
        <p className="mb-1.5 text-[0.7rem] font-semibold uppercase tracking-[0.18em] text-stone-400 dark:text-stone-500">
          {docked ? t('Approfondimento') : 'Follow-up'}
        </p>
        <p className="line-clamp-2 text-sm leading-6 text-stone-500 dark:text-stone-400">
          {playbackContext?.visual?.title ||
            playbackContext?.passage.title ||
            contextAnswer.selectedText}
        </p>
      </div>

      <div className="relative min-h-0 flex-1">
        <div
          ref={messagesContainerRef}
          data-context-answer-target="messages-scroll"
          onScroll={handleChatScroll}
          className="custom-scrollbar absolute inset-0 overflow-y-auto overflow-x-hidden pr-2"
          style={messagesScrollTopOverride === undefined ? undefined : { overflowY: 'hidden' }}
        >
          <div
            className="space-y-6 pb-5"
            style={
              messagesScrollTopOverride === undefined
                ? undefined
                : { transform: `translateY(-${Math.round(messagesScrollTopOverride)}px)` }
            }
          >
            {visibleMessages.map(message => {
              if (message.role === 'user') {
                return (
                  <div key={message.id} className="pt-2">
                    <div className="relative py-2 pl-4 font-serif text-base font-bold leading-[1.35] text-gray-900 dark:text-gray-100">
                      <span className="absolute bottom-2 left-0 top-2 w-0.5 rounded-full bg-orange-500" />
                      "{getUiMessageText(message)}"
                    </div>
                  </div>
                );
              }

              const renderableParts = getUiMessageRenderableParts(message);

              return (
                <div key={message.id} className="space-y-4">
                  <ChatToolActivityStrip
                    isMobileViewport={isMobileViewport}
                    messageId={message.id}
                    parts={message.parts}
                  />
                  {renderableParts.map(part =>
                    part.kind === 'text' ? (
                      <StreamingMarkdownRenderer
                        key={`${message.id}-${part.key}`}
                        content={part.text}
                        isStreaming={part.isStreaming}
                        isDarkMode={isDarkMode}
                        className="prose-sm prose-p:text-gray-600 dark:prose-p:text-gray-300"
                      />
                    ) : (
                      renderToolPart(part.part, `${message.id}-${part.key}`)
                    )
                  )}
                  <LibraryToolReferences
                    isResponseComplete={message.id !== activeResponseMessageId}
                    parts={message.parts}
                    onOpen={onOpenLibraryReference}
                  />
                </div>
              );
            })}

            {replacementDraftPayloads.length > 0 ? (
              <ChatArtifactRenderer
                onOverlayClose={onOverlayClose}
                portalContainer={artifactPortalContainer}
                artifacts={replacementDraftPayloads}
                savedArtifactIds={savedArtifactIds}
                isDarkMode={isDarkMode}
                onSaveArtifact={handleSaveGeneratedArtifact}
                onDiscardArtifact={handleDiscardArtifact}
                onRegenerateArtifact={handleRegenerateArtifact}
                onReplaceArtifact={handleReplaceArtifact}
                regenerationLifecycle={artifactRegenerationLifecycle}
              />
            ) : null}

            {pendingQuestion ? (
              <output className="text-sm text-stone-500 dark:text-stone-300">
                {t('Sto trascrivendo la domanda…')}
              </output>
            ) : null}
            {isLoading ? (
              <div className="text-sm text-stone-400 dark:text-stone-500">
                {t('Sto continuando a rispondere...')}
              </div>
            ) : null}

            {error ? (
              <div
                role="alert"
                className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-200"
              >
                {t('Non è stato possibile ottenere una risposta. Riprova tra poco.')}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {!hasExternalComposer ? (
        <div className="relative mt-5 shrink-0 border-t border-stone-100 pt-4 dark:border-zinc-700/60">
          <div
            className="pointer-events-none absolute -top-12 left-0 right-0 z-10 h-12 bg-gradient-to-b from-transparent to-white transition-opacity duration-200 dark:to-zinc-800"
            style={{ opacity: isChatNotAtBottom ? 1 : 0 }}
          />
          <ChatTextComposer
            value={displayedInput}
            onChange={setInput}
            onSubmit={() => handleSubmit()}
            placeholder={
              isWaitingForNoteDecision
                ? t('Accetta o rifiuta la nota proposta per continuare...')
                : t('Chiedi un follow-up su questa risposta...')
            }
            disabled={isComposerDisabled}
            inputDataTarget={CONTEXT_ANSWER_INPUT_TARGET}
            isLoading={isLoading}
            className="flex items-center gap-2"
            trailingContent={conversationTrailingControl}
            leadingContent={conversationTools}
            inputShellClassName="min-w-0 flex-1 rounded-full border border-stone-200/80 bg-stone-50/80 px-3 py-1.5 transition-colors focus-within:border-stone-300 focus-within:bg-white dark:border-stone-500/80 dark:bg-stone-700/70 dark:focus-within:border-stone-400 dark:focus-within:bg-stone-700"
            inputClassName="h-10 w-full min-w-0 border-0 bg-transparent px-2 text-sm text-stone-800 outline-none placeholder:text-stone-400 dark:text-stone-100 dark:placeholder:text-stone-400"
            submitButtonClassName={`${isLoading ? 'hidden' : 'flex'} h-10 w-10 shrink-0 items-center justify-center rounded-full bg-stone-900 text-stone-50 transition-colors hover:bg-stone-700 disabled:bg-stone-200 disabled:text-stone-500 dark:bg-stone-100 dark:text-stone-900 dark:hover:bg-white dark:disabled:bg-stone-700 dark:disabled:text-stone-500`}
            submitDataTarget={CONTEXT_ANSWER_SUBMIT_TARGET}
          />

          {hasActiveToolPreference ? (
            <div className="mt-2 flex flex-wrap gap-2">
              {toolPreferences.annotate ? (
                <span className="inline-flex items-center gap-2 rounded-full border border-orange-200 bg-orange-50/80 px-3 py-1.5 text-xs font-medium text-orange-700 dark:border-orange-500/40 dark:bg-orange-500/10 dark:text-orange-200">
                  <NotebookPen className="h-3.5 w-3.5" />
                  {t('Annota attivo')}
                </span>
              ) : null}
              {toolPreferences.generateArtifacts ? (
                <span className="inline-flex items-center gap-2 rounded-full border border-orange-200 bg-orange-50/80 px-3 py-1.5 text-xs font-medium text-orange-700 dark:border-orange-500/40 dark:bg-orange-500/10 dark:text-orange-200">
                  <Sparkles className="h-3.5 w-3.5" />
                  {t('Artefatti visuali attivi')}
                </span>
              ) : null}
              {toolPreferences.webSearch ? (
                <span className="inline-flex items-center gap-2 rounded-full border border-orange-200 bg-orange-50/80 px-3 py-1.5 text-xs font-medium text-orange-700 dark:border-orange-500/40 dark:bg-orange-500/10 dark:text-orange-200">
                  <Globe className="h-3.5 w-3.5" />
                  {t('Cerca sul web attivo')}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {!isMobileViewport && !docked ? (
        <button
          type="button"
          aria-label={t('Ridimensiona pannello risposta')}
          onPointerDown={handleContextAnswerResizeStart}
          className="absolute bottom-3 left-3 flex h-6 w-6 cursor-nesw-resize touch-none items-end justify-start rounded-md text-stone-300 transition-colors hover:bg-stone-100 hover:text-stone-500 dark:text-stone-500 dark:hover:bg-zinc-700 dark:hover:text-stone-300"
        >
          <svg viewBox="0 0 16 16" fill="none" className="h-4 w-4">
            <title>{t('Ridimensiona pannello risposta')}</title>
            <path d="M1 1L15 15" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            <path d="M1 5L11 15" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            <path d="M1 9L7 15" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
      ) : null}
    </motion.div>
  );
  return (
    <>
      {answerPanel}
      {isPresent && composerPortal && renderComposer && (docked || !isMobileViewport)
        ? createPortal(
            renderComposer(
              handleSubmit,
              isComposerDisabled,
              stopComposerResponse,
              conversationTools
            ),
            composerPortal
          )
        : null}
    </>
  );
}
