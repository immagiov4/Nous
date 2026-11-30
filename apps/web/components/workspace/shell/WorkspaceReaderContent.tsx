import {
  ORIGINAL_COURSE_ARCHIVE_SOURCE_NOTE,
  ORIGINAL_COURSE_SOURCE_NOTE,
} from '@shared/source/lessonSourceContract';
import { motion } from 'framer-motion';
import {
  Archive,
  Bold,
  BookOpen,
  ClipboardCheck,
  Code2,
  Eye,
  EyeOff,
  FileText,
  Heading2,
  List,
  LoaderCircle,
  MousePointerClick,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  READER_MOBILE_BOTTOM_FADE_HEIGHT_PX,
  READER_MOBILE_BOTTOM_FADE_MIN_ALPHA,
  READER_MOBILE_INITIAL_TOP_OFFSET_PX,
  READER_MOBILE_TOP_FADE_ALPHA_PROPERTY,
  READER_MOBILE_TOP_FADE_HEIGHT_PX,
} from '../../../constants/layout.ts';
import { translateUiMessage as t } from '../../../i18n/uiMessages.ts';
import type { GenerationProgressSnapshot } from '../../../services/openrouter/course/generationProgress.ts';
import { getYouTubeVideoClipsEnabled } from '../../../services/openrouter/research/youtubeResearchClient.ts';
import type {
  ApplicationExerciseNode,
  LearningArtifactRenderPayload,
  LessonContentBlock,
  LessonGeneratedVisualBlock,
  ResearchSourceReference,
  SectionAnnotation,
  StoredLessonVisual,
} from '../../../types.ts';
import {
  getGeneratedVisualSourceLabel,
  resolveGeneratedVisualArtifact,
} from '../../../utils/learning/artifacts.ts';
import {
  materializeSectionAnnotationMarks,
  resolveSectionAnnotationSegmentEntries,
  type SectionAnnotationBoundaryContext,
} from '../../../utils/learning/sectionAnnotationAnchors.ts';
import {
  resolveActiveSectionAnnotationHighlightTarget,
  supportsSectionAnnotationHighlights,
} from '../../../utils/learning/sectionAnnotationHighlights.ts';
import { stripTerminalLessonSourcesSection } from '../../../utils/markdown/lessonSources.ts';
import { buildVisibleProjection } from '../../../utils/markdown/textProjection.ts';
import { buildInlineQuizLayout } from '../../../utils/reader/inlineQuiz.ts';
import {
  deriveQuizFromLessonContentBlocks,
  normalizeLessonContentBlocks,
} from '../../../utils/reader/lessonContentBlocks.ts';
import {
  projectYouTubeClipCarousel,
  resolveTypedYouTubeClips,
  splitYouTubeClipCarouselContent,
} from '../../../utils/reader/youtubeClipCarousel.ts';
import {
  getStoredLessonVisualKind,
  isUserGeneratedLessonArtifact,
} from '../../../utils/visuals/storedLessonVisual.ts';
import ChatArtifactRenderer from '../../shared/ChatArtifactRenderer.tsx';
import GeneratedVisualFrame from '../../shared/GeneratedVisualFrame.tsx';
import GenerationProgress from '../../shared/GenerationProgress.tsx';
import MarkdownRenderer from '../../shared/MarkdownRenderer.tsx';
import SectionAnnotationProjectionFeedback from '../../shared/SectionAnnotationProjectionFeedback.tsx';
import SurfaceErrorBoundary from '../../shared/SurfaceErrorBoundary.tsx';
import ThinkingStream from '../../shared/ThinkingStream.tsx';
import LessonDocumentSources from './LessonDocumentSources.tsx';
import type { WorkspaceReaderContentModel } from './types.ts';
import WorkspaceReaderInlineQuestion from './WorkspaceReaderInlineQuestion.tsx';
import WorkspaceReaderQuizFooter from './WorkspaceReaderQuizFooter.tsx';
import YouTubeClipCarousel from './YouTubeClipCarousel.tsx';

const CONTEXT_MENU_HINT_STORAGE_KEY = 'nous-context-menu-hint-dismissed';
const MOBILE_READER_EDGE_FADE_MASK = `linear-gradient(to bottom, rgba(0, 0, 0, var(${READER_MOBILE_TOP_FADE_ALPHA_PROPERTY}, 1)) 0, black ${READER_MOBILE_TOP_FADE_HEIGHT_PX}px, black calc(100% - ${READER_MOBILE_BOTTOM_FADE_HEIGHT_PX}px), rgba(0, 0, 0, ${READER_MOBILE_BOTTOM_FADE_MIN_ALPHA}) 100%)`;
const buildMarkdownAnnotationBoundaryContexts = (
  blocks: LessonContentBlock[]
): Array<SectionAnnotationBoundaryContext | undefined> => {
  const visibleMarkdownByIndex = blocks.map(block =>
    block.type === 'markdown' ? buildVisibleProjection(block.markdown).text : ''
  );
  return visibleMarkdownByIndex.map((visibleMarkdown, index) =>
    visibleMarkdown
      ? {
          after: visibleMarkdownByIndex
            .slice(index + 1)
            .filter(Boolean)
            .join(' '),
          before: visibleMarkdownByIndex.slice(0, index).filter(Boolean).join(' '),
        }
      : undefined
  );
};

function FailedVisualSlot({
  block,
  onRetry,
}: {
  block: LessonGeneratedVisualBlock;
  onRetry?: (block: LessonGeneratedVisualBlock) => Promise<boolean>;
}) {
  const [status, setStatus] = useState<'error' | 'loading' | 'success'>('error');

  const retry = async () => {
    if (!onRetry || status === 'loading') return;
    setStatus('loading');
    try {
      setStatus((await onRetry(block)) ? 'success' : 'error');
    } catch {
      setStatus('error');
    }
  };

  return (
    <output
      className="my-8 block rounded-2xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-amber-950 dark:border-amber-900/70 dark:bg-amber-950/20 dark:text-amber-100"
      data-nous-speech="ignore"
    >
      <p className="text-sm font-semibold">
        {t(
          status === 'loading'
            ? 'Generazione esempio visuale…'
            : status === 'success'
              ? 'Esempio visuale integrato'
              : 'Esempio visuale non generato'
        )}
      </p>
      {status !== 'success' ? (
        <button
          type="button"
          className="mt-2 inline-flex items-center gap-2 rounded-full border border-amber-300 px-3 py-1.5 text-xs font-semibold disabled:cursor-wait disabled:opacity-60 dark:border-amber-800"
          disabled={!onRetry || status === 'loading'}
          onClick={() => void retry()}
        >
          {status === 'loading' ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : null}
          {t('Riprova')}
        </button>
      ) : null}
    </output>
  );
}

const createFallbackVisualArtifactPayload = ({
  activeSectionTitle,
  artifactId,
  projectId,
  title,
  visual,
}: {
  activeSectionTitle?: string | null;
  artifactId: string;
  projectId?: string | null;
  title?: string;
  visual: StoredLessonVisual;
}): LearningArtifactRenderPayload => ({
  searchText: '',
  summary: {
    createdAt: visual.createdAt,
    id: artifactId,
    kind: 'generated-visual',
    lessonId: '',
    lessonTitle: activeSectionTitle || '',
    previewMode: getStoredLessonVisualKind(visual) === 'html' ? 'chip-only' : 'thumbnail',
    projectId: projectId || '',
    projectTitle: '',
    sourceLabel: getGeneratedVisualSourceLabel(visual),
    title: title || visual.title?.replaceAll(/[_-]+/g, ' ').trim() || 'Esempio visuale',
  },
  visual,
});

const resolveAnnotationArtifactPayloads = ({
  activeSectionGeneratedVisualsById,
  activeSectionTitle,
  annotation,
  artifactPayloadById,
  projectId,
}: {
  activeSectionGeneratedVisualsById: WorkspaceReaderContentModel['activeSectionGeneratedVisualsById'];
  activeSectionTitle?: string | null;
  annotation: SectionAnnotation;
  artifactPayloadById: Map<string, LearningArtifactRenderPayload>;
  projectId?: string | null;
}): LearningArtifactRenderPayload[] =>
  (annotation.artifactRefs || []).flatMap(ref => {
    const payload = artifactPayloadById.get(ref.artifactId);
    if (payload) {
      return [payload];
    }

    if (ref.kind !== 'generated-visual') {
      return [];
    }

    const visual = resolveGeneratedVisualArtifact(
      ref.artifactId,
      activeSectionGeneratedVisualsById
    );
    return visual
      ? [
          createFallbackVisualArtifactPayload({
            activeSectionTitle,
            artifactId: ref.artifactId,
            projectId,
            title: ref.title,
            visual,
          }),
        ]
      : [];
  });

const getArtifactIdentity = (payload: LearningArtifactRenderPayload): string =>
  'visual' in payload ? `generated-visual:${payload.visual.id}` : payload.summary.id;

const dedupeArtifactPayloads = (
  payloads: LearningArtifactRenderPayload[]
): LearningArtifactRenderPayload[] => {
  const seenIds = new Set<string>();
  return payloads.filter(payload => {
    const artifactId = getArtifactIdentity(payload);
    if (seenIds.has(artifactId)) {
      return false;
    }
    seenIds.add(artifactId);
    return true;
  });
};

const isSavedGeneratedVisualPayload = (payload: LearningArtifactRenderPayload) =>
  payload.summary.kind === 'generated-visual' &&
  'visual' in payload &&
  isUserGeneratedLessonArtifact(payload.visual);

function LessonGenerationSkeleton({
  isDarkMode,
  isMobileViewport,
  lessonTitle,
  progress,
  reasoningText,
}: {
  isDarkMode: boolean;
  isMobileViewport: boolean;
  lessonTitle?: string | null;
  progress?: GenerationProgressSnapshot;
  reasoningText?: string;
}) {
  if (progress) {
    return <GenerationProgress displayMode="embedded" progress={progress} />;
  }

  const hasReasoningText = Boolean(reasoningText?.trim());

  return (
    <output className="mx-auto mt-8 block max-w-3xl space-y-8" aria-live="polite">
      <div className="flex items-center gap-3 text-sm font-semibold text-gray-500 dark:text-zinc-400">
        <LoaderCircle className="h-4 w-4 animate-spin text-orange-600 dark:text-orange-300" />
        <span>{t('Generazione lezione...')}</span>
        {lessonTitle && !isMobileViewport ? (
          <span className="min-w-0 truncate text-gray-400 dark:text-zinc-500">{lessonTitle}</span>
        ) : null}
      </div>
      <ThinkingStream
        className="min-h-[14rem] h-[58dvh] max-h-[36rem] sm:h-[68vh] sm:max-h-[48rem]"
        isDarkMode={isDarkMode}
        text={reasoningText}
      />
      <div className={`${hasReasoningText ? 'opacity-25' : ''} animate-pulse space-y-8`}>
        <div className="mb-12 h-8 w-3/4 rounded bg-gray-200 dark:bg-zinc-800" />
        <div className="space-y-3">
          <div className="h-4 w-full rounded bg-gray-200 dark:bg-zinc-800" />
          <div className="h-4 w-full rounded bg-gray-200 dark:bg-zinc-800" />
          <div className="h-4 w-5/6 rounded bg-gray-200 dark:bg-zinc-800" />
        </div>
      </div>
    </output>
  );
}

const TOOLBAR_BUTTON_CLASS_NAME =
  'inline-flex h-9 w-9 items-center justify-center rounded-full border border-gray-200/80 bg-white text-gray-600 transition-colors hover:border-gray-300 hover:text-gray-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:border-zinc-500 dark:hover:text-white';

const EXERCISE_OBJECTIVE_HEADING_REGEX = /^(?:#{1,6}\s*)?obiettivo(?:\s+operativo)?\s*:?$/i;
const EXERCISE_BRIEF_SECTION_HEADING_REGEX =
  /^(?:#{1,6}\s*)?(?:scenario|traccia|consegna|attivit[aà]|cosa consegnare|output|vincoli|criteri(?:\s+di\s+verifica)?)\s*:?$/i;

const stripExerciseObjectiveSection = (brief: string): string => {
  const visibleLines: string[] = [];
  let isSkippingObjectiveSection = false;

  for (const line of brief.split(/\r?\n/)) {
    const trimmedLine = line.trim();

    if (EXERCISE_OBJECTIVE_HEADING_REGEX.test(trimmedLine)) {
      isSkippingObjectiveSection = true;
      continue;
    }

    if (isSkippingObjectiveSection) {
      if (!EXERCISE_BRIEF_SECTION_HEADING_REGEX.test(trimmedLine)) {
        continue;
      }
      isSkippingObjectiveSection = false;
    }

    visibleLines.push(line);
  }

  return visibleLines
    .join('\n')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trim();
};

const applySelectionTransform = (
  textarea: HTMLTextAreaElement,
  currentValue: string,
  transform: (
    selectedText: string,
    start: number,
    end: number
  ) => {
    nextSelectionEnd: number;
    nextSelectionStart: number;
    nextText: string;
  }
) => {
  const selectionStart = textarea.selectionStart;
  const selectionEnd = textarea.selectionEnd;
  const selectedText = currentValue.slice(selectionStart, selectionEnd);
  return transform(selectedText, selectionStart, selectionEnd);
};

function ExerciseInternalTextEditor({
  exercise,
  internalText,
  isDarkMode,
  onChange,
  onCommit,
}: {
  exercise: ApplicationExerciseNode;
  internalText: string;
  isDarkMode: boolean;
  onChange: (value: string) => void;
  onCommit: () => void;
}) {
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaId = `exercise-response-${exercise.id}`;

  useEffect(() => {
    if (internalText === (exercise.internalText || '')) {
      return;
    }

    const timeoutId = globalThis.window.setTimeout(onCommit, 300);
    return () => globalThis.window.clearTimeout(timeoutId);
  }, [exercise.internalText, internalText, onCommit]);

  const withTextareaTransform = (
    transform: (
      selectedText: string,
      start: number,
      end: number
    ) => {
      nextSelectionEnd: number;
      nextSelectionStart: number;
      nextText: string;
    }
  ) => {
    const textarea = textareaRef.current;
    if (!textarea) {
      return;
    }

    const result = applySelectionTransform(textarea, internalText, transform);
    onChange(result.nextText);
    requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(result.nextSelectionStart, result.nextSelectionEnd);
    });
  };

  return (
    <article className="overflow-hidden rounded-xl border border-gray-200/80 bg-white/90 shadow-sm dark:border-zinc-700/80 dark:bg-zinc-900/85">
      <header className="space-y-2 border-b border-gray-200/80 px-4 py-4 dark:border-zinc-700/80">
        <div className="flex items-center gap-3">
          <label
            htmlFor={textareaId}
            className="min-w-0 flex-1 rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-sm font-semibold text-gray-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
          >
            {t('Risposta per {exerciseTitle}', { exerciseTitle: exercise.title })}
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={TOOLBAR_BUTTON_CLASS_NAME}
            onClick={() =>
              withTextareaTransform((selectedText, start, end) => {
                const replacement = `## ${selectedText || t('Titolo sezione')}`;
                const nextSelectionStart = start + replacement.length;
                return {
                  nextText: `${internalText.slice(0, start)}${replacement}${internalText.slice(end)}`,
                  nextSelectionEnd: nextSelectionStart,
                  nextSelectionStart,
                };
              })
            }
            title={t('Inserisci heading')}
          >
            <Heading2 className="h-4 w-4" />
          </button>
          <button
            type="button"
            className={TOOLBAR_BUTTON_CLASS_NAME}
            onClick={() =>
              withTextareaTransform((selectedText, start, end) => {
                const replacement = `**${selectedText || t('testo')}**`;
                return {
                  nextText: `${internalText.slice(0, start)}${replacement}${internalText.slice(end)}`,
                  nextSelectionStart: start + 2,
                  nextSelectionEnd: start + replacement.length - 2,
                };
              })
            }
            title={t('Grassetto')}
          >
            <Bold className="h-4 w-4" />
          </button>
          <button
            type="button"
            className={TOOLBAR_BUTTON_CLASS_NAME}
            onClick={() =>
              withTextareaTransform((selectedText, start, end) => {
                const replacement = (selectedText || t('voce lista'))
                  .split(/\n/)
                  .map(line => `- ${line}`)
                  .join('\n');
                return {
                  nextText: `${internalText.slice(0, start)}${replacement}${internalText.slice(end)}`,
                  nextSelectionStart: start,
                  nextSelectionEnd: start + replacement.length,
                };
              })
            }
            title={t('Lista')}
          >
            <List className="h-4 w-4" />
          </button>
          <button
            type="button"
            className={TOOLBAR_BUTTON_CLASS_NAME}
            onClick={() =>
              withTextareaTransform((selectedText, start, end) => {
                const replacement = `\n\`\`\`\n${selectedText || t('codice')}\n\`\`\`\n`;
                return {
                  nextText: `${internalText.slice(0, start)}${replacement}${internalText.slice(end)}`,
                  nextSelectionStart: start + 5,
                  nextSelectionEnd: start + replacement.length - 5,
                };
              })
            }
            title={t('Blocco codice')}
          >
            <Code2 className="h-4 w-4" />
          </button>
          <button
            type="button"
            className={TOOLBAR_BUTTON_CLASS_NAME}
            onClick={() => setIsPreviewOpen(currentValue => !currentValue)}
            title={t(isPreviewOpen ? 'Chiudi anteprima' : 'Apri anteprima')}
          >
            {isPreviewOpen ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
          <span className="ml-auto text-xs font-medium text-gray-500 dark:text-zinc-400">
            {t('Salvataggio automatico')}
          </span>
        </div>
      </header>

      <div className="px-4 py-4">
        {isPreviewOpen ? (
          <div className="rounded-xl border border-gray-200/80 bg-gray-50/80 px-5 py-5 dark:border-zinc-700 dark:bg-zinc-950/70">
            <MarkdownRenderer
              content={internalText || `_${t('Anteprima vuota')}_`}
              isDarkMode={isDarkMode}
              className={
                isDarkMode ? 'prose-invert prose-sm sm:prose-base' : 'prose-sm sm:prose-base'
              }
            />
          </div>
        ) : (
          <textarea
            id={textareaId}
            ref={textareaRef}
            value={internalText}
            onChange={event => onChange(event.target.value)}
            onBlur={onCommit}
            spellCheck={false}
            className="min-h-[17rem] w-full rounded-xl border border-gray-200 bg-gray-50/80 px-4 py-4 font-mono text-sm leading-6 text-gray-900 outline-none transition-colors focus:border-gray-400 dark:border-zinc-700 dark:bg-zinc-950/80 dark:text-zinc-100 dark:focus:border-zinc-500"
            placeholder={t('Scrivi qui la tua consegna in Markdown o testo libero.')}
          />
        )}
      </div>
    </article>
  );
}

function ExerciseAttachmentCard({
  attachment,
  onRemove,
}: {
  attachment: ApplicationExerciseNode['attachments'][number];
  onRemove: (attachmentId: string) => void;
}) {
  const Icon = attachment.kind === 'archive' ? Archive : FileText;

  return (
    <article className="overflow-hidden rounded-xl border border-gray-200/80 bg-white/90 shadow-sm dark:border-zinc-700/80 dark:bg-zinc-900/85">
      <header className="flex items-start justify-between gap-3 border-b border-gray-200/80 px-4 py-4 dark:border-zinc-700/80">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div className="mt-1 rounded-full border border-gray-200/80 bg-gray-50 p-2 text-gray-600 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-300">
            <Icon className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1 space-y-2">
            <p className="truncate rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-sm font-semibold text-gray-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100">
              {attachment.name}
            </p>
            <p className="text-xs uppercase tracking-[0.14em] text-gray-500 dark:text-zinc-400">
              {attachment.mimeType || 'application/octet-stream'}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => onRemove(attachment.id)}
          title={t('Rimuovi allegato')}
          className="inline-flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full text-red-500 transition-colors hover:bg-red-50 hover:text-red-700 dark:text-red-400 dark:hover:bg-red-950/40 dark:hover:text-red-300"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      </header>

      <div className="space-y-3 px-4 py-4">
        <div className="rounded-xl border border-dashed border-gray-200/80 bg-gray-50/60 px-4 py-4 text-sm text-gray-600 dark:border-zinc-700 dark:bg-zinc-950/60 dark:text-zinc-300">
          {attachment.kind === 'archive'
            ? attachment.description ||
              t(
                'Archivio pronto per la valutazione. Il sistema leggerà solo file testuali supportati.'
              )
            : t('File testuale pronto per la valutazione.')}
        </div>
        {attachment.truncatedReason ? (
          <p className="text-xs leading-5 text-amber-700 dark:text-amber-300">
            {attachment.truncatedReason}
          </p>
        ) : null}
      </div>
    </article>
  );
}

function ApplicationExerciseViewer({
  exerciseFeedbackError,
  exerciseFeedbackStatus,
  exercisePrerequisiteGaps,
  exercise,
  isDarkMode,
  isEvaluating,
  isLoading,
  onAttachFiles,
  onRemoveAttachment,
  onRequestFeedback,
  onUpdateInternalText,
}: {
  exerciseFeedbackError?: string;
  exerciseFeedbackStatus?: string;
  exercisePrerequisiteGaps: Array<{ id: string; title: string }>;
  exercise: ApplicationExerciseNode;
  isDarkMode: boolean;
  isEvaluating: boolean;
  isLoading: boolean;
  onAttachFiles: (exerciseId: string, files: FileList | null) => void;
  onRemoveAttachment: (exerciseId: string, attachmentId: string) => void;
  onRequestFeedback: (exerciseId: string, internalText: string) => void;
  onUpdateInternalText: (exerciseId: string, text: string) => void;
}) {
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const [internalText, setInternalText] = useState(exercise.internalText || '');
  const brief = exercise.brief?.trim();
  const visibleBrief = brief ? stripExerciseObjectiveSection(brief) : '';
  const hasDeliverable = internalText.trim().length > 0 || exercise.attachments.length > 0;

  return (
    <div className="mx-auto max-w-[90rem] px-0 pb-20 pt-0">
      <article className="mx-auto max-w-[82ch] space-y-8">
        <header>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.18em] text-gray-500 dark:text-zinc-400">
                <ClipboardCheck className="h-4 w-4" />
                {t('Esercizio applicativo')}
              </div>
              <h2 className="font-serif text-3xl leading-tight text-gray-900 dark:text-gray-100">
                {exercise.title}
              </h2>
            </div>
          </div>
          <p className="mt-3 text-base leading-7 text-gray-600 dark:text-zinc-300">
            {exercise.description}
          </p>
        </header>

        {!brief && exercisePrerequisiteGaps.length > 0 ? (
          <section className="rounded-xl border border-amber-200/80 bg-amber-50/85 px-5 py-5 text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-100">
            <h2 className="font-serif text-xl font-normal">
              {t('Prima genera le lezioni precedenti')}
            </h2>
            <p className="mt-2 text-sm leading-6">
              {t('La consegna del laboratorio usa le lezioni gia scritte. Mancano ancora:')}
            </p>
            <ul className="mt-3 list-disc space-y-1 pl-5 text-sm">
              {exercisePrerequisiteGaps.map(gap => (
                <li key={gap.id}>{gap.title}</li>
              ))}
            </ul>
          </section>
        ) : null}

        {!brief && exercisePrerequisiteGaps.length === 0 ? (
          <section className="rounded-xl border border-gray-200/80 bg-white/90 px-5 py-8 text-center shadow-sm dark:border-zinc-700/80 dark:bg-zinc-900/85">
            {isLoading ? (
              <div className="flex items-center justify-center gap-3 text-sm font-semibold text-gray-600 dark:text-zinc-300">
                <LoaderCircle className="h-4 w-4 animate-spin text-orange-600 dark:text-orange-300" />
                {t('Generazione consegna...')}
              </div>
            ) : (
              <div className="text-sm leading-6 text-gray-600 dark:text-zinc-300">
                {t('Questo laboratorio è pianificato. Aprilo di nuovo per generare la consegna.')}
              </div>
            )}
          </section>
        ) : null}

        {brief ? (
          <>
            <section className="border-t border-gray-300 pt-6 dark:border-zinc-600">
              <p className="mb-4 text-xs font-semibold uppercase tracking-[0.18em] text-gray-500 dark:text-zinc-400">
                {t('Traccia')}
              </p>
              <MarkdownRenderer
                content={visibleBrief}
                isDarkMode={isDarkMode}
                className={
                  isDarkMode ? 'prose-invert prose-base sm:prose-lg' : 'prose-base sm:prose-lg'
                }
              />
            </section>

            <section className="space-y-4 border-t border-gray-300 pt-6 dark:border-zinc-600">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs font-semibold uppercase tracking-[0.18em] text-gray-500 dark:text-zinc-400">
                  {t('Consegna')}
                </p>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => uploadInputRef.current?.click()}
                    className="inline-flex items-center gap-2 rounded-full border border-gray-200/80 bg-white px-4 py-2 text-xs font-semibold uppercase tracking-[0.12em] text-gray-700 transition-colors hover:border-gray-300 hover:text-gray-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:border-zinc-500 dark:hover:text-white"
                  >
                    <Upload className="h-4 w-4" />
                    {t('Carica file')}
                  </button>
                  <button
                    type="button"
                    disabled={!hasDeliverable || isEvaluating}
                    aria-busy={isEvaluating}
                    onClick={() => onRequestFeedback(exercise.id, internalText)}
                    className="inline-flex items-center gap-2 rounded-full bg-gray-900 px-4 py-2 text-xs font-semibold uppercase tracking-[0.12em] text-gray-50 transition-colors hover:bg-gray-700 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
                  >
                    {isEvaluating ? <LoaderCircle className="h-4 w-4 animate-spin" /> : null}
                    {t(
                      isEvaluating
                        ? 'Valutazione in corso...'
                        : exercise.feedbackStale
                          ? 'Aggiorna riscontro'
                          : 'Richiedi riscontro'
                    )}
                  </button>
                </div>
              </div>

              {isEvaluating && exerciseFeedbackStatus ? (
                <output className="block text-sm text-gray-600 dark:text-zinc-300">
                  {exerciseFeedbackStatus}
                </output>
              ) : null}
              {!isEvaluating && exerciseFeedbackError ? (
                <p role="alert" className="text-sm text-red-600 dark:text-red-300">
                  {exerciseFeedbackError}
                </p>
              ) : null}

              <input
                ref={uploadInputRef}
                type="file"
                multiple
                accept=".md,.txt,.json,.yaml,.yml,.toml,.csv,.tsv,.ts,.tsx,.js,.jsx,.py,.rs,.go,.java,.c,.cpp,.h,.css,.scss,.html,.zip"
                className="hidden"
                onChange={event => {
                  onAttachFiles(exercise.id, event.target.files);
                  event.target.value = '';
                }}
              />

              <ExerciseInternalTextEditor
                exercise={exercise}
                internalText={internalText}
                isDarkMode={isDarkMode}
                onChange={setInternalText}
                onCommit={() => {
                  if (internalText !== (exercise.internalText || '')) {
                    onUpdateInternalText(exercise.id, internalText);
                  }
                }}
              />

              {exercise.attachments.length === 0 && internalText.trim().length === 0 ? (
                <div className="rounded-xl border border-dashed border-gray-200/80 bg-gray-50/80 px-5 py-8 text-center text-sm leading-7 text-gray-500 dark:border-zinc-700 dark:bg-zinc-950/60 dark:text-zinc-400">
                  {t(
                    'Scrivi una nota Markdown oppure carica file testuali o archivi ZIP. Tutto cio che produci qui resta una consegna persistente e verra usato nella valutazione.'
                  )}
                </div>
              ) : (
                <div className="space-y-4">
                  {exercise.attachments.map(attachment => (
                    <ExerciseAttachmentCard
                      key={attachment.id}
                      attachment={attachment}
                      onRemove={attachmentId => onRemoveAttachment(exercise.id, attachmentId)}
                    />
                  ))}
                </div>
              )}
            </section>

            <section
              aria-label={t('Correzione AI')}
              className="border-t border-gray-300 pt-6 dark:border-zinc-600"
            >
              <div className="mb-4 flex items-center justify-between gap-3">
                <p className="text-xs font-semibold uppercase tracking-[0.18em] text-gray-500 dark:text-zinc-400">
                  {t('Correzione AI')}
                </p>
                {exercise.currentFeedback ? (
                  <span className="inline-flex items-center gap-2 rounded-full border border-emerald-200/80 bg-emerald-50 px-3 py-2 text-xs font-semibold uppercase tracking-[0.14em] text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300">
                    Score {exercise.currentFeedback.score}/100
                  </span>
                ) : null}
              </div>
              {exercise.currentFeedback ? (
                <div className="space-y-4 text-sm leading-6 text-gray-700 dark:text-zinc-300">
                  <div className="rounded-xl border border-emerald-200/70 bg-emerald-50/70 px-4 py-4 dark:border-emerald-900/50 dark:bg-emerald-950/30">
                    <p className="font-semibold text-emerald-900 dark:text-emerald-200">
                      {exercise.currentFeedback.qualitativeLabel}
                    </p>
                    <p className="mt-2 text-emerald-800 dark:text-emerald-300">
                      {exercise.currentFeedback.summary}
                    </p>
                  </div>
                  {exercise.currentFeedback.strengths.length > 0 ? (
                    <FeedbackList
                      title={t('Punti di forza')}
                      items={exercise.currentFeedback.strengths}
                    />
                  ) : null}
                  {exercise.currentFeedback.improvements.length > 0 ? (
                    <FeedbackList
                      title={t('Da migliorare')}
                      items={exercise.currentFeedback.improvements}
                    />
                  ) : null}
                  {exercise.currentFeedback.caveats.length > 0 ? (
                    <FeedbackList
                      title={t('Limiti della valutazione')}
                      items={exercise.currentFeedback.caveats}
                    />
                  ) : null}
                  {exercise.feedbackStale ? (
                    <p className="text-sm text-amber-600 dark:text-amber-300">
                      {t('Riscontro datato.')}
                    </p>
                  ) : null}
                </div>
              ) : (
                <p className="text-sm text-gray-400 dark:text-zinc-500">
                  {t('Nessuna valutazione disponibile.')}{' '}
                  {t('Aggiungi una consegna e richiedi un riscontro.')}
                </p>
              )}
            </section>
          </>
        ) : null}
      </article>
    </div>
  );
}

function FeedbackList({ items, title }: { items: string[]; title: string }) {
  return (
    <div>
      <p className="font-semibold text-gray-900 dark:text-zinc-100">{title}</p>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        {items.map(item => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

const getSafeSourceUrl = (url: string | undefined): string | null => {
  if (!url) {
    return null;
  }
  try {
    const parsedUrl = new URL(url);
    return parsedUrl.protocol === 'https:' || parsedUrl.protocol === 'http:'
      ? parsedUrl.href
      : null;
  } catch {
    return null;
  }
};

const ORIGINAL_COURSE_SOURCE_NOTES = new Set([
  ORIGINAL_COURSE_SOURCE_NOTE,
  ORIGINAL_COURSE_ARCHIVE_SOURCE_NOTE,
]);

function LessonSourceAttribution({
  documentSources,
  loadDocumentSourceFile,
  sources,
}: {
  documentSources: WorkspaceReaderContentModel['documentSourceReferences'];
  loadDocumentSourceFile: WorkspaceReaderContentModel['loadDocumentSourceFile'];
  sources: ResearchSourceReference[];
}) {
  const documentSourceNames = new Set(
    (documentSources || []).map(source => source.name.trim()).filter(Boolean)
  );
  const documentSourceIds = new Set((documentSources || []).map(source => source.sourceId));
  const externalSources = sources.filter(
    source =>
      (!source.sourceId || !documentSourceIds.has(source.sourceId)) &&
      !ORIGINAL_COURSE_SOURCE_NOTES.has(source.note || '') &&
      !documentSourceNames.has(source.title.trim())
  );
  if (externalSources.length === 0 && !documentSources?.length) {
    return null;
  }

  return (
    <aside
      aria-label={t('Fonti della sezione')}
      className="mt-10 border-t border-stone-200/80 pt-6 dark:border-stone-700"
    >
      <h2 className="font-serif text-2xl font-normal text-gray-900 dark:text-white">
        {t('Fonti della sezione')}
      </h2>
      <LessonDocumentSources
        loadSourceFile={loadDocumentSourceFile}
        sources={documentSources || []}
      />
      {externalSources.length > 0 ? (
        <ul className="mt-4 space-y-3 text-sm leading-6 text-stone-700 dark:text-stone-300">
          {externalSources.map((source, index) => {
            const safeUrl = getSafeSourceUrl(source.url);
            return (
              <li key={`${source.title}:${source.url || index}`}>
                {safeUrl ? (
                  <a
                    href={safeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="block max-w-full truncate font-semibold text-orange-700 underline decoration-orange-300 underline-offset-4 hover:text-orange-900 dark:text-orange-300 dark:hover:text-orange-100"
                    title={source.title}
                  >
                    {source.title}
                  </a>
                ) : (
                  <span
                    className="block max-w-full truncate font-semibold text-stone-900 dark:text-stone-100"
                    title={source.title}
                  >
                    {source.title}
                  </span>
                )}
                {source.note ? (
                  <p className="mt-1 text-stone-600 dark:text-stone-400">{source.note}</p>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </aside>
  );
}

const WorkspaceReaderContent = memo(function WorkspaceReaderContent({
  hasFloatingHeader = true,
  activeExercise,
  exercisePrerequisiteGaps = [],
  activeSectionTitle,
  activeSectionId,
  activeSectionGenerationRunId,
  activeSectionAssetsById,
  activeSectionGeneratedVisualsById = {},
  activeSectionImageRefsById,
  documentSourceReferences = [],
  loadDocumentSourceFile,
  hasNextSection,
  contentRef,
  currentLessonArtifactPayloads = [],
  isDarkMode,
  isEvaluatingExercise = false,
  isFocusMode,
  isLoading,
  isMobileViewport,
  lessonSources = [],
  onAdvanceSection,
  onAttachExerciseFiles,
  onCompleteSection,
  onContentClick,
  onContentContextMenu,
  onContentPointerDownCapture,
  onRequestExerciseFeedback,
  onRetryGeneratedVisual,
  onSelectQuizAnswer,
  onRemoveExerciseAttachment,
  quiz,
  quizAnswers,
  scrollContainerRef,
  scrollMode = 'contained',
  sectionAnnotations,
  sectionContent,
  sectionContentBlocks,
  exerciseFeedbackError,
  exerciseFeedbackStatus,
  sectionReasoningText,
  sectionProgress,
  onUpdateExerciseInternalText,
  projectId,
  sourcePageRangeLabel,
  ttsTextPicker,
}: WorkspaceReaderContentModel & { hasFloatingHeader?: boolean }) {
  useAppLocale();
  const [hasDismissedContextHint, setHasDismissedContextHint] = useState(() => {
    if (typeof globalThis.window === 'undefined') {
      return false;
    }
    return globalThis.window.localStorage.getItem(CONTEXT_MENU_HINT_STORAGE_KEY) === 'true';
  });
  const hasVideoClips = lessonSources.some(source => source.videoClip || source.youtubeTranscript);
  const [videoClipsEnabled, setVideoClipsEnabled] = useState(false);
  useEffect(() => {
    if (!hasVideoClips) {
      return;
    }
    let active = true;
    void getYouTubeVideoClipsEnabled().then(enabled => {
      if (active) setVideoClipsEnabled(enabled);
    });
    return () => {
      active = false;
    };
  }, [hasVideoClips]);
  const mobileTopPaddingClassName = hasFloatingHeader ? 'pt-0' : 'pt-4';
  const readingShellClassName = isFocusMode
    ? `max-w-[72rem] px-4 pb-36 ${mobileTopPaddingClassName} sm:px-8 sm:pt-8 lg:px-12 xl:px-16`
    : `max-w-[90rem] px-4 pb-36 ${mobileTopPaddingClassName} sm:px-8 sm:pt-8 lg:px-14 xl:px-20 2xl:px-24`;
  const readingColumnClassName = isFocusMode ? 'mx-auto max-w-[76ch]' : 'mx-auto max-w-[82ch]';
  const lessonLayoutClassName = readingColumnClassName;
  const hasStructuredSourceAttribution =
    documentSourceReferences.length > 0 || lessonSources.length > 0;
  const renderedSectionContent = useMemo(() => {
    const contentWithoutDuplicateSources =
      sectionContent && lessonSources.length > 0
        ? stripTerminalLessonSourcesSection(sectionContent)
        : sectionContent;
    return contentWithoutDuplicateSources && sourcePageRangeLabel && !hasStructuredSourceAttribution
      ? `${contentWithoutDuplicateSources.trim()}\n\n&nbsp;\n\n*${t(
          'Fonte originale: {sourcePageRangeLabel}',
          {
            sourcePageRangeLabel,
          }
        )}*`
      : contentWithoutDuplicateSources;
  }, [hasStructuredSourceAttribution, lessonSources.length, sectionContent, sourcePageRangeLabel]);
  const typedContentBlocks = useMemo(() => {
    const blocks = normalizeLessonContentBlocks(sectionContentBlocks);
    if (blocks.length === 0 || !sourcePageRangeLabel || hasStructuredSourceAttribution) {
      return blocks;
    }
    let lastMarkdownIndex = -1;
    blocks.forEach((block, index) => {
      if (block.type === 'markdown') lastMarkdownIndex = index;
    });
    return blocks.map(
      (block, index): LessonContentBlock =>
        index === lastMarkdownIndex && block.type === 'markdown'
          ? {
              ...block,
              markdown: `${block.markdown.trim()}\n\n&nbsp;\n\n*${t(
                'Fonte originale: {sourcePageRangeLabel}',
                { sourcePageRangeLabel }
              )}*`,
            }
          : block
    );
  }, [hasStructuredSourceAttribution, sectionContentBlocks, sourcePageRangeLabel]);
  const hasTypedContent = typedContentBlocks.length > 0;
  const typedContentAnnotationBoundaryContexts = useMemo(
    () => buildMarkdownAnnotationBoundaryContexts(typedContentBlocks),
    [typedContentBlocks]
  );
  const hasLessonContent = hasTypedContent || Boolean(sectionContent);
  const effectiveQuiz = useMemo(
    () => (hasTypedContent ? deriveQuizFromLessonContentBlocks(typedContentBlocks) : quiz),
    [hasTypedContent, quiz, typedContentBlocks]
  );
  const usesNativeAnnotationHighlights = supportsSectionAnnotationHighlights();
  const { clips: lessonVideoClips, inlineQuizLayout } = useMemo(() => {
    if (hasTypedContent) {
      return { clips: [], inlineQuizLayout: [] };
    }

    const content = renderedSectionContent || '';
    const annotatedContent = usesNativeAnnotationHighlights
      ? content
      : materializeSectionAnnotationMarks(content, sectionAnnotations);
    const videoProjection = projectYouTubeClipCarousel(annotatedContent, lessonSources);
    return {
      clips: videoProjection.clips,
      inlineQuizLayout: buildInlineQuizLayout(videoProjection.content, quiz),
    };
  }, [
    hasTypedContent,
    lessonSources,
    quiz,
    renderedSectionContent,
    sectionAnnotations,
    usesNativeAnnotationHighlights,
  ]);
  const lessonAnnotations = useMemo(
    () => (sectionAnnotations || []).filter(annotation => annotation.anchor?.kind === 'lesson'),
    [sectionAnnotations]
  );
  const artifactPayloadById = useMemo(
    () => new Map(currentLessonArtifactPayloads.map(payload => [payload.summary.id, payload])),
    [currentLessonArtifactPayloads]
  );
  const visibleArtifactPayloads = useMemo(
    () =>
      dedupeArtifactPayloads([
        ...currentLessonArtifactPayloads.filter(isSavedGeneratedVisualPayload),
        ...(sectionAnnotations || []).flatMap(annotation =>
          resolveAnnotationArtifactPayloads({
            activeSectionGeneratedVisualsById,
            activeSectionTitle,
            annotation,
            artifactPayloadById,
            projectId,
          })
        ),
      ]),
    [
      activeSectionGeneratedVisualsById,
      activeSectionTitle,
      artifactPayloadById,
      currentLessonArtifactPayloads,
      projectId,
      sectionAnnotations,
    ]
  );
  const lessonNotes = useMemo(
    () => lessonAnnotations.filter(annotation => annotation.note.trim().length > 0),
    [lessonAnnotations]
  );
  const sourceAnnotationByArtifactId = useMemo(
    () =>
      new Map(
        resolveSectionAnnotationSegmentEntries(
          renderedSectionContent || '',
          sectionAnnotations || []
        )
          .filter(entry => entry.segments.length > 0)
          .flatMap(({ annotation }) =>
            (annotation.artifactRefs || []).map(ref => [ref.artifactId, annotation.id] as const)
          )
      ),
    [renderedSectionContent, sectionAnnotations]
  );
  const artifactSourceIds = useMemo(
    () => new Set(sourceAnnotationByArtifactId.keys()),
    [sourceAnnotationByArtifactId]
  );
  const unansweredQuestionCount = useMemo(
    () => effectiveQuiz.filter((_, index) => (quizAnswers[index] ?? -1) < 0).length,
    [effectiveQuiz, quizAnswers]
  );
  const canCompleteSection = effectiveQuiz.length === 0 || unansweredQuestionCount === 0;
  const shouldShowLessonSkeleton =
    !activeExercise && (isLoading || Boolean(activeSectionTitle && !hasLessonContent));
  const shouldShowLessonContent = !activeExercise && !shouldShowLessonSkeleton && hasLessonContent;
  const shouldShowEmptyReader = !activeExercise && !shouldShowLessonSkeleton && !hasLessonContent;
  const isContextHintVisible = hasLessonContent && !hasDismissedContextHint;

  const dismissContextHint = () => {
    setHasDismissedContextHint(true);
    if (typeof globalThis.window !== 'undefined') {
      globalThis.window.localStorage.setItem(CONTEXT_MENU_HINT_STORAGE_KEY, 'true');
    }
  };

  // Reset scroll when entering skeleton mode so generation always starts at
  // the heading while keeping the container available for short viewports.
  useEffect(() => {
    if (shouldShowLessonSkeleton && scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [shouldShowLessonSkeleton, scrollContainerRef]);

  const scrollContainerClassName =
    scrollMode === 'document'
      ? 'relative min-w-0 flex-1 overflow-visible'
      : shouldShowLessonSkeleton
        ? 'relative min-w-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-y-contain'
        : 'relative flex-1 min-w-0 overflow-y-auto overflow-x-hidden overscroll-y-contain scroll-smooth';

  return (
    <section
      ref={scrollContainerRef}
      data-nous-lesson-context-surface
      aria-label={t('Area di lettura')}
      className={scrollContainerClassName}
      onContextMenu={onContentContextMenu}
      onPointerDownCapture={onContentPointerDownCapture}
      style={{
        maskImage:
          isMobileViewport && scrollMode !== 'document' ? MOBILE_READER_EDGE_FADE_MASK : undefined,
        maskMode: isMobileViewport && scrollMode !== 'document' ? 'alpha' : undefined,
        maskRepeat: isMobileViewport && scrollMode !== 'document' ? 'no-repeat' : undefined,
        maskSize: isMobileViewport && scrollMode !== 'document' ? '100% 100%' : undefined,
        touchAction: scrollMode === 'document' ? 'auto' : 'pan-y',
        WebkitMaskImage:
          isMobileViewport && scrollMode !== 'document' ? MOBILE_READER_EDGE_FADE_MASK : undefined,
        WebkitMaskRepeat: isMobileViewport && scrollMode !== 'document' ? 'no-repeat' : undefined,
        WebkitMaskSize: isMobileViewport && scrollMode !== 'document' ? '100% 100%' : undefined,
      }}
    >
      {ttsTextPicker.isActive ? (
        <p className="sr-only" aria-live="polite">
          {ttsTextPicker.hoveredChunkIndex === null
            ? t('Selezione dal testo attiva. Passa su una parte e fai clic per sceglierla.')
            : t('Parte {partNumber} evidenziata. Fai clic per sceglierla.', {
                partNumber: ttsTextPicker.hoveredChunkIndex + 1,
              })}
        </p>
      ) : null}
      {ttsTextPicker.overlayRects.map((rect, index) => (
        <div
          key={`${rect.top}:${rect.left}:${rect.width}:${rect.height}`}
          data-testid="tts-text-picker-overlay"
          className="pointer-events-none fixed z-40 rounded-md border border-orange-500/80 bg-orange-300/20 shadow-[0_0_0_2px_rgba(249,115,22,0.12)] transition-[top,height] duration-75 dark:border-orange-400/90 dark:bg-orange-400/15"
          style={rect}
        >
          {index === 0 && ttsTextPicker.hoveredChunkIndex !== null ? (
            <span className="absolute -top-7 left-0 rounded-full bg-orange-600 px-2 py-1 text-[10px] font-semibold text-white shadow-sm dark:bg-orange-500 dark:text-stone-950">
              {t('Parte {partNumber}', { partNumber: ttsTextPicker.hoveredChunkIndex + 1 })}
            </span>
          ) : null}
        </div>
      ))}
      {(ttsTextPicker.confirmationRects || []).map(rect => (
        <motion.div
          key={`confirmation:${rect.top}:${rect.left}:${rect.width}:${rect.height}`}
          aria-hidden="true"
          className="pointer-events-none fixed z-40 rounded-md border-2 border-orange-500 bg-orange-300/20 shadow-[0_0_0_3px_rgba(249,115,22,0.16)] dark:border-orange-400 dark:bg-orange-400/15"
          initial={{ opacity: 0, scale: 0.92 }}
          animate={{ opacity: [0, 1, 1, 0], scale: [0.92, 1.03, 1, 1] }}
          transition={{ duration: 0.9, times: [0, 0.35, 0.55, 1], ease: 'easeOut' }}
          style={rect}
        />
      ))}
      <div
        className={`mx-auto w-full min-w-0 transition-all duration-500 ${readingShellClassName}`}
        style={{
          paddingTop:
            isMobileViewport && hasFloatingHeader ? READER_MOBILE_INITIAL_TOP_OFFSET_PX : undefined,
        }}
      >
        <section
          ref={contentRef}
          aria-label={t('Area di lettura')}
          className="mb-8 min-h-[50vh] min-w-0"
        >
          {activeExercise ? (
            <ApplicationExerciseViewer
              key={`${activeExercise.id}:${activeExercise.updatedAt}`}
              exercise={activeExercise}
              exerciseFeedbackError={exerciseFeedbackError}
              exerciseFeedbackStatus={exerciseFeedbackStatus}
              exercisePrerequisiteGaps={exercisePrerequisiteGaps}
              isDarkMode={isDarkMode}
              isEvaluating={isEvaluatingExercise}
              isLoading={isLoading}
              onAttachFiles={onAttachExerciseFiles}
              onRemoveAttachment={onRemoveExerciseAttachment}
              onRequestFeedback={onRequestExerciseFeedback}
              onUpdateInternalText={onUpdateExerciseInternalText}
            />
          ) : null}
          {shouldShowLessonSkeleton ? (
            <LessonGenerationSkeleton
              isDarkMode={isDarkMode}
              isMobileViewport={isMobileViewport}
              lessonTitle={activeSectionTitle}
              progress={sectionProgress}
              reasoningText={sectionReasoningText}
            />
          ) : null}
          {shouldShowLessonContent ? (
            <div className={lessonLayoutClassName}>
              <div className="min-w-0 space-y-2">
                {/* The mobile bottom-sheet slot is reserved for the autogenerated lesson summary. */}
                {isContextHintVisible ? (
                  <div className="mb-6 flex items-start gap-3 rounded-2xl border border-orange-200/80 bg-orange-50/80 px-4 py-3 text-sm leading-6 text-orange-900 dark:border-orange-900/50 dark:bg-orange-950/25 dark:text-orange-100">
                    <MousePointerClick className="mt-0.5 h-4 w-4 shrink-0 text-orange-600 dark:text-orange-300" />
                    <p className="min-w-0 flex-1">
                      {t(
                        'Seleziona un passaggio e fai click destro per chiedere spiegazioni, aggiungere una nota o creare una lezione di approfondimento.'
                      )}
                    </p>
                    <button
                      type="button"
                      onClick={dismissContextHint}
                      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-orange-600 transition-colors hover:bg-orange-100 hover:text-orange-800 dark:text-orange-200 dark:hover:bg-orange-900/40"
                      aria-label={t('Nascondi suggerimento selezione testo')}
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                ) : null}
                <div
                  className="space-y-2"
                  data-nous-lesson-content-root="true"
                  data-nous-project-id={projectId}
                  data-nous-section-id={activeSectionId}
                  data-nous-generation-run-id={activeSectionGenerationRunId}
                >
                  {hasTypedContent
                    ? typedContentBlocks.map((block, blockIndex) => {
                        if (block.type === 'markdown') {
                          const annotationBoundaryContext =
                            typedContentAnnotationBoundaryContexts[blockIndex];
                          const content = usesNativeAnnotationHighlights
                            ? block.markdown
                            : materializeSectionAnnotationMarks(
                                block.markdown,
                                sectionAnnotations,
                                annotationBoundaryContext
                              );
                          return (
                            <MarkdownRenderer
                              key={`markdown:${block.markdown}`}
                              content={content}
                              generatedVisualsById={activeSectionGeneratedVisualsById}
                              isDarkMode={isDarkMode}
                              lessonAssetsById={activeSectionAssetsById}
                              lessonImageRefsById={activeSectionImageRefsById}
                              onClick={onContentClick}
                              projectId={projectId}
                              sectionAnnotationBoundaryContext={annotationBoundaryContext}
                              sectionAnnotations={sectionAnnotations}
                              className={`reader-lesson-markdown prose-lg leading-7 sm:prose-xl sm:leading-loose prose-p:text-gray-800 dark:prose-p:text-gray-200 prose-headings:font-serif prose-headings:font-normal prose-headings:text-gray-900 dark:prose-headings:text-white prose-strong:font-semibold prose-strong:text-orange-800 dark:prose-strong:text-orange-400 ${isDarkMode ? 'prose-invert' : ''}`}
                            />
                          );
                        }
                        if (block.type === 'inline-quiz') {
                          const questionIndex = typedContentBlocks
                            .slice(0, blockIndex)
                            .filter(candidate => candidate.type === 'inline-quiz').length;
                          return (
                            <WorkspaceReaderInlineQuestion
                              key={`quiz:${questionIndex}:${block.quiz.question}`}
                              isDarkMode={isDarkMode}
                              onSelectQuizAnswer={onSelectQuizAnswer}
                              question={block.quiz}
                              questionIndex={questionIndex}
                              selectedIndex={quizAnswers[questionIndex] ?? -1}
                            />
                          );
                        }
                        if (block.type === 'youtube-clips') {
                          const clips = resolveTypedYouTubeClips(block, lessonSources);
                          return videoClipsEnabled && clips.length > 0 ? (
                            <div
                              key={`youtube:${JSON.stringify(block.clips)}`}
                              className="my-8"
                              data-nous-speech="ignore"
                            >
                              <YouTubeClipCarousel clips={clips} />
                            </div>
                          ) : null;
                        }
                        const visual = block.visualId
                          ? activeSectionGeneratedVisualsById[block.visualId]
                          : undefined;
                        return visual ? (
                          <SurfaceErrorBoundary
                            key={`visual:${block.slotId}`}
                            resetKey={visual.id}
                            surface="visual"
                          >
                            <GeneratedVisualFrame
                              isDarkMode={isDarkMode}
                              projectId={projectId}
                              title={visual.title || activeSectionTitle || 'Esempio visuale'}
                              visual={visual}
                            />
                          </SurfaceErrorBoundary>
                        ) : block.retryPlan ? (
                          <FailedVisualSlot
                            key={`visual:${block.slotId}`}
                            block={block}
                            onRetry={onRetryGeneratedVisual}
                          />
                        ) : null;
                      })
                    : inlineQuizLayout.map(chunk => (
                        <div
                          key={`${chunk.questionIndexes.join('-')}::${chunk.markdown.slice(0, 64)}`}
                        >
                          {splitYouTubeClipCarouselContent(chunk.markdown).map(part => {
                            if (part.type === 'youtube-carousel') {
                              return videoClipsEnabled && lessonVideoClips.length > 0 ? (
                                <div key={part.key} className="my-8" data-nous-speech="ignore">
                                  <YouTubeClipCarousel
                                    key={lessonVideoClips.map(clip => clip.id).join('|')}
                                    clips={lessonVideoClips}
                                  />
                                </div>
                              ) : null;
                            }
                            return (
                              <MarkdownRenderer
                                key={part.key}
                                content={part.content}
                                generatedVisualsById={activeSectionGeneratedVisualsById}
                                isDarkMode={isDarkMode}
                                lessonAssetsById={activeSectionAssetsById}
                                lessonImageRefsById={activeSectionImageRefsById}
                                onClick={onContentClick}
                                projectId={projectId}
                                sectionAnnotations={sectionAnnotations}
                                className={`reader-lesson-markdown prose-lg leading-7 sm:prose-xl sm:leading-loose
                          prose-p:text-gray-800 dark:prose-p:text-gray-200
                          prose-headings:font-serif prose-headings:font-normal
                          prose-headings:text-gray-900 dark:prose-headings:text-white
                          prose-strong:font-semibold
                          prose-strong:text-orange-800 dark:prose-strong:text-orange-400
                          ${isDarkMode ? 'prose-invert' : ''}
                        `}
                              />
                            );
                          })}

                          {chunk.questionIndexes.map(questionIndex => {
                            const question = quiz[questionIndex];
                            if (!question) {
                              return null;
                            }

                            return (
                              <WorkspaceReaderInlineQuestion
                                key={`${question.question}-${questionIndex}`}
                                isDarkMode={isDarkMode}
                                onSelectQuizAnswer={onSelectQuizAnswer}
                                question={question}
                                questionIndex={questionIndex}
                                selectedIndex={quizAnswers[questionIndex] ?? -1}
                              />
                            );
                          })}
                        </div>
                      ))}
                  <SectionAnnotationProjectionFeedback
                    annotations={sectionAnnotations}
                    content={hasTypedContent ? typedContentBlocks : renderedSectionContent || ''}
                  />
                </div>

                {visibleArtifactPayloads.length > 0 || lessonNotes.length > 0 ? (
                  <section className="mt-10 space-y-3 border-t border-stone-200/80 pt-6 dark:border-stone-700">
                    <h2 className="font-serif text-2xl font-normal text-gray-900 dark:text-white">
                      {t('Artefatti')}
                    </h2>
                    {visibleArtifactPayloads.length > 0 ? (
                      <ChatArtifactRenderer
                        artifacts={visibleArtifactPayloads}
                        artifactSourceIds={artifactSourceIds}
                        onOpenArtifactSource={artifactId => {
                          const sourceId = sourceAnnotationByArtifactId.get(artifactId);
                          const passage = sourceId
                            ? resolveActiveSectionAnnotationHighlightTarget(sourceId)?.element ||
                              contentRef.current?.querySelector(
                                `mark[data-nous-annotation-id="${CSS.escape(sourceId)}"]`
                              )
                            : undefined;
                          passage?.scrollIntoView({ block: 'center' });
                        }}
                        className="grid gap-2 sm:grid-cols-2"
                        isDarkMode={isDarkMode}
                      />
                    ) : null}
                    {lessonNotes.map(annotation => (
                      <article
                        className="rounded-[1.2rem] border border-stone-200/80 bg-white/80 px-4 py-4 shadow-[0_12px_34px_-30px_rgba(46,34,16,0.45)] dark:border-stone-700 dark:bg-stone-900/35"
                        key={annotation.id}
                      >
                        <MarkdownRenderer
                          content={annotation.note}
                          isDarkMode={isDarkMode}
                          className={`prose-sm max-w-none leading-6 text-stone-800 dark:text-stone-100 ${
                            isDarkMode ? 'prose-invert' : ''
                          }`}
                        />
                      </article>
                    ))}
                  </section>
                ) : null}

                <LessonSourceAttribution
                  documentSources={documentSourceReferences}
                  loadDocumentSourceFile={loadDocumentSourceFile}
                  sources={lessonSources}
                />

                <WorkspaceReaderQuizFooter
                  canComplete={canCompleteSection}
                  hasNextSection={hasNextSection}
                  onAdvanceSection={onAdvanceSection}
                  onCompleteSection={onCompleteSection}
                  remainingQuestionCount={unansweredQuestionCount}
                />
              </div>
            </div>
          ) : null}
          {shouldShowEmptyReader ? (
            <div className="mt-16 flex flex-col items-center text-center text-gray-400 sm:mt-20">
              <BookOpen className="mb-4 h-16 w-16 opacity-20" />
              <p>
                {isMobileViewport
                  ? t('Apri il menu lezioni per scegliere cosa leggere.')
                  : t('Seleziona una sezione dal piano di studi per iniziare.')}
              </p>
            </div>
          ) : null}
        </section>
      </div>
    </section>
  );
});

export default WorkspaceReaderContent;

import { useAppLocale } from '../../../hooks/useAppLocale.ts';
