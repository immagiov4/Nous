import type {
  FeedbackProductContext,
  FeedbackProductSurface,
} from '@shared/account/feedbackDiagnosticsContract';
import type { LessonQuizState } from '@shared/lesson/lessonQuizState';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { LibraryScreenContainer } from '../components/library/LibraryScreenContainer.tsx';
import { getNewHomePageFromPathname } from '../components/newHome/NewHomeView.tsx';
import LoadingScreen from '../components/shared/LoadingScreen';
import SurfaceErrorBoundary from '../components/shared/SurfaceErrorBoundary.tsx';
import type { ReaderCommands } from '../components/workspace/ReadingScreenContainer.tsx';
import { useLibraryAssistantChat } from '../hooks/library/useLibraryAssistantChat.ts';
import { useProjectLibrary } from '../hooks/library/useProjectLibrary.ts';
import { useWorkspaceControllerState } from '../hooks/workspace/controller/state.ts';
import { useWorkspaceController } from '../hooks/workspace/useWorkspaceController.ts';
import { useWorkspaceDomain } from '../hooks/workspace/useWorkspaceDomain.ts';
import { useWorkspaceFileActions } from '../hooks/workspace/useWorkspaceFileActions.ts';
import { useWorkspaceNavigation } from '../hooks/workspace/useWorkspaceNavigation.ts';
import type { ReaderSessionPreferences } from '../hooks/workspace/useWorkspaceReaderState.ts';
import { useWorkspaceTheme } from '../hooks/workspace/useWorkspaceTheme.ts';
import { translateUiMessage as t } from '../i18n/uiMessages.ts';
import { setFeedbackProductContext } from '../services/feedback/browserDiagnostics.ts';
import { selectBlockingProgress, selectBlockingReasoning } from '../services/workspace/workflow.ts';
import { AppState } from '../types';
import { useAppDialogs } from './useAppDialogs.tsx';

const ReadingScreenContainer = lazy(async () => {
  const { ReadingScreenContainer } = await import(
    '../components/workspace/ReadingScreenContainer.tsx'
  );
  return { default: ReadingScreenContainer };
});

export const getFeedbackProductSurface = ({
  hasContextAnswer,
  isAssessmentActive,
  pathname,
  screenState,
}: {
  hasContextAnswer: boolean;
  isAssessmentActive: boolean;
  pathname: string;
  screenState: AppState;
}): FeedbackProductSurface => {
  if (
    screenState === AppState.ASSESSMENT ||
    (screenState === AppState.LIBRARY && isAssessmentActive)
  ) {
    return 'assessment';
  }
  if (screenState === AppState.PLANNING) return 'planning';
  if (screenState === AppState.READING) return hasContextAnswer ? 'contextual-chat' : 'reader';
  return getNewHomePageFromPathname(pathname);
};

export const getFeedbackProductReferences = ({
  activeSectionId,
  currentProjectId,
  openingProjectId,
  savedProjects,
}: {
  activeSectionId: string | null;
  currentProjectId: string | null;
  openingProjectId: string | null;
  savedProjects: ReadonlyArray<{ id: string; revision?: number }>;
}): Pick<FeedbackProductContext, 'project' | 'section'> => {
  const projectId = openingProjectId || currentProjectId;
  if (!projectId) return {};
  const revision = savedProjects.find(project => project.id === projectId)?.revision;
  const isOpeningDifferentProject =
    openingProjectId !== null && openingProjectId !== currentProjectId;
  return {
    project: { id: projectId, ...(revision === undefined ? {} : { revision }) },
    ...(!isOpeningDifferentProject && activeSectionId ? { section: { id: activeSectionId } } : {}),
  };
};

const AppContent = () => {
  const { appOverlays, notify, requestConfirmation } = useAppDialogs();
  const domain = useWorkspaceDomain();
  const controllerState = useWorkspaceControllerState();
  const theme = useWorkspaceTheme();
  const [hasContextAnswer, setHasContextAnswer] = useState(false);
  const readerCommandsRef = useRef<ReaderCommands | null>(null);
  const [readerSessionPreferences, setReaderSessionPreferences] =
    useState<ReaderSessionPreferences | null>(null);

  const projectLibrary = useProjectLibrary({
    domainState: domain.domainState,
    getDomainState: domain.getDomainState,
    hydrateSnapshot: domain.hydrateSnapshot,
    setSource: domain.setSource,
  });

  const { getDomainState, updateSection } = domain;
  const { patchSectionLearnerState } = projectLibrary;
  const handleQuizStateChange = useCallback(
    (sectionId: string, quizState: LessonQuizState) => {
      const before = getDomainState();
      updateSection(sectionId, section => ({ ...section, quizState }));
      void patchSectionLearnerState(sectionId, { quizState }, { before, after: getDomainState() });
    },
    [getDomainState, patchSectionLearnerState, updateSection]
  );

  const registerReaderCommands = useCallback((commands: ReaderCommands) => {
    readerCommandsRef.current = commands;
    return () => {
      readerCommandsRef.current = null;
    };
  }, []);
  const stopAudio = useCallback(
    (reset?: boolean) => readerCommandsRef.current?.stopAudio(reset),
    []
  );
  const closeContextAnswer = useCallback(() => readerCommandsRef.current?.closeContextAnswer(), []);
  const setIsFocusMode = useCallback(
    (value: boolean) => readerCommandsRef.current?.setIsFocusMode(value),
    []
  );
  const setIsMobileSidebarOpen = useCallback(
    (value: boolean) => readerCommandsRef.current?.setIsMobileSidebarOpen(value),
    []
  );

  const libraryAssistantChat = useLibraryAssistantChat({
    folders: projectLibrary.libraryFolders,
    loadProjectsById: projectLibrary.loadProjectsById,
    projects: projectLibrary.savedProjects,
    replaceLessonGeneratedVisual: projectLibrary.replaceLessonGeneratedVisual,
    saveLessonArtifactNote: projectLibrary.saveLessonArtifactNote,
    tree: projectLibrary.libraryTree,
  });

  const controller = useWorkspaceController({
    controllerState,
    domain,
    projectLibrary,
    stopAudio,
  });

  const { isLibraryLoading, openingProjectId, savedProjects, screenState, workflowState } =
    controller;

  useEffect(() => {
    setFeedbackProductContext({
      ...getFeedbackProductReferences({
        activeSectionId: controller.activeSection?.id || null,
        currentProjectId: controller.currentProjectId,
        openingProjectId,
        savedProjects,
      }),
      surface: getFeedbackProductSurface({
        hasContextAnswer,
        isAssessmentActive:
          controller.assessmentMessages.length > 0 || workflowState.assessment.status === 'pending',
        pathname: globalThis.location.pathname,
        screenState,
      }),
    });
  }, [
    controller.activeSection,
    controller.currentProjectId,
    controller.assessmentMessages.length,
    openingProjectId,
    hasContextAnswer,
    savedProjects,
    screenState,
    workflowState.assessment.status,
  ]);

  useEffect(() => {
    const syncState = projectLibrary.projectSyncState;
    if (syncState.kind !== 'remoteDeleted') return;

    projectLibrary.acknowledgeRemoteDeletion(syncState.projectId);
    controller.handleRemoteProjectDeleted(syncState.projectId, syncState.wasActive);
    notify(syncState.message);
  }, [controller, notify, projectLibrary]);

  const fileActions = useWorkspaceFileActions({
    confirmProjectDelete: projectTitle =>
      requestConfirmation({
        title: t('Eliminare corso'),
        message: t('Eliminare "{projectTitle}" dalla libreria server?', { projectTitle }),
        confirmLabel: t('Elimina'),
      }),
    deleteProject: controller.deleteProject,
    exportProject: controller.exportProject,
    handleSourceUpload: controller.handleSourceUpload,
    importProjectFile: controller.importProjectFile,
    notify,
    savedProjects,
  });

  const navigation = useWorkspaceNavigation({
    currentProjectId: controller.currentProjectId,
    isLibraryLoading,
    notifyError: notify,
    onCloseContextAnswer: closeContextAnswer,
    onGoToLibrary: controller.goToLibrary,
    onOpenProject: controller.openProject,
    openingProjectId,
    screenState,
    setIsFocusMode,
    setIsMobileSidebarOpen,
  });

  useEffect(() => {
    if (screenState === AppState.LIBRARY || typeof globalThis.window === 'undefined') {
      return;
    }

    globalThis.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  }, [screenState]);

  const loadingStatus = controller.blockingMessage || t('Caricamento...');
  const loadingReasoningText = selectBlockingReasoning(workflowState);
  const loadingProgress = selectBlockingProgress(workflowState);
  return (
    <>
      {screenState === AppState.LIBRARY && (
        <LibraryScreenContainer
          controller={controller}
          theme={theme}
          projectLibrary={projectLibrary}
          libraryAssistantChat={libraryAssistantChat}
          fileActions={fileActions}
          navigation={navigation}
          notify={notify}
          requestConfirmation={requestConfirmation}
        />
      )}
      {screenState === AppState.PLANNING && (
        <LoadingScreen
          message={t('Analisi Volume in Corso...')}
          isDarkMode={theme.isDarkMode}
          reasoningText={loadingReasoningText}
          progress={loadingProgress}
          subMessage={loadingStatus || t('Costruzione piano...')}
        />
      )}
      {screenState === AppState.READING && (
        <SurfaceErrorBoundary resetKey={controller.currentProjectId} surface="reader">
          <Suspense
            fallback={<LoadingScreen message={loadingStatus} isDarkMode={theme.isDarkMode} />}
          >
            <ReadingScreenContainer
              controller={controller}
              theme={theme}
              onContextAnswerChange={setHasContextAnswer}
              onQuizStateChange={handleQuizStateChange}
              registerReaderCommands={registerReaderCommands}
              initialSessionPreferences={readerSessionPreferences}
              onSessionPreferencesChange={setReaderSessionPreferences}
              projectLibrary={projectLibrary}
              fileActions={fileActions}
              navigation={navigation}
              notify={notify}
              screenState={screenState}
            />
          </Suspense>
        </SurfaceErrorBoundary>
      )}
      {appOverlays}
    </>
  );
};

export default AppContent;
