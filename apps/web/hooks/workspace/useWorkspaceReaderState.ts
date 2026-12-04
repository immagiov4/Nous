import type { LessonQuizState } from '@shared/lesson/lessonQuizState';
/* @refresh reset */
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  AudioPanelTab,
  LearningPlan,
  LearningSection,
  PdfDocumentAssets,
  QuizQuestion,
  SettingsPanelSectionId,
  SyllabusItem,
  UiPreferences,
} from '../../types.ts';
import type { ContextAnswerSize } from '../../utils/reader/chrome.ts';
import {
  deriveQuizFromLessonContentBlocks,
  normalizeLessonContentBlocks,
} from '../../utils/reader/lessonContentBlocks.ts';
import {
  buildLessonAssetMap,
  buildLessonImageRefMap,
  buildSidebarGroups,
} from '../../utils/reader/workspaceReader.ts';
import { type ReaderChromePreferences, useReaderChrome } from '../reader/useReaderChrome.ts';
import { useReaderContext } from '../reader/useReaderContext.ts';
import { useTtsPlayer } from '../reader/useTtsPlayer.ts';
import { useTtsTextPicker } from '../reader/useTtsTextPicker.ts';
import { useUiPreferencesPersistence } from './useUiPreferencesPersistence.ts';
import type { useWorkspaceTheme } from './useWorkspaceTheme.ts';

interface UseWorkspaceReaderStateArgs {
  projectId?: string | null;
  activeSection: LearningSection | null;
  activeSectionId: string | null;
  documentAssets: PdfDocumentAssets | null;
  learningPlan: LearningPlan | null;
  quiz: QuizQuestion[];
  onQuizStateChange: (sectionId: string, state: LessonQuizState) => void;
  sectionContent: string;
  syllabus: SyllabusItem[];
  theme: ReturnType<typeof useWorkspaceTheme>;
  initialSessionPreferences?: ReaderSessionPreferences | null;
  onSessionPreferencesChange?: (preferences: ReaderSessionPreferences) => void;
}

export interface ReaderSessionPreferences {
  readonly chrome: ReaderChromePreferences;
  readonly contextAnswerSize: ContextAnswerSize;
  readonly isMusicPlaying: boolean;
  readonly musicVolume: number;
}

const areSettingsSectionsEqual = (
  currentSections: SettingsPanelSectionId[],
  nextSections: SettingsPanelSectionId[]
) =>
  currentSections.length === nextSections.length &&
  currentSections.every((sectionId, index) => sectionId === nextSections[index]);

export const useWorkspaceReaderState = ({
  projectId,
  activeSection,
  activeSectionId,
  documentAssets,
  learningPlan,
  onQuizStateChange,
  quiz,
  sectionContent,
  syllabus,
  theme,
  initialSessionPreferences,
  onSessionPreferencesChange,
}: UseWorkspaceReaderStateArgs) => {
  const sidebarGroups = useMemo(
    () => buildSidebarGroups(learningPlan, syllabus),
    [learningPlan, syllabus]
  );
  const [isMusicPlaying, setIsMusicPlaying] = useState(
    initialSessionPreferences?.isMusicPlaying ?? false
  );
  const [musicVolume, setMusicVolume] = useState(initialSessionPreferences?.musicVolume ?? 20);
  const effectiveQuiz = useMemo(() => {
    const blocks = normalizeLessonContentBlocks(activeSection?.contentBlocks);
    return blocks.length > 0 ? deriveQuizFromLessonContentBlocks(blocks) : quiz;
  }, [activeSection?.contentBlocks, quiz]);
  const quizAnswers = useMemo(
    () => effectiveQuiz.map((_, index) => activeSection?.quizState?.answers[index] ?? -1),
    [activeSection?.quizState, effectiveQuiz]
  );
  const isQuizSubmitted = activeSection?.quizState?.isSubmitted ?? false;
  const [settingsPanelExpandedSections, setSettingsPanelExpandedSections] = useState<
    SettingsPanelSectionId[]
  >(['course-notes']);
  const [lastAudioTab, setLastAudioTab] = useState<AudioPanelTab>('voce');

  const contentRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const readerChrome = useReaderChrome({
    activeSectionId,
    sidebarGroups,
    ...theme,
    initialPreferences: initialSessionPreferences?.chrome,
  });
  const { expandedModuleId, isSettingsOpen } = readerChrome;
  const readerContext = useReaderContext({
    activeSectionId,
    contentRef,
    initialContextAnswerSize: initialSessionPreferences?.contextAnswerSize,
    isMobileViewport: readerChrome.isMobileViewport,
    scrollContainerRef,
    sectionAnnotations: activeSection?.annotations,
    sectionContent,
  });
  const { contextAnswerSize } = readerContext;
  useLayoutEffect(() => {
    onSessionPreferencesChange?.({
      chrome: { activeSectionId, expandedModuleId, isSettingsOpen },
      contextAnswerSize,
      isMusicPlaying,
      musicVolume,
    });
  }, [
    activeSectionId,
    contextAnswerSize,
    expandedModuleId,
    isMusicPlaying,
    isSettingsOpen,
    musicVolume,
    onSessionPreferencesChange,
  ]);
  const ttsPlayer = useTtsPlayer({
    projectId,
    contentBlocks: activeSection?.contentBlocks,
    activeSectionId,
    sectionContent,
  });
  const ttsTextPicker = useTtsTextPicker({
    chunkTexts: ttsPlayer.chunkTexts,
    contentRef,
    onSelectChunk: ttsPlayer.handleSelectChunk,
  });
  const { handleSpeedChange, handleVoiceChange } = ttsPlayer;

  const applyUiPreferences = useCallback(
    (preferences: Partial<UiPreferences>) => {
      const preferredVoice = preferences.preferredTtsVoice || preferences.preferredVoice;
      if (preferredVoice) {
        handleVoiceChange(preferredVoice);
      }

      if (typeof preferences.playbackRate === 'number') {
        handleSpeedChange(preferences.playbackRate);
      }

      if (preferences.lastAudioTab === 'voce' || preferences.lastAudioTab === 'ambiente') {
        setLastAudioTab(preferences.lastAudioTab);
      }

      if (Array.isArray(preferences.settingsPanelExpandedSections)) {
        setSettingsPanelExpandedSections(currentSections =>
          areSettingsSectionsEqual(currentSections, preferences.settingsPanelExpandedSections || [])
            ? currentSections
            : preferences.settingsPanelExpandedSections || []
        );
      }
    },
    [handleSpeedChange, handleVoiceChange]
  );

  const uiPreferences = useMemo<UiPreferences>(
    () => ({
      isDarkMode: theme.isDarkMode,
      lastAudioTab,
      preferredVoice: ttsPlayer.audioState.currentVoice,
      playbackRate: ttsPlayer.audioState.playbackRate,
      preferredTtsVoice: ttsPlayer.audioState.currentVoice,
      settingsPanelExpandedSections,
    }),
    [
      lastAudioTab,
      theme.isDarkMode,
      settingsPanelExpandedSections,
      ttsPlayer.audioState.currentVoice,
      ttsPlayer.audioState.playbackRate,
    ]
  );
  useUiPreferencesPersistence({ uiPreferences, applyUiPreferences });

  const activeSidebarGroup = useMemo(
    () =>
      sidebarGroups.find(group => group.sections.some(section => section.id === activeSectionId)) ||
      null,
    [activeSectionId, sidebarGroups]
  );
  const activeSectionAssetsById = useMemo(
    () => buildLessonAssetMap(activeSection?.imageRefs, documentAssets),
    [activeSection?.imageRefs, documentAssets]
  );
  const activeSectionImageRefsById = useMemo(
    () => buildLessonImageRefMap(activeSection?.imageRefs),
    [activeSection?.imageRefs]
  );
  const activeSectionGeneratedVisualsById = useMemo(
    () =>
      Object.fromEntries(
        (activeSection?.generatedVisuals || []).map(visual => [visual.id, visual])
      ),
    [activeSection?.generatedVisuals]
  );

  const handleSelectQuizAnswer = useCallback(
    (questionIndex: number, optionIndex: number) => {
      if (!activeSectionId || isQuizSubmitted || quizAnswers[questionIndex] !== -1) return;
      const question = effectiveQuiz[questionIndex];
      if (
        !question ||
        !Number.isInteger(optionIndex) ||
        optionIndex < 0 ||
        optionIndex >= question.options.length
      )
        return;
      const answers = [...quizAnswers];
      answers[questionIndex] = optionIndex;
      onQuizStateChange(activeSectionId, { answers, isSubmitted: false });
    },
    [activeSectionId, effectiveQuiz, isQuizSubmitted, onQuizStateChange, quizAnswers]
  );
  const setIsQuizSubmitted = useCallback(
    (isSubmitted: boolean) => {
      if (!activeSectionId || isSubmitted === isQuizSubmitted) return;
      onQuizStateChange(activeSectionId, { answers: quizAnswers, isSubmitted });
    },
    [activeSectionId, isQuizSubmitted, onQuizStateChange, quizAnswers]
  );

  return {
    activeSectionAssetsById,
    activeSectionGeneratedVisualsById,
    activeSectionImageRefsById,
    activeSidebarGroup,
    contentRef,
    handleSelectQuizAnswer,
    isMusicPlaying,
    isQuizSubmitted,
    lastAudioTab,
    musicVolume,
    quizAnswers,
    readerChrome,
    readerContext,
    scrollContainerRef,
    setIsMusicPlaying,
    setIsQuizSubmitted,
    setLastAudioTab,
    setMusicVolume,
    setSettingsPanelExpandedSections,
    settingsPanelExpandedSections,
    sidebarGroups,
    ttsPlayer,
    ttsTextPicker,
  };
};
