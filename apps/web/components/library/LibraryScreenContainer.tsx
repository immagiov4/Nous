import {
  type CoursePlanningPreferences,
  DEFAULT_COURSE_PLANNING_CONTROLS,
} from '@shared/course/coursePlanningControls';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { useLibraryAssistantChat } from '../../hooks/library/useLibraryAssistantChat.ts';
import type { useProjectLibrary } from '../../hooks/library/useProjectLibrary.ts';
import type { useWorkspaceController } from '../../hooks/workspace/useWorkspaceController.ts';
import type { useWorkspaceFileActions } from '../../hooks/workspace/useWorkspaceFileActions.ts';
import type { useWorkspaceNavigation } from '../../hooks/workspace/useWorkspaceNavigation.ts';
import type { useWorkspaceReaderState } from '../../hooks/workspace/useWorkspaceReaderState.ts';
import { DIAGNOSTIC_COMPLETION_ERROR, translateUiMessage as t } from '../../i18n/uiMessages.ts';
import { pushNousDebugTrace } from '../../services/core/debugTrace.ts';
import { getErrorMessage } from '../../services/core/errorMessage.ts';
import { setFeedbackProductContext } from '../../services/feedback/browserDiagnostics.ts';
import { CourseGenerationError } from '../../services/openrouter/course/courseGenerationClient.ts';
import { sortSourceFiles } from '../../services/projects/sources/courseSources.ts';
import { inspectSourceSelection } from '../../services/projects/sources/sourceFileSelection.ts';
import { formatSourceWarningSummary } from '../../services/projects/sources/sourceWarningSummary.ts';
import type { HomeChatMode, HomeChatToolPreferences } from '../../types.ts';
import { type NewHomePage, NewHomeView } from '../newHome/NewHomeView.tsx';
import { CourseControls, describeCourseControls } from './CourseControls.tsx';
import { CourseLanguageProficiency } from './CourseLanguageProficiency.tsx';

type WorkspaceController = ReturnType<typeof useWorkspaceController>;
type WorkspaceReaderState = ReturnType<typeof useWorkspaceReaderState>;
type WorkspaceProjectLibrary = ReturnType<typeof useProjectLibrary>;
type WorkspaceLibraryAssistantChat = ReturnType<typeof useLibraryAssistantChat>;
type WorkspaceFileActions = ReturnType<typeof useWorkspaceFileActions>;
type WorkspaceNavigation = ReturnType<typeof useWorkspaceNavigation>;

interface LibraryScreenContainerProps {
  readonly controller: WorkspaceController;
  readonly readerState: WorkspaceReaderState;
  readonly projectLibrary: WorkspaceProjectLibrary;
  readonly libraryAssistantChat: WorkspaceLibraryAssistantChat;
  readonly fileActions: WorkspaceFileActions;
  readonly navigation: WorkspaceNavigation;
  readonly notify: (message: string) => void;
  readonly requestConfirmation: (request: {
    title: string;
    message: string;
    confirmLabel: string;
  }) => Promise<boolean>;
}

const isLibraryQueryPath = (pathname: string): boolean =>
  pathname === '/' ||
  pathname === '/library' ||
  pathname.startsWith('/newhome') ||
  pathname.startsWith('/library/');

interface RenameProjectAndSyncLoadedPlanArgs {
  getCurrentLearningPlan: () => WorkspaceController['learningPlan'];
  getCurrentProjectId: () => string | null;
  projectId: string;
  renameProject: WorkspaceProjectLibrary['renameProject'];
  setLearningPlan: WorkspaceController['setLearningPlan'];
  title: string;
}

export const renameProjectAndSyncLoadedPlan = async ({
  getCurrentLearningPlan,
  getCurrentProjectId,
  projectId,
  renameProject,
  setLearningPlan,
  title,
}: RenameProjectAndSyncLoadedPlanArgs) => {
  const renamedProject = await renameProject(projectId, title);
  const learningPlan = getCurrentLearningPlan();
  if (getCurrentProjectId() === projectId && learningPlan) {
    setLearningPlan({ ...learningPlan, title });
  }
  return renamedProject;
};

export const LibraryScreenContainer = ({
  controller,
  readerState,
  projectLibrary,
  libraryAssistantChat,
  fileActions,
  navigation,
  notify,
  requestConfirmation,
}: LibraryScreenContainerProps) => {
  const learningPlanRef = useRef(controller.learningPlan);
  const preferenceScope = JSON.stringify([
    controller.currentProjectId,
    controller.courseProposal?.language,
  ]);
  const [preferenceDraft, setPreferenceDraft] = useState<{
    scope: string;
    value: CoursePlanningPreferences;
  }>();
  const [confirmedPreferences, setConfirmedPreferences] = useState<{
    projectId: string | null;
    text: string;
  }>();
  const coursePreferences: CoursePlanningPreferences =
    preferenceDraft?.scope === preferenceScope
      ? preferenceDraft.value
      : { coursePlanningControls: DEFAULT_COURSE_PLANNING_CONTROLS };
  const updateCoursePreferences = (value: CoursePlanningPreferences) =>
    setPreferenceDraft({ scope: preferenceScope, value });
  useEffect(() => {
    learningPlanRef.current = controller.learningPlan;
  }, [controller.learningPlan]);
  const [isAddingAssessmentDetails, setIsAddingAssessmentDetails] = useState(false);
  const [homeChatMode, setHomeChatMode] = useState<HomeChatMode>(() =>
    !controller.diagnosticAdapter &&
    typeof globalThis.window !== 'undefined' &&
    isLibraryQueryPath(globalThis.window.location.pathname)
      ? 'library-query'
      : 'new-course'
  );
  const [pendingHomeSourceFiles, setPendingHomeSourceFiles] = useState<File[]>([]);
  const [isConfirmingCourse, setIsConfirmingCourse] = useState(false);
  const [pendingFileWarnings, setPendingFileWarnings] = useState<string[]>([]);
  const [terminalSourceDocuments, setTerminalSourceDocuments] =
    useState<{ id: string; name: string; state: 'error' }[]>();
  const [terminalSourceWarnings, setTerminalSourceWarnings] = useState<string[]>([]);
  const [isSourceSelectionPending, setIsSourceSelectionPending] = useState(false);
  const sourceSelectionRequestRef = useRef(0);
  const isConfirmingCourseRef = useRef(false);
  const newCourseRequestTokenRef = useRef(0);

  const completeDiagnostic = async () => {
    try {
      await controller.diagnosticAdapter?.onComplete?.();
    } catch (error) {
      console.error('Diagnostic completion failed', {
        name: error instanceof Error ? error.name : typeof error,
        code: error instanceof CourseGenerationError ? error.code : 'diagnostic_completion_failed',
      });
      notify(
        error instanceof CourseGenerationError
          ? t(error.publicMessage)
          : t(DIAGNOSTIC_COMPLETION_ERROR)
      );
    }
  };

  const {
    assessmentMessages,
    cancelAssessment,
    confirmPlanGeneration,
    isLibraryLoading,
    openingProjectId,
    savedProjects,
    startHomeChat,
    submitAssessment,
  } = controller;
  const source = controller.source;
  let sourceCount = pendingHomeSourceFiles.length;
  if (source && pendingHomeSourceFiles.length === 0)
    sourceCount = 'sources' in source && source.sources ? source.sources.length : 1;
  sourceCount =
    controller.workflowState.assessment.sourcePreparation?.documents?.length ?? sourceCount;
  const assessmentComplete = Boolean(controller.courseProposal) && !isAddingAssessmentDetails;
  const isNewCourseLoading =
    controller.workflowState.assessment.status === 'pending' || isConfirmingCourse;
  const isAnyHomeChatLoading = libraryAssistantChat.isLoading || isNewCourseLoading;
  const isAssessmentActive = assessmentMessages.length > 0 || isNewCourseLoading;
  const visibleHomeChatMode = isAssessmentActive ? 'new-course' : homeChatMode;
  const { consumeCourseAssessmentRequest, courseAssessmentRequest } = libraryAssistantChat;
  const currentProjectRevision = savedProjects.find(
    project => project.id === controller.currentProjectId
  )?.revision;
  const handleHomeChatModeChange = useCallback(
    (mode: HomeChatMode) => {
      if (isAnyHomeChatLoading) return;
      setHomeChatMode(mode);
    },
    [isAnyHomeChatLoading]
  );

  const handleHomeSourceFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    if (isAnyHomeChatLoading) {
      event.target.value = '';
      return;
    }
    const input = event.target;
    const selectedFiles = sortSourceFiles(Array.from(input.files || []));
    const request = ++sourceSelectionRequestRef.current;
    setTerminalSourceDocuments(undefined);
    setTerminalSourceWarnings([]);
    setPendingHomeSourceFiles(selectedFiles);
    setPendingFileWarnings([]);
    setIsSourceSelectionPending(true);
    if (selectedFiles.length > 0) setHomeChatMode('new-course');
    input.value = '';
    try {
      const inspected = await inspectSourceSelection(selectedFiles);
      if (request !== sourceSelectionRequestRef.current) return;
      setPendingHomeSourceFiles(inspected.files);
      setPendingFileWarnings(
        inspected.warnings.map(warning =>
          t('Non verrà usato: {name}. {reason}', { name: warning.name, reason: warning.message })
        )
      );
    } finally {
      if (request === sourceSelectionRequestRef.current) setIsSourceSelectionPending(false);
    }
  };

  const handleNewCourseMessage = useCallback(
    async (message: string) => {
      if (isSourceSelectionPending) return;
      const requestToken = ++newCourseRequestTokenRef.current;
      setTerminalSourceDocuments(undefined);
      setTerminalSourceWarnings([]);
      const toolPreferences: HomeChatToolPreferences = {
        addingAssessmentDetails: isAddingAssessmentDetails,
        mode: 'new-course',
        newCourse: true,
      };
      setIsAddingAssessmentDetails(false);
      const result = assessmentMessages.length
        ? await submitAssessment(message, toolPreferences)
        : await startHomeChat({
            input: message,
            selectedFiles: pendingHomeSourceFiles,
            toolPreferences,
          });

      if (requestToken !== newCourseRequestTokenRef.current) return;

      if (result.outcome === 'abandoned') {
        setHomeChatMode('library-query');
      }

      if (result.outcome !== 'failed' && result.outcome !== 'noop') {
        setPendingHomeSourceFiles([]);
        setPendingFileWarnings([]);
      }

      const sourceWarningMessage = result.sourceWarnings?.length
        ? formatSourceWarningSummary(result.sourceWarnings, {
            continues: !result.errorMessage,
          })
        : undefined;
      if (result.outcome === 'failed' && result.terminalSourceDocuments?.length) {
        setTerminalSourceDocuments(result.terminalSourceDocuments);
        setTerminalSourceWarnings(
          result.sourceWarnings?.map(warning =>
            t('Non verrà usato: {name}. {reason}', { name: warning.name, reason: warning.message })
          ) ?? []
        );
      }
      if (result.errorMessage || sourceWarningMessage)
        notify([result.errorMessage, sourceWarningMessage].filter(Boolean).join('\n'));
    },
    [
      assessmentMessages.length,
      isAddingAssessmentDetails,
      isSourceSelectionPending,
      notify,
      pendingHomeSourceFiles,
      startHomeChat,
      submitAssessment,
    ]
  );

  const cancelNewCourse = useCallback(async () => {
    newCourseRequestTokenRef.current += 1;
    isConfirmingCourseRef.current = false;
    setIsConfirmingCourse(false);
    try {
      await cancelAssessment();
      sourceSelectionRequestRef.current += 1;
      setIsSourceSelectionPending(false);
      setIsAddingAssessmentDetails(false);
      setPendingHomeSourceFiles([]);
      setPendingFileWarnings([]);
      setTerminalSourceDocuments(undefined);
      setTerminalSourceWarnings([]);
      setHomeChatMode('library-query');
      return true;
    } catch (error) {
      setHomeChatMode('new-course');
      pushNousDebugTrace('assessment:cancellation-failed', {
        errorMessage: getErrorMessage(error),
      });
      notify(t('Operazione non riuscita. Riprova.'));
      return false;
    }
  }, [cancelAssessment, notify]);

  useEffect(() => {
    if (!courseAssessmentRequest) {
      return;
    }

    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) {
        return;
      }
      consumeCourseAssessmentRequest();
      setIsAddingAssessmentDetails(false);
      setHomeChatMode('new-course');
      void handleNewCourseMessage(courseAssessmentRequest.topic);
    });

    return () => {
      cancelled = true;
    };
  }, [consumeCourseAssessmentRequest, courseAssessmentRequest, handleNewCourseMessage]);

  const handleConfirmGenerate = async () => {
    if (isConfirmingCourseRef.current) return;
    const requestToken = newCourseRequestTokenRef.current;
    isConfirmingCourseRef.current = true;
    setIsConfirmingCourse(true);
    setIsAddingAssessmentDetails(false);
    if (controller.supportsCoursePreferences) {
      setConfirmedPreferences({
        projectId: controller.currentProjectId,
        text: describeCourseControls(
          coursePreferences.coursePlanningControls ?? DEFAULT_COURSE_PLANNING_CONTROLS
        ),
      });
    }
    try {
      const result = await confirmPlanGeneration(coursePreferences);
      if (requestToken !== newCourseRequestTokenRef.current) return;
      if (result.errorMessage) {
        setConfirmedPreferences(undefined);
        notify(result.errorMessage);
      }
    } finally {
      if (requestToken === newCourseRequestTokenRef.current) {
        isConfirmingCourseRef.current = false;
        setIsConfirmingCourse(false);
      }
    }
  };

  const handleRenameProject = async (projectId: string, title: string) => {
    return renameProjectAndSyncLoadedPlan({
      getCurrentLearningPlan: () => learningPlanRef.current,
      getCurrentProjectId: projectLibrary.getCurrentProjectId,
      projectId,
      renameProject: projectLibrary.renameProject,
      setLearningPlan: controller.setLearningPlan,
      title,
    });
  };

  const handlePageChange = useCallback(
    (page: NewHomePage) => {
      setFeedbackProductContext({
        ...(controller.currentProjectId
          ? {
              project: {
                id: controller.currentProjectId,
                ...(currentProjectRevision === undefined
                  ? {}
                  : { revision: currentProjectRevision }),
              },
            }
          : {}),
        ...(controller.activeSection ? { section: { id: controller.activeSection.id } } : {}),
        surface: isAssessmentActive ? 'assessment' : page,
      });
    },
    [
      controller.activeSection,
      controller.currentProjectId,
      currentProjectRevision,
      isAssessmentActive,
    ]
  );

  return (
    <>
      <input
        id={fileActions.sourceFileInputId}
        type="file"
        multiple
        className="hidden"
        onChange={event => {
          void handleHomeSourceFileUpload(event);
        }}
      />
      <NewHomeView
        storageError={projectLibrary.storageError}
        chatProps={{
          supportsCoursePreferences: controller.supportsCoursePreferences,
          coursePreferences:
            controller.courseProposal && controller.supportsCoursePreferences ? (
              <div className="w-full space-y-4">
                <CourseControls
                  value={
                    coursePreferences.coursePlanningControls ?? DEFAULT_COURSE_PLANNING_CONTROLS
                  }
                  hasReferenceMaterial={Boolean(controller.source)}
                  onChange={coursePlanningControls =>
                    updateCoursePreferences({ ...coursePreferences, coursePlanningControls })
                  }
                />
                <CourseLanguageProficiency
                  language={controller.courseProposal.language}
                  value={coursePreferences.languageProficiency}
                  onChange={languageProficiency =>
                    updateCoursePreferences({ ...coursePreferences, languageProficiency })
                  }
                />
              </div>
            ) : undefined,
          sourceCount,
          diagnosticAdapter: controller.diagnosticAdapter && {
            ...controller.diagnosticAdapter,
            onComplete: controller.diagnosticAdapter.onComplete ? completeDiagnostic : undefined,
          },
          assessmentComplete,
          assessmentMessages:
            confirmedPreferences !== undefined &&
            confirmedPreferences.projectId === controller.currentProjectId
              ? [...assessmentMessages, { role: 'user', text: confirmedPreferences.text }]
              : assessmentMessages,
          homeChatMode: visibleHomeChatMode,
          isDarkMode: readerState.readerChrome.isDarkMode,
          isLibraryLoading,
          isLibraryModeLoading: libraryAssistantChat.isLoading,
          isNewCourseLoading,
          libraryAttachedContextRefs: libraryAssistantChat.attachedContextRefs,
          libraryArtifactPayloadsByToolCallId: libraryAssistantChat.artifactPayloadsByToolCallId,
          libraryFloatingArtifactPayloads: libraryAssistantChat.replacementDraftPayloads,
          libraryErrorMessage: libraryAssistantChat.error?.message || null,
          libraryMessages: libraryAssistantChat.messages,
          libraryTree: projectLibrary.libraryTree,
          libraryWebSearch: libraryAssistantChat.webSearch,
          libraryGenerateArtifacts: libraryAssistantChat.generateArtifacts,
          newCourseLoadingStatus:
            controller.workflowState.assessment.message || t('Caricamento...'),
          sourcePreparationProgress: controller.workflowState.assessment.sourcePreparation,
          pendingFileName: pendingHomeSourceFiles[0]?.name || null,
          pendingFileNames: pendingHomeSourceFiles.map(file => file.name),
          pendingFileWarnings: [...pendingFileWarnings, ...terminalSourceWarnings],
          terminalSourceDocuments,
          isSourceSelectionPending,
          onClearPendingFile: () => {
            sourceSelectionRequestRef.current += 1;
            setIsSourceSelectionPending(false);
            setPendingHomeSourceFiles([]);
            setPendingFileWarnings([]);
            setTerminalSourceDocuments(undefined);
            setTerminalSourceWarnings([]);
          },
          onClearLibraryMessages: libraryAssistantChat.clearLibraryMessages,
          onCancelNewCourse: cancelNewCourse,
          onContinueAssessment: () => {
            setConfirmedPreferences(undefined);
            setIsAddingAssessmentDetails(true);
          },
          onConfirmGenerate: handleConfirmGenerate,
          onHomeChatModeChange: handleHomeChatModeChange,
          onLibraryMessageSend: libraryAssistantChat.sendLibraryMessage,
          onLibraryArtifactNoteApprove: libraryAssistantChat.approveLearningArtifactNoteSave,
          onLibraryArtifactNoteReject: libraryAssistantChat.rejectLearningArtifactNoteSave,
          onLibraryArtifactDiscard: libraryAssistantChat.discardLearningArtifact,
          onLibraryArtifactRegenerate: libraryAssistantChat.regenerateLearningArtifact,
          onLibraryArtifactReplace: libraryAssistantChat.replaceLearningArtifact,
          onLibraryWebSearchChange: libraryAssistantChat.setWebSearch,
          onLibraryGenerateArtifactsChange: libraryAssistantChat.setGenerateArtifacts,
          onSendAssessmentMessage: handleNewCourseMessage,
          onToggleLibraryContextRef: libraryAssistantChat.toggleAttachedContextRef,
          onUploadSourceClick: fileActions.handleUploadSourceClick,
        }}
        isDarkMode={readerState.readerChrome.isDarkMode}
        isExportingProject={fileActions.isExportingProject}
        isImportingProject={fileActions.isImportingProject}
        isLibraryLoading={isLibraryLoading}
        libraryFolders={projectLibrary.libraryFolders}
        libraryTree={projectLibrary.libraryTree}
        loadProjectCover={projectLibrary.loadStoredProjectCover}
        loadProjectSource={projectLibrary.loadStoredProjectSource}
        loadProjectSourceById={projectLibrary.loadStoredProjectSourceById}
        loadProjectsById={projectLibrary.loadProjectsById}
        onCreateFolder={projectLibrary.createFolder}
        onConfirmDeleteFolder={folderName =>
          requestConfirmation({
            title: t('Eliminare cartella'),
            message: t(
              'Eliminare la cartella "{folderName}"? I corsi e le sottocartelle verranno riportati al livello superiore.',
              { folderName }
            ),
            confirmLabel: t('Elimina'),
          })
        }
        onDeleteFolder={projectLibrary.deleteFolder}
        onDeleteProject={fileActions.handleDeleteProject}
        onExportLibraryBackup={projectLibrary.downloadLibraryBackup}
        onExportProject={fileActions.handleExportProject}
        onImportLibraryBackup={projectLibrary.importLibraryBackup}
        onImportProjectFile={fileActions.handlePlanUpload}
        onOpenProject={projectId => {
          void navigation.handleOpenProject(projectId, { source: 'library' });
        }}
        onPageChange={handlePageChange}
        openingProjectId={openingProjectId}
        onRenameFolder={projectLibrary.renameFolder}
        onRenameProject={handleRenameProject}
        onNotifyError={notify}
        onSetProjectFavorite={projectLibrary.setProjectFavorite}
        onToggleDarkMode={() =>
          readerState.readerChrome.setIsDarkMode(!readerState.readerChrome.isDarkMode)
        }
        projects={savedProjects}
        saveProjectCover={projectLibrary.saveStoredProjectCover}
      />
    </>
  );
};
