import type { SourcePreparationProgress } from '@shared/source/sourcePreparation';
import type { UIMessage } from 'ai';
import type {
  HomeChatMode,
  LearningArtifactRenderPayload,
  LibraryContextRef,
  LibraryTree,
  Message,
} from '../../types.ts';
import type {
  ChatArtifactActionRequest,
  ChatArtifactActionResult,
  ChatArtifactRegenerateRequest,
  ChatArtifactReplaceRequest,
} from '../shared/ChatArtifactRenderer.tsx';
import CourseSetupHeader from './CourseSetupHeader.tsx';
import { deriveCourseSetupPhase } from './courseSetupPhase.ts';
import type { DiagnosticAdapter } from './diagnostic/diagnosticFlow.ts';
import HomeChatComposer, {
  type LibraryMessageSendHandler,
  type StopGenerationHandler,
} from './HomeChatComposer.tsx';
import HomeChatConversation from './HomeChatConversation.tsx';
import HomeChatPanelFrame from './HomeChatPanelFrame.tsx';
import { useHomeChatPanelState } from './useHomeChatPanelState.ts';

interface HomeChatPanelProps {
  readonly sourceCount?: number;
  readonly coursePreferences?: import('react').ReactNode;
  readonly supportsCoursePreferences?: boolean;
  readonly diagnosticAdapter?: DiagnosticAdapter;
  readonly assessmentComplete: boolean;
  readonly assessmentMessages: Message[];
  readonly homeChatMode: HomeChatMode;
  readonly isDarkMode: boolean;
  readonly isLibraryLoading: boolean;
  readonly isLibraryModeLoading: boolean;
  readonly isNewCourseLoading: boolean;
  readonly libraryAttachedContextRefs: LibraryContextRef[];
  readonly libraryArtifactPayloadsByToolCallId?: Record<string, LearningArtifactRenderPayload[]>;
  readonly libraryArtifactPreviewIdOverride?: string | null;
  readonly libraryArtifactPortalContainer?: HTMLElement | null;
  readonly libraryFloatingArtifactPayloads?: LearningArtifactRenderPayload[];
  readonly libraryErrorMessage: string | null;
  readonly libraryMessages: UIMessage[];
  readonly libraryTree: LibraryTree;
  readonly libraryWebSearch: boolean;
  readonly libraryGenerateArtifacts: boolean;
  readonly newCourseLoadingStatus: string;
  readonly sourcePreparationProgress?: SourcePreparationProgress;
  readonly pendingFileName: string | null;
  readonly pendingFileNames?: string[];
  readonly pendingFileWarnings?: string[];
  readonly terminalSourceDocuments?: { id: string; name: string; state: 'error' }[];
  readonly isSourceSelectionPending?: boolean;
  readonly draftValueOverride?: string;
  readonly draftTemplate?: {
    id: string;
    mode?: HomeChatMode;
    selection?: { end: number; start: number };
    value: string;
  };
  readonly scrollProgressOverride?: number;
  readonly compactWhenEmpty?: boolean;
  readonly hideHeaderCopy?: boolean;
  readonly hideModeSelector?: boolean;
  readonly inputPlaceholder?: string;
  readonly showChatAvatars?: boolean;
  readonly onClearPendingFile: () => void;
  readonly onClearLibraryMessages?: () => void;
  readonly onCancelNewCourse?: StopGenerationHandler;
  readonly onContinueAssessment?: () => void;
  readonly onConfirmGenerate: () => void;
  readonly onHomeChatModeChange: (mode: HomeChatMode) => void;
  readonly onLibraryMessageSend: LibraryMessageSendHandler;
  readonly onLibraryArtifactNoteApprove?: (
    toolCallId: string,
    input: {
      artifactIds: string[];
      lessonId: string;
      noteDraft: string;
      projectId: string;
      rationale: string;
    }
  ) => Promise<void>;
  readonly onLibraryArtifactNoteReject?: (toolCallId: string) => void;
  readonly onLibraryArtifactDiscard?: (request: ChatArtifactActionRequest) => void;
  readonly onLibraryArtifactRegenerate?: (
    request: ChatArtifactRegenerateRequest
  ) => Promise<boolean> | boolean;
  readonly onLibraryArtifactReplace?: (
    request: ChatArtifactReplaceRequest
  ) => Promise<ChatArtifactActionResult> | Promise<void> | void;
  readonly onLibraryWebSearchChange: (value: boolean) => void;
  readonly onLibraryGenerateArtifactsChange: (value: boolean) => void;
  readonly onSendAssessmentMessage: (message: string) => Promise<void>;
  readonly onToggleLibraryContextRef: (reference: LibraryContextRef) => void;
  readonly onUploadSourceClick: () => void;
}

export default function HomeChatPanel({
  sourceCount = 0,
  coursePreferences,
  supportsCoursePreferences = Boolean(coursePreferences),
  diagnosticAdapter,
  assessmentComplete,
  assessmentMessages,
  homeChatMode,
  isDarkMode,
  isLibraryLoading,
  isLibraryModeLoading,
  isNewCourseLoading,
  libraryAttachedContextRefs,
  libraryArtifactPayloadsByToolCallId = {},
  libraryArtifactPreviewIdOverride,
  libraryArtifactPortalContainer,
  libraryFloatingArtifactPayloads = [],
  libraryErrorMessage,
  libraryMessages,
  libraryTree,
  libraryWebSearch,
  libraryGenerateArtifacts,
  newCourseLoadingStatus,
  sourcePreparationProgress,
  pendingFileName,
  pendingFileNames,
  pendingFileWarnings,
  terminalSourceDocuments,
  isSourceSelectionPending = false,
  draftValueOverride,
  draftTemplate,
  scrollProgressOverride,
  compactWhenEmpty = false,
  hideHeaderCopy = false,
  hideModeSelector = false,
  inputPlaceholder,
  showChatAvatars = false,
  onClearPendingFile,
  onClearLibraryMessages,
  onCancelNewCourse,
  onContinueAssessment,
  onConfirmGenerate,
  onHomeChatModeChange,
  onLibraryMessageSend,
  onLibraryArtifactNoteApprove = async () => {},
  onLibraryArtifactNoteReject = () => {},
  onLibraryArtifactDiscard,
  onLibraryArtifactRegenerate = () => false,
  onLibraryArtifactReplace = () => {},
  onLibraryWebSearchChange,
  onLibraryGenerateArtifactsChange,
  onSendAssessmentMessage,
  onToggleLibraryContextRef,
  onUploadSourceClick,
}: HomeChatPanelProps) {
  const {
    activeSurface,
    hasActiveChat,
    inputRef,
    isCompactSurface,
    isLibraryAwaitingFirstResponse,
    isLoading,
    isMobileViewport,
    onModeChange,
    onStopGeneration,
    setActiveSurface,
    showClearChat,
    viewportHeight,
    visibleLibraryMessages,
  } = useHomeChatPanelState({
    assessmentComplete,
    assessmentMessages,
    compactWhenEmpty,
    homeChatMode,
    isLibraryModeLoading,
    isNewCourseLoading,
    libraryMessages,
    onCancelNewCourse,
    onClearLibraryMessages,
    onHomeChatModeChange,
    onLibraryMessageSend,
  });
  const setupPhase =
    homeChatMode === 'new-course'
      ? deriveCourseSetupPhase({
          assessmentComplete,
          diagnosticKind: diagnosticAdapter?.initial.kind,
          hasMessages: assessmentMessages.length > 0,
          hasPreferences: Boolean(coursePreferences),
          isLoading: isNewCourseLoading,
          sourceCount,
        })
      : null;
  const reserveClearButtonSpace =
    !setupPhase && showClearChat && hideHeaderCopy && hideModeSelector;

  return (
    <HomeChatPanelFrame
      setupPhase={setupPhase}
      hasActiveChat={hasActiveChat || Boolean(setupPhase)}
      isSourcePreparing={Boolean(sourcePreparationProgress)}
      hideHeaderCopy={hideHeaderCopy}
      hideModeSelector={hideModeSelector}
      homeChatMode={homeChatMode}
      isAnyChatLoading={isLibraryModeLoading || isNewCourseLoading}
      isCompactSurface={isCompactSurface && !setupPhase}
      isLoading={isLoading}
      isMobileViewport={isMobileViewport}
      onCancelNewCourse={onCancelNewCourse}
      onClearLibraryMessages={onClearLibraryMessages}
      onModeChange={onModeChange}
      showClearChat={showClearChat}
      viewportHeight={viewportHeight}
    >
      {setupPhase && (
        <CourseSetupHeader
          phase={setupPhase}
          sourceCount={sourceCount}
          hasPreferences={supportsCoursePreferences}
          hasDiagnostic={Boolean(diagnosticAdapter)}
          isLoading={isLoading}
          onAbandon={onCancelNewCourse}
        />
      )}
      <HomeChatConversation
        coursePreferences={coursePreferences}
        diagnosticAdapter={diagnosticAdapter}
        assessmentComplete={assessmentComplete}
        assessmentMessages={assessmentMessages}
        compactWhenEmpty={compactWhenEmpty}
        homeChatMode={homeChatMode}
        inputRef={inputRef}
        isDarkMode={isDarkMode}
        isLibraryAwaitingFirstResponse={isLibraryAwaitingFirstResponse}
        isLoading={isLoading}
        isMobileViewport={isMobileViewport}
        libraryArtifactPayloadsByToolCallId={libraryArtifactPayloadsByToolCallId}
        libraryArtifactPortalContainer={libraryArtifactPortalContainer}
        libraryArtifactPreviewIdOverride={libraryArtifactPreviewIdOverride}
        libraryErrorMessage={libraryErrorMessage}
        libraryFloatingArtifactPayloads={libraryFloatingArtifactPayloads}
        newCourseLoadingStatus={newCourseLoadingStatus}
        showLoadingStatus={!sourcePreparationProgress}
        onConfirmGenerate={onConfirmGenerate}
        onContinueAssessment={onContinueAssessment}
        onLibraryArtifactNoteApprove={onLibraryArtifactNoteApprove}
        onLibraryArtifactNoteReject={onLibraryArtifactNoteReject}
        onLibraryArtifactDiscard={onLibraryArtifactDiscard}
        onLibraryArtifactRegenerate={onLibraryArtifactRegenerate}
        onLibraryArtifactReplace={onLibraryArtifactReplace}
        reserveClearButtonSpace={reserveClearButtonSpace}
        scrollProgressOverride={scrollProgressOverride}
        showChatAvatars={showChatAvatars}
        visibleLibraryMessages={visibleLibraryMessages}
      />

      {!(homeChatMode === 'new-course' && diagnosticAdapter) && (
        <HomeChatComposer
          activeSurface={activeSurface}
          assessmentComplete={assessmentComplete}
          assessmentMessages={assessmentMessages}
          compactSurface={isCompactSurface}
          draftTemplate={draftTemplate}
          draftValueOverride={draftValueOverride}
          homeChatMode={homeChatMode}
          inputPlaceholder={inputPlaceholder}
          inputRef={inputRef}
          isLibraryLoading={isLibraryLoading}
          isLoading={isLoading}
          isMobileViewport={isMobileViewport}
          libraryAttachedContextRefs={libraryAttachedContextRefs}
          libraryGenerateArtifacts={libraryGenerateArtifacts}
          libraryTree={libraryTree}
          libraryWebSearch={libraryWebSearch}
          onClearPendingFile={onClearPendingFile}
          onActiveSurfaceChange={setActiveSurface}
          onLibraryGenerateArtifactsChange={onLibraryGenerateArtifactsChange}
          onLibraryMessageSend={onLibraryMessageSend}
          onLibraryWebSearchChange={onLibraryWebSearchChange}
          onSendAssessmentMessage={onSendAssessmentMessage}
          onStopGeneration={onStopGeneration}
          onToggleLibraryContextRef={onToggleLibraryContextRef}
          onUploadSourceClick={onUploadSourceClick}
          pendingFileName={pendingFileName}
          pendingFileNames={pendingFileNames}
          pendingFileWarnings={pendingFileWarnings}
          terminalSourceDocuments={terminalSourceDocuments}
          sourcePreparationProgress={sourcePreparationProgress}
          sourcePreparationStatus={newCourseLoadingStatus}
          isSourceSelectionPending={isSourceSelectionPending}
          viewportHeight={viewportHeight}
        />
      )}
    </HomeChatPanelFrame>
  );
}
