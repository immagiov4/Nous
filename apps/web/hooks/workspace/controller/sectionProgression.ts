import type { LessonWorkflowSnapshot } from '@shared/lesson/lessonWorkflowContract';
import { translateUiMessage as t } from '../../../i18n/uiMessages.ts';
import { pushNousDebugTrace } from '../../../services/core/debugTrace.ts';
import { getErrorMessage } from '../../../services/core/errorMessage.ts';
import {
  type ExerciseDeliverableValidationResult,
  validateExerciseDeliverable,
} from '../../../services/exercises/deliverables.ts';
import {
  addExerciseAttachments,
  hasSameExerciseDeliverable,
  markApplicationExercisePlanningFailed,
  mergeApplicationExercisePlacements,
  updateApplicationExerciseInPlan,
  withExerciseFeedback,
  withGeneratedExerciseBrief,
  withUpdatedExerciseDeliverable,
} from '../../../services/exercises/plan.ts';
import { recordFeedbackWorkflowSnapshot } from '../../../services/feedback/browserDiagnostics.ts';
import { createGenerationProgressBridge } from '../../../services/openrouter/course/generationProgress.ts';
import {
  type DurableLessonRecovery,
  type DurableLessonResult,
  LESSON_SOURCE_UNAVAILABLE_MESSAGE,
  LessonSourceUnavailableError,
  notifyCachedLessonOpened,
} from '../../../services/openrouter/lesson/lessonGenerationClient.ts';
import {
  loadDocumentText,
  releaseDocumentText,
} from '../../../services/projects/sources/documentText';
import {
  selectIsBlocking,
  type WorkspaceWorkflowId,
} from '../../../services/workspace/workflow.ts';
import {
  type ApplicationExerciseNode,
  AppState,
  type ExerciseAttachment,
  type LearningPlan,
  type LessonNode,
} from '../../../types.ts';
import { findPathNodeById, flattenLessons } from '../../../utils/learning/pathNodes.ts';
import type {
  AdvanceSectionOutcome,
  CompleteSectionOutcome,
  CreateLessonOutcome,
  OpenSectionOptions,
  OpenSectionOutcome,
  WorkspaceControllerContext,
} from './types.ts';

const READING_WORKFLOWS_TO_CANCEL_ON_LIBRARY_RETURN: WorkspaceWorkflowId[] = [
  'createLesson',
  'completeSection',
  'generateExercise',
  'evaluateExercise',
];

interface ActiveGeneration {
  projectId: string | null;
  token: number;
}

interface SublessonFocus {
  annotationNote?: string;
  contextAfter?: string;
  contextBefore?: string;
  instructions: string;
  selectedText: string;
}

type SublessonGenerationStart =
  | { focus: SublessonFocus; kind: 'new'; parentSection: LessonNode }
  | { kind: 'recovery'; parentSection: LessonNode };

const getDeliverableValidationMessage = (error: unknown): string => {
  if (error instanceof Error && error.message.trim()) return error.message;
  return t('La consegna non contiene testo leggibile.');
};

export const createSectionCommands = (context: WorkspaceControllerContext) => {
  const { domain, openRouter, projectLibrary, state, stopAudio } = context;

  const getNextLesson = (plan: LearningPlan | null): LessonNode | null => {
    if (!plan || !domain.activeSectionId) {
      return null;
    }

    const lessons = flattenLessons(plan.modules);
    const currentIndex = lessons.findIndex(
      currentLesson => currentLesson.id === domain.activeSectionId
    );
    if (currentIndex < 0 || currentIndex >= lessons.length - 1) {
      return null;
    }

    return lessons[currentIndex + 1] || null;
  };

  // A new lesson operation owns the reader feedback from its accepted start.
  function beginLessonWorkflow(workflowId: 'loadSection' | 'createLesson', message: string) {
    if (state.getWorkflowState().loadSection.status === 'failed') {
      state.invalidateWorkflows(['loadSection']);
    }
    return state.beginWorkflow(workflowId, message);
  }

  const beginSublessonWorkflow = () =>
    beginLessonWorkflow('createLesson', t('Creazione approfondimento...'));

  const patchExercisePlan = (learningPlan: LearningPlan, projectId: string | null) =>
    projectLibrary.patchCurrentProject(
      {
        learningPlan,
        activeSectionId: domain.getDomainState().activeSectionId,
        state: AppState.READING,
      },
      projectId
    );

  const isExerciseRequestCurrent = (
    projectId: string | null,
    workflowId: 'loadSection' | 'generateExercise' | 'evaluateExercise',
    requestId: number
  ) =>
    projectLibrary.getCurrentProjectId() === projectId &&
    state.isWorkflowCurrent(workflowId, requestId);

  async function openExercise(exercise: ApplicationExerciseNode): Promise<void> {
    const learningPlan = domain.learningPlan;
    const needsBrief = !exercise.brief?.trim() && learningPlan !== null;
    const gaps = needsBrief
      ? openRouter.getExercisePrerequisiteGaps(learningPlan, exercise.id)
      : [];
    const isGeneratingExercise =
      state.getGeneratingSectionId(projectLibrary.getCurrentProjectId()) === exercise.id;
    if (!needsBrief || !learningPlan || gaps.length > 0 || isGeneratingExercise) {
      state.invalidateOpenSectionRequests();
      stopAudio(true);
      domain.setActiveSectionId(exercise.id);
      void projectLibrary.patchCurrentProject({
        activeSectionId: exercise.id,
        state: AppState.READING,
      });
      return;
    }

    const workflowState = state.getWorkflowState();
    if (
      state.isGenerationActive(projectLibrary.getCurrentProjectId()) ||
      workflowState.generateExercise.status === 'pending' ||
      workflowState.loadSection.status === 'pending' ||
      selectIsBlocking(workflowState)
    ) {
      return;
    }

    const projectId = projectLibrary.getCurrentProjectId();
    const generationToken = state.tryBeginGeneration(projectId, 'exercise');
    if (generationToken === null) {
      return;
    }

    try {
      state.invalidateOpenSectionRequests();
      stopAudio(true);
      domain.setActiveSectionId(exercise.id);
      void projectLibrary.patchCurrentProject({
        activeSectionId: exercise.id,
        state: AppState.READING,
      });
      state.setGeneratingSectionId(projectId, generationToken, exercise.id);
      const requestId = state.beginWorkflow('loadSection', t('Controllo le lezioni precedenti...'));
      const isGenerationRequestCurrent = () =>
        isExerciseRequestCurrent(projectId, 'loadSection', requestId);

      try {
        const sourceText = await loadDocumentText(projectId, {
          documentIndex: domain.documentIndex,
          source: domain.source,
        });
        if (!isGenerationRequestCurrent()) return;
        const result = await openRouter.generateApplicationExerciseBrief({
          documentIndex: sourceText.documentIndex,
          exercise,
          learningPlan,
          profile: domain.userProfile,
          researchDossiersBySectionId: domain.researchDossiersBySectionId,
          onStatusUpdate: status => {
            state.setWorkflowMessage('loadSection', requestId, status);
          },
          onReasoningUpdate: reasoning => {
            state.setWorkflowReasoning('loadSection', requestId, reasoning);
          },
        });

        if (!isGenerationRequestCurrent()) {
          return;
        }

        const currentPlan = domain.getDomainState().learningPlan;
        if (!currentPlan) return;
        const updatedPlan = updateApplicationExerciseInPlan(currentPlan, exercise.id, node =>
          withGeneratedExerciseBrief(node, {
            brief: result.brief,
            groundingSources: result.groundingSources,
          })
        );
        domain.setLearningPlan(updatedPlan);
        void patchExercisePlan(updatedPlan, projectId);
        state.succeedWorkflow('loadSection', requestId);
      } catch (error) {
        if (!isGenerationRequestCurrent()) {
          return;
        }
        if (domain.getDomainState().activeSectionId !== exercise.id) {
          state.invalidateWorkflows(['loadSection']);
          return;
        }
        state.failWorkflow('loadSection', requestId, getErrorMessage(error));
        throw error;
      }
    } finally {
      state.finishGeneration(projectId, generationToken);
    }
  }

  async function repairApplicationExercises(): Promise<{ outcome: 'noop' | 'repaired' }> {
    const learningPlan = domain.learningPlan;
    if (!learningPlan) {
      return { outcome: 'noop' };
    }

    const workflowState = state.getWorkflowState();
    if (
      state.isGenerationActive(projectLibrary.getCurrentProjectId()) ||
      workflowState.generateExercise.status === 'pending' ||
      workflowState.loadSection.status === 'pending' ||
      selectIsBlocking(workflowState)
    ) {
      return { outcome: 'noop' };
    }

    const projectId = projectLibrary.getCurrentProjectId();
    const generationToken = state.tryBeginGeneration(projectId, 'exercise');
    if (generationToken === null) {
      return { outcome: 'noop' };
    }

    try {
      const requestId = state.beginWorkflow(
        'generateExercise',
        t('Scelgo dove inserire gli esercizi...')
      );
      const isRepairCurrent = () =>
        isExerciseRequestCurrent(projectId, 'generateExercise', requestId);
      const getCurrentRepairPlan = () =>
        isRepairCurrent() ? domain.getDomainState().learningPlan : null;

      try {
        const result = await openRouter.generateApplicationExercisePlacements({
          courseIntent: learningPlan.summary || learningPlan.title,
          learningPlan,
          profile: domain.userProfile,
          researchCoursePlan: domain.researchCoursePlan,
          researchDossiersBySectionId: domain.researchDossiersBySectionId,
          onStatusUpdate: status => {
            state.setWorkflowMessage('generateExercise', requestId, status);
          },
          onReasoningUpdate: reasoning => {
            state.setWorkflowReasoning('generateExercise', requestId, reasoning);
          },
        });

        const currentPlan = getCurrentRepairPlan();
        if (!currentPlan) return { outcome: 'noop' };

        const repairedPlan = mergeApplicationExercisePlacements(currentPlan, result.plan);
        domain.setLearningPlan(repairedPlan);
        const persistedProject = await patchExercisePlan(repairedPlan, projectId);
        if (!persistedProject) {
          throw new Error(
            t('Non sono riuscito a salvare la pianificazione degli esercizi. Riprova.')
          );
        }
        if (!isRepairCurrent()) return { outcome: 'noop' };
        state.succeedWorkflow('generateExercise', requestId);
        return { outcome: 'repaired' };
      } catch (error) {
        const currentPlan = getCurrentRepairPlan();
        if (!currentPlan) return { outcome: 'noop' };

        const attempts =
          typeof (error as { attempts?: unknown }).attempts === 'number'
            ? (error as { attempts: number }).attempts
            : 1;
        const failedPlan = markApplicationExercisePlanningFailed(
          currentPlan,
          error instanceof Error ? error : new Error(getErrorMessage(error)),
          attempts
        );
        domain.setLearningPlan(failedPlan);
        void patchExercisePlan(failedPlan, projectId);
        state.failWorkflow('generateExercise', requestId, getErrorMessage(error));
        throw error;
      }
    } finally {
      state.finishGeneration(projectId, generationToken);
    }
  }

  async function updateApplicationExercise(
    exerciseId: string,
    updater: (exercise: ApplicationExerciseNode) => ApplicationExerciseNode
  ): Promise<void> {
    const currentPlan = domain.getDomainState().learningPlan;
    if (!currentPlan) {
      return;
    }

    const updatedPlan = updateApplicationExerciseInPlan(currentPlan, exerciseId, updater);
    domain.setLearningPlan(updatedPlan);
    await patchExercisePlan(updatedPlan, projectLibrary.getCurrentProjectId());
  }

  async function attachExerciseFiles(
    exerciseId: string,
    attachments: ExerciseAttachment[]
  ): Promise<void> {
    await updateApplicationExercise(exerciseId, exercise =>
      addExerciseAttachments(exercise, attachments)
    );
  }

  async function persistEvaluatedExerciseFeedback(args: {
    exerciseId: string;
    feedback: Awaited<ReturnType<typeof openRouter.generateApplicationExerciseFeedback>>;
    getCurrentPlan: () => LearningPlan | null;
    isCurrent: () => boolean;
    projectId: string | null;
    submittedExercise: ApplicationExerciseNode;
  }): Promise<boolean> {
    const planBeforeSave = args.getCurrentPlan();
    if (!planBeforeSave) return false;
    const applyFeedback = (plan: LearningPlan) =>
      updateApplicationExerciseInPlan(plan, args.exerciseId, node =>
        withExerciseFeedback(node, args.feedback, {
          stale: !hasSameExerciseDeliverable(node, args.submittedExercise),
        })
      );
    const updatedPlan = applyFeedback(planBeforeSave);
    const savedProject = await patchExercisePlan(updatedPlan, args.projectId);
    if (!savedProject) {
      throw new Error('Application exercise feedback persistence failed');
    }
    const planAfterSave = args.getCurrentPlan();
    if (!planAfterSave) return false;
    if (planAfterSave === planBeforeSave) {
      domain.setLearningPlan(updatedPlan);
      return true;
    }
    const mergedPlan = applyFeedback(planAfterSave);
    domain.setLearningPlan(mergedPlan);
    const rePersisted = await patchExercisePlan(mergedPlan, args.projectId);
    if (!rePersisted) {
      throw new Error('Application exercise feedback persistence failed');
    }
    return args.isCurrent();
  }

  async function evaluateApplicationExercise(
    exerciseId: string,
    internalText: string
  ): Promise<{
    errorMessage?: string;
    outcome: 'evaluated' | 'failed' | 'noop';
  }> {
    const currentPlan = domain.getDomainState().learningPlan;
    const exercise = findPathNodeById(currentPlan?.modules, exerciseId);
    if (exercise?.kind !== 'exercise' || !currentPlan) {
      return { outcome: 'noop' };
    }
    if (state.getWorkflowState().evaluateExercise.status === 'pending') {
      return { outcome: 'noop' };
    }

    const submittedExercise =
      internalText === (exercise.internalText || '')
        ? exercise
        : withUpdatedExerciseDeliverable(exercise, { internalText });
    const submittedPlan =
      submittedExercise === exercise
        ? currentPlan
        : updateApplicationExerciseInPlan(currentPlan, exercise.id, () => submittedExercise);
    if (submittedPlan !== currentPlan) {
      domain.setLearningPlan(submittedPlan);
    }

    const requestId = state.beginWorkflow('evaluateExercise', t('Valuto la consegna…'));
    const projectId = projectLibrary.getCurrentProjectId();
    const isEvaluationCurrent = () =>
      isExerciseRequestCurrent(projectId, 'evaluateExercise', requestId);
    const getCurrentEvaluationPlan = () =>
      isEvaluationCurrent() ? domain.getDomainState().learningPlan : null;
    let deliverable: ExerciseDeliverableValidationResult;

    try {
      deliverable = await validateExerciseDeliverable({
        attachments: submittedExercise.attachments,
        internalText: submittedExercise.internalText,
      });
    } catch (error) {
      const errorMessage = getDeliverableValidationMessage(error);
      state.failWorkflow('evaluateExercise', requestId, errorMessage);
      return { errorMessage, outcome: 'failed' };
    }

    if (deliverable.entries.length === 0) {
      const errorMessage = t('La consegna non contiene testo leggibile.');
      state.failWorkflow('evaluateExercise', requestId, errorMessage);
      return { errorMessage, outcome: 'failed' };
    }

    try {
      const feedback = await openRouter.generateApplicationExerciseFeedback({
        deliverable,
        exercise: submittedExercise,
        profile: domain.userProfile,
        onStatusUpdate: status => {
          state.setWorkflowMessage('evaluateExercise', requestId, status);
        },
        onReasoningUpdate: reasoning => {
          state.setWorkflowReasoning('evaluateExercise', requestId, reasoning);
        },
      });

      const persisted = await persistEvaluatedExerciseFeedback({
        exerciseId,
        feedback,
        getCurrentPlan: getCurrentEvaluationPlan,
        isCurrent: isEvaluationCurrent,
        projectId,
        submittedExercise,
      });
      if (!persisted) return { outcome: 'noop' };
      state.succeedWorkflow('evaluateExercise', requestId);
      return { outcome: 'evaluated' };
    } catch (error) {
      if (!isEvaluationCurrent()) return { outcome: 'noop' };
      console.error('Application exercise feedback failed', error);
      const errorMessage = t('Non sono riuscito a valutare la consegna. Riprova.');
      state.failWorkflow('evaluateExercise', requestId, errorMessage);
      return { errorMessage, outcome: 'failed' };
    }
  }

  async function openSectionWithGenerationGate(
    section: LessonNode,
    options: OpenSectionOptions = {},
    activeGeneration?: ActiveGeneration
  ): Promise<OpenSectionOutcome> {
    let openSectionRequestId = state.beginOpenSectionRequest();
    const forceRegenerate = options.forceRegenerate === true;

    if (!domain.getDomainState().learningPlan) {
      return 'ignored-busy';
    }

    // Ready lessons remain navigable, but every new lesson or sublesson generation
    // shares this gate so workflow invalidation and command recreation cannot open a race.
    const currentProjectId = projectLibrary.getCurrentProjectId();
    const isGenerationBlocked = () => {
      const workflowState = state.getWorkflowState();
      return (
        workflowState.loadSection.status === 'pending' ||
        workflowState.createLesson.status === 'pending' ||
        workflowState.generateExercise.status === 'pending' ||
        (!options.allowWhileBlocking && selectIsBlocking(workflowState))
      );
    };
    const hasMatchingActiveGeneration =
      state.isLessonGenerationActive(currentProjectId) &&
      state.getGeneratingSectionId(currentProjectId) === section.id;
    if (hasMatchingActiveGeneration) {
      if (state.reattachLessonGeneration(currentProjectId, section.id)) {
        stopAudio(true);
        state.setScreenState(AppState.READING);
        domain.setActiveSectionId(section.id);
        void projectLibrary.patchCurrentProject({
          activeSectionId: section.id,
          state: AppState.READING,
        });
        return 'reopened-generating';
      }
      return 'ignored-busy';
    }

    if (!forceRegenerate && currentProjectId !== null && section.parentId === undefined) {
      const reattachedInMemory = state.reattachSublessonGeneration(currentProjectId, section.id);
      const hasRetainedSublesson = openRouter.hasDurableSublessonRequest(
        currentProjectId,
        section.id
      );
      if (reattachedInMemory || hasRetainedSublesson) {
        stopAudio(true);
        state.setScreenState(AppState.READING);
        domain.setActiveSectionId(section.id);
        void projectLibrary.patchCurrentProject({
          activeSectionId: section.id,
          state: AppState.READING,
        });
        if (!reattachedInMemory) {
          void resumeRetainedSublesson(section).catch(error => {
            pushNousDebugTrace('open-section:parent-sublesson-recovery-failed', {
              errorMessage: getErrorMessage(error),
              projectId: currentProjectId,
              sectionId: section.id,
            });
          });
        }
        return 'reopened-generating';
      }
    }

    let ownsGenerationGate = false;
    let ownsForceRegenerationIntent = false;
    if (forceRegenerate) {
      if (currentProjectId === null || isGenerationBlocked()) return 'ignored-busy';
      const token = state.tryBeginGeneration(currentProjectId, 'lesson');
      if (token === null) return 'ignored-busy';
      activeGeneration = { projectId: currentProjectId, token };
      ownsGenerationGate = true;
      state.setGeneratingSectionId(currentProjectId, token, section.id);
      state.setLessonGenerationReattachHandler(currentProjectId, token, () => {
        openSectionRequestId = state.beginOpenSectionRequest();
        return false;
      });
      openRouter.retainDurableLessonForceRegenerationIntent(currentProjectId, section.id);
      ownsForceRegenerationIntent = true;
    }
    const abandonForceRegenerationIntent = () => {
      if (!ownsForceRegenerationIntent || currentProjectId === null) return;
      openRouter.clearDurableLessonForceRegenerationIntent(currentProjectId, section.id);
      ownsForceRegenerationIntent = false;
    };
    const abandonEarlyGeneration = () => {
      if (!ownsGenerationGate || !activeGeneration) return;
      state.finishGeneration(activeGeneration.projectId, activeGeneration.token);
      ownsGenerationGate = false;
    };

    // Sections with content navigate immediately — even if another generation
    // is running. The user can freely switch between ready lessons.
    const hasPersistedLessonRequest =
      currentProjectId !== null && openRouter.hasDurableLessonRequest(currentProjectId, section.id);
    let sublessonRecovery: DurableLessonRecovery | null = null;
    if (currentProjectId !== null && section.parentId !== undefined) {
      try {
        sublessonRecovery = await openRouter.resolveDurableSublessonRequestForSection(
          currentProjectId,
          section.parentId,
          section.id
        );
      } catch (error) {
        if (forceRegenerate || !section.content?.length || hasPersistedLessonRequest) {
          abandonForceRegenerationIntent();
          abandonEarlyGeneration();
          throw error;
        }
        pushNousDebugTrace('open-section:cached-recovery-lookup-failed', {
          errorMessage: getErrorMessage(error),
          projectId: currentProjectId,
          sectionId: section.id,
        });
      }
    }
    const hasPersistedSublessonRequest = Boolean(sublessonRecovery);
    if (
      !state.isOpenSectionRequestCurrent(openSectionRequestId) ||
      projectLibrary.getCurrentProjectId() !== currentProjectId
    ) {
      abandonForceRegenerationIntent();
      abandonEarlyGeneration();
      return 'ignored-busy';
    }
    if (
      !forceRegenerate &&
      section.content?.length &&
      !hasPersistedLessonRequest &&
      !hasPersistedSublessonRequest
    ) {
      if (
        domain.activeSectionId !== section.id &&
        state.getWorkflowState().loadSection.status === 'failed'
      ) {
        state.invalidateWorkflows(['loadSection']);
      }
      stopAudio(true);
      state.setScreenState(AppState.READING);
      domain.setActiveSectionId(section.id);
      void projectLibrary.patchCurrentProject({
        activeSectionId: section.id,
        state: AppState.READING,
      });
      if (currentProjectId) {
        void notifyCachedLessonOpened(currentProjectId, section.id).catch(error =>
          pushNousDebugTrace('open-section:visual-bank-notification-failed', {
            errorMessage: getErrorMessage(error),
            projectId: currentProjectId,
            sectionId: section.id,
          })
        );
      }
      return 'reused-cached';
    }

    if (isGenerationBlocked()) {
      abandonForceRegenerationIntent();
      abandonEarlyGeneration();
      return 'ignored-busy';
    }

    if (!activeGeneration) {
      const projectId = projectLibrary.getCurrentProjectId();
      const token = state.tryBeginGeneration(projectId, 'lesson');
      if (token === null) {
        abandonForceRegenerationIntent();
        return 'ignored-busy';
      }
      activeGeneration = { projectId, token };
      ownsGenerationGate = true;
    }

    state.setGeneratingSectionId(activeGeneration.projectId, activeGeneration.token, section.id);
    const beginLessonLoadWorkflow = () =>
      beginLessonWorkflow(
        'loadSection',
        t(forceRegenerate ? 'Rigenerazione lezione...' : 'Analisi contenuti...')
      );
    let requestId = beginLessonLoadWorkflow();
    stopAudio(true);
    state.setScreenState(AppState.READING);

    const projectId = activeGeneration.projectId;
    if (!projectId) {
      abandonForceRegenerationIntent();
      if (ownsGenerationGate) state.finishGeneration(projectId, activeGeneration.token);
      return 'ignored-busy';
    }
    const isGenerationCurrent = () => state.isGenerationCurrent(projectId, activeGeneration.token);
    const isGenerationWorkflowCurrent = () =>
      isGenerationCurrent() && state.isWorkflowCurrent('loadSection', requestId);
    const isOpenSectionNavigationCurrent = () =>
      state.isOpenSectionRequestCurrent(openSectionRequestId) &&
      projectLibrary.getCurrentProjectId() === projectId;
    const isGenerationViewCurrent = () =>
      state.getScreenState() === AppState.READING &&
      projectLibrary.getCurrentProjectId() === projectId &&
      domain.getDomainState().activeSectionId === section.id &&
      isGenerationWorkflowCurrent();

    const progressBridge = createGenerationProgressBridge({
      getProgress: () => state.getWorkflowState().loadSection.progress,
      setProgress: progress => state.setWorkflowProgress('loadSection', requestId, progress),
    });
    const progressObserver = openRouter.createGenerationProgressObserver({
      language: domain.getDomainState().userProfile?.language || 'Italiano',
      onUpdate: progressBridge.updateFromObserver,
      operation: 'lesson',
      subject: section.title,
    });
    state.setWorkflowMessage(
      'loadSection',
      requestId,
      t(forceRegenerate ? 'Rigenerazione lezione...' : 'Analisi contenuti...')
    );
    let didPersistGenerationTarget = false;
    state.setLessonGenerationReattachHandler(projectId, activeGeneration.token, () => {
      openSectionRequestId = state.beginOpenSectionRequest();
      if (!didPersistGenerationTarget) return false;
      if (
        state.isWorkflowCurrent('loadSection', requestId) &&
        state.getWorkflowState().loadSection.status === 'pending'
      ) {
        return true;
      }
      requestId = beginLessonLoadWorkflow();
      return true;
    });
    try {
      const persistedProject = await projectLibrary.patchCurrentProject(
        {
          activeSectionId: section.id,
          state: AppState.READING,
        },
        projectId
      );
      if (!persistedProject) {
        throw new Error(t('Non sono riuscito a salvare la lezione da generare. Riprova.'));
      }
      didPersistGenerationTarget = true;
      if (!isGenerationCurrent()) {
        abandonForceRegenerationIntent();
        return 'ignored-busy';
      }
      if (isOpenSectionNavigationCurrent()) domain.setActiveSectionId(section.id);
      const generation = openRouter.generateDurableLesson({
        forceRegenerate,
        onProgressStage: progressObserver.setStage,
        onWorkflowSnapshot: snapshot => {
          if (!isGenerationViewCurrent()) return;
          recordFeedbackWorkflowSnapshot({
            operation: 'load-section',
            projectId: snapshot.projectId,
            runId: snapshot.id,
            sectionId: snapshot.sectionId,
            status: snapshot.status,
          });
          progressBridge.updateFromWorkflow(snapshot);
        },
        ...(section.parentId
          ? { parentSectionId: section.parentId, recovery: sublessonRecovery }
          : {}),
        projectId,
        sectionId: section.id,
      });
      ownsForceRegenerationIntent = false;
      const result = await generation;
      if (!isGenerationCurrent()) return 'ignored-busy';

      if (
        typeof result.projectRevision === 'number' &&
        !(await projectLibrary.applyPersistedProjectRevision({
          projectId,
          revision: result.projectRevision,
        }))
      ) {
        if (!isGenerationCurrent()) return 'ignored-busy';
        await progressObserver.finish();
        progressObserver.complete();
        if (isGenerationWorkflowCurrent()) {
          if (isGenerationViewCurrent()) state.succeedWorkflow('loadSection', requestId);
          else state.invalidateWorkflows(['loadSection']);
        }
        return 'loaded';
      }
      if (!isGenerationCurrent()) return 'ignored-busy';

      if (projectLibrary.getCurrentProjectId() === projectId) {
        domain.updateSection(section.id, currentSection => ({
          ...currentSection,
          content: result.content,
          contentBlocks: result.contentBlocks,
          generationWarnings: result.warnings,
          generatedVisuals: result.generatedVisuals,
          imageRefs: result.imageRefs,
          learningAids: result.learningAids,
          quiz: result.quiz,
          visualPlanningDecision: result.visualPlanningDecision,
        }));
        if (result.researchDossier) domain.setResearchLessonDossier(result.researchDossier);
        if (result.documentAssets !== undefined) domain.setDocumentAssets(result.documentAssets);
      }
      await progressObserver.finish();
      progressObserver.complete();
      if (isGenerationWorkflowCurrent()) {
        if (isGenerationViewCurrent()) state.succeedWorkflow('loadSection', requestId);
        else state.invalidateWorkflows(['loadSection']);
      }
      return 'loaded';
    } catch (error) {
      abandonForceRegenerationIntent();
      if (!isGenerationCurrent()) return 'ignored-busy';
      if (error instanceof LessonSourceUnavailableError) {
        state.setProjectMissingSource(projectId, true);
      }
      const shouldReportToCurrentView = didPersistGenerationTarget
        ? isGenerationViewCurrent()
        : isOpenSectionNavigationCurrent() && isGenerationWorkflowCurrent();
      if (isGenerationWorkflowCurrent()) {
        if (shouldReportToCurrentView && isGenerationViewCurrent()) {
          state.failWorkflow(
            'loadSection',
            requestId,
            error instanceof LessonSourceUnavailableError
              ? t(LESSON_SOURCE_UNAVAILABLE_MESSAGE)
              : getErrorMessage(error)
          );
          // Recording a current lesson failure transfers display ownership to the reader.
          return error instanceof LessonSourceUnavailableError
            ? 'blocked-missing-source'
            : 'failed';
        } else {
          state.invalidateWorkflows(['loadSection']);
        }
      }
      if (!shouldReportToCurrentView) return 'ignored-busy';
      throw error;
    } finally {
      progressObserver.dispose();
      if (ownsGenerationGate) state.finishGeneration(projectId, activeGeneration.token);
    }
  }

  async function openSection(
    section: LessonNode,
    options: OpenSectionOptions = {}
  ): Promise<OpenSectionOutcome> {
    return openSectionWithGenerationGate(section, options);
  }

  async function regenerateActiveSection(): Promise<OpenSectionOutcome> {
    if (!domain.activeSection || !domain.learningPlan) {
      return 'ignored-busy';
    }
    return openSection(domain.activeSection, {
      forceRegenerate: true,
    });
  }

  async function createLessonFromSelection(
    args: SublessonFocus
  ): Promise<{ errorMessage?: string; outcome: CreateLessonOutcome }> {
    if (!domain.learningPlan || !domain.activeSectionId) {
      return {
        outcome: 'failed',
        errorMessage:
          'La lezione attiva non è disponibile. Riprova dopo aver aperto una sezione del percorso.',
      };
    }

    const parentNode = findPathNodeById(domain.learningPlan.modules, domain.activeSectionId);
    const parentSection = parentNode?.kind === 'lesson' ? parentNode : null;
    if (!parentSection) {
      return {
        outcome: 'failed',
        errorMessage:
          'Non riesco a trovare la lezione corrente nel piano. Ricarica il progetto e riprova.',
      };
    }

    return runSublessonGeneration({ focus: args, kind: 'new', parentSection });
  }

  async function resumeRetainedSublesson(
    parentSection: LessonNode
  ): Promise<{ errorMessage?: string; outcome: CreateLessonOutcome }> {
    return runSublessonGeneration({ kind: 'recovery', parentSection });
  }

  async function runSublessonGeneration(
    start: SublessonGenerationStart
  ): Promise<{ errorMessage?: string; outcome: CreateLessonOutcome }> {
    const { parentSection } = start;

    const projectId = projectLibrary.getCurrentProjectId();
    if (!projectId) {
      return {
        outcome: 'failed',
        errorMessage: 'Il progetto corrente non è disponibile. Ricaricalo e riprova.',
      };
    }
    if (
      start.kind === 'recovery' &&
      state.reattachSublessonGeneration(projectId, parentSection.id)
    ) {
      return { outcome: 'ignored-busy' };
    }

    const workflowState = state.getWorkflowState();
    if (
      workflowState.createLesson.status === 'pending' ||
      workflowState.generateExercise.status === 'pending' ||
      workflowState.loadSection.status === 'pending'
    ) {
      return {
        outcome: 'failed',
        errorMessage: t('Rigenerazione in corso'),
      };
    }
    const generationToken = state.tryBeginGeneration(projectId, 'lesson');
    if (generationToken === null) {
      return {
        outcome: 'failed',
        errorMessage: t('Rigenerazione in corso'),
      };
    }
    const activeGeneration = { projectId, token: generationToken };

    let requestId = beginSublessonWorkflow();
    state.setLessonGenerationReattachHandler(
      projectId,
      generationToken,
      () => {
        const isWorkflowStillPending =
          state.isWorkflowCurrent('createLesson', requestId) &&
          state.getWorkflowState().createLesson.status === 'pending';
        if (!isWorkflowStillPending) {
          requestId = beginSublessonWorkflow();
        }
        return true;
      },
      parentSection.id
    );
    const isGenerationCurrent = () => state.isGenerationCurrent(projectId, generationToken);
    const isGenerationWorkflowCurrent = () =>
      isGenerationCurrent() && state.isWorkflowCurrent('createLesson', requestId);
    let generatedSectionId: string | null = null;
    const isGenerationViewCurrent = () => {
      const activeSectionId = domain.getDomainState().activeSectionId;
      return (
        projectLibrary.getCurrentProjectId() === projectId &&
        (activeSectionId === parentSection.id || activeSectionId === generatedSectionId) &&
        isGenerationWorkflowCurrent()
      );
    };
    const progressBridge = createGenerationProgressBridge({
      getProgress: () => state.getWorkflowState().createLesson.progress,
      setProgress: progress => state.setWorkflowProgress('createLesson', requestId, progress),
    });
    const progressObserver = openRouter.createGenerationProgressObserver({
      language: domain.userProfile?.language || 'Italiano',
      onUpdate: progressBridge.updateFromObserver,
      operation: 'lesson',
      subject: parentSection.title,
    });

    const onWorkflowSnapshot = (snapshot: LessonWorkflowSnapshot) => {
      if (!isGenerationCurrent()) return;
      generatedSectionId = snapshot.sectionId;
      state.setGeneratingSectionId(projectId, generationToken, snapshot.sectionId);
      if (!isGenerationViewCurrent()) return;
      recordFeedbackWorkflowSnapshot({
        operation: 'create-lesson',
        projectId: snapshot.projectId,
        runId: snapshot.id,
        sectionId: snapshot.sectionId,
        status: snapshot.status,
      });
      progressBridge.updateFromWorkflow(snapshot);
    };

    const generateSublessonResult = async (): Promise<DurableLessonResult | null> => {
      if (start.kind === 'new') {
        const persistedProject = await projectLibrary.patchCurrentProject(
          { activeSectionId: parentSection.id, state: AppState.READING },
          projectId
        );
        if (!persistedProject) {
          throw new Error(t('Non sono riuscito a salvare la lezione da generare. Riprova.'));
        }
        if (!isGenerationCurrent()) return null;
        return openRouter.generateDurableSublesson({
          annotationNote: start.focus.annotationNote,
          contextAfter: start.focus.contextAfter,
          contextBefore: start.focus.contextBefore,
          instructions: start.focus.instructions,
          onProgressStage: progressObserver.setStage,
          onWorkflowSnapshot,
          parentSectionId: parentSection.id,
          projectId,
          selectedText: start.focus.selectedText,
        });
      }

      const recovery = await openRouter.resolveDurableSublessonRequestForParent(
        projectId,
        parentSection.id
      );
      if (!isGenerationCurrent()) return null;
      if (!recovery) {
        if (isGenerationWorkflowCurrent()) state.invalidateWorkflows(['createLesson']);
        return null;
      }
      generatedSectionId = recovery.job.sectionId;
      state.setGeneratingSectionId(projectId, generationToken, recovery.job.sectionId);
      return openRouter.generateDurableLesson({
        onProgressStage: progressObserver.setStage,
        onWorkflowSnapshot,
        parentSectionId: parentSection.id,
        projectId,
        recovery,
        sectionId: recovery.job.sectionId,
      });
    };

    const preserveVisibleSection = (
      activeSectionBeforeApply: string | null,
      shouldPreserveVisibleSection: boolean
    ) => {
      if (
        !shouldPreserveVisibleSection ||
        activeSectionBeforeApply === null ||
        projectLibrary.getCurrentProjectId() !== projectId ||
        domain.getDomainState().activeSectionId === activeSectionBeforeApply
      ) {
        return;
      }
      domain.setActiveSectionId(activeSectionBeforeApply);
      void projectLibrary.patchCurrentProject(
        { activeSectionId: activeSectionBeforeApply, state: AppState.READING },
        projectId
      );
    };

    const hydrateStoredSublesson = async (
      result: DurableLessonResult,
      projectRevision: number
    ): Promise<boolean> => {
      const persisted = await projectLibrary.loadStoredProjectWithRevision(projectId);
      if (!isGenerationCurrent() || !isGenerationViewCurrent()) return false;
      if (!persisted || persisted.revision < projectRevision) {
        throw new Error('La nuova lezione è stata generata, ma non è stato possibile caricarla.');
      }
      const createdSection = findPathNodeById(
        persisted.snapshot.learningPlan?.modules,
        result.sectionId
      );
      if (createdSection?.kind !== 'lesson') {
        throw new Error('La nuova lezione è stata generata, ma non è stato possibile caricarla.');
      }
      domain.hydrateSnapshot(persisted.snapshot);
      projectLibrary.completeProjectHydration(persisted);
      return true;
    };

    const openGeneratedSublesson = (sectionId: string) => {
      if (projectLibrary.getCurrentProjectId() !== projectId) return;
      if (domain.activeSectionId === sectionId) return;
      stopAudio(true);
      domain.setActiveSectionId(sectionId);
      void projectLibrary.patchCurrentProject(
        { activeSectionId: sectionId, state: AppState.READING },
        projectId
      );
    };

    const applySublessonResult = async (
      result: DurableLessonResult,
      projectRevision: number
    ): Promise<{ outcome: CreateLessonOutcome }> => {
      const activeSectionBeforeApply = domain.getDomainState().activeSectionId;
      const shouldPreserveVisibleSection =
        activeSectionBeforeApply !== null &&
        activeSectionBeforeApply !== parentSection.id &&
        activeSectionBeforeApply !== generatedSectionId;
      const applied = await projectLibrary.applyPersistedProjectRevision({
        projectId,
        revision: projectRevision,
      });
      if (!isGenerationCurrent()) return { outcome: 'ignored-busy' };
      preserveVisibleSection(activeSectionBeforeApply, shouldPreserveVisibleSection);
      if (!isGenerationViewCurrent()) {
        if (isGenerationWorkflowCurrent()) state.invalidateWorkflows(['createLesson']);
        return { outcome: 'ignored-busy' };
      }
      const hydratedSection = findPathNodeById(
        domain.getDomainState().learningPlan?.modules,
        result.sectionId
      );
      if (
        !applied &&
        hydratedSection?.kind !== 'lesson' &&
        !(await hydrateStoredSublesson(result, projectRevision))
      ) {
        return { outcome: 'ignored-busy' };
      }
      openGeneratedSublesson(result.sectionId);
      await progressObserver.finish();
      progressObserver.complete();
      if (isGenerationWorkflowCurrent()) {
        if (isGenerationViewCurrent()) state.succeedWorkflow('createLesson', requestId);
        else state.invalidateWorkflows(['createLesson']);
      }
      return { outcome: 'created' };
    };

    const settleSublessonFailure = (
      error: unknown
    ): { errorMessage?: string; outcome: CreateLessonOutcome } => {
      if (!isGenerationCurrent()) return { outcome: 'ignored-busy' };
      if (error instanceof LessonSourceUnavailableError) {
        state.setProjectMissingSource(projectId, true);
      }
      const shouldReportToCurrentView = isGenerationViewCurrent();
      const errorMessage =
        error instanceof LessonSourceUnavailableError
          ? t(LESSON_SOURCE_UNAVAILABLE_MESSAGE)
          : getErrorMessage(error);
      if (isGenerationWorkflowCurrent()) {
        if (shouldReportToCurrentView) state.failWorkflow('createLesson', requestId, errorMessage);
        else state.invalidateWorkflows(['createLesson']);
      }
      if (!shouldReportToCurrentView) return { outcome: 'ignored-busy' };
      return {
        outcome:
          error instanceof LessonSourceUnavailableError ? 'blocked-missing-source' : 'failed',
        errorMessage,
      };
    };

    try {
      const result = await generateSublessonResult();
      if (!result || !isGenerationCurrent()) return { outcome: 'ignored-busy' };
      generatedSectionId = result.sectionId;
      const projectRevision = result.projectRevision;
      if (typeof projectRevision !== 'number') {
        throw new TypeError(
          'La nuova lezione è stata generata, ma non è stato possibile caricarla.'
        );
      }
      return await applySublessonResult(result, projectRevision);
    } catch (error) {
      return settleSublessonFailure(error);
    } finally {
      progressObserver.dispose();
      state.finishGeneration(activeGeneration.projectId, activeGeneration.token);
    }
  }

  async function completeActiveSection(): Promise<CompleteSectionOutcome> {
    if (!domain.learningPlan || !domain.activeSectionId) {
      return 'noop';
    }

    const requestId = state.beginWorkflow('completeSection', t('Salvataggio progresso...'));

    try {
      const updatedModules = domain.learningPlan.modules.map(module => ({
        ...module,
        children: module.children.map(child =>
          child.kind === 'lesson' && child.id === domain.activeSectionId
            ? { ...child, isCompleted: true }
            : child
        ),
      }));
      const updatedPlan = { ...domain.learningPlan, modules: updatedModules };
      domain.setLearningPlan(updatedPlan);

      // Optimistic: fire patch in background, don't await
      void projectLibrary.patchCurrentProject({
        learningPlan: updatedPlan,
        activeSectionId: domain.activeSectionId,
        state: AppState.READING,
      });
      const nextLesson = getNextLesson(updatedPlan);
      if (nextLesson) {
        state.succeedWorkflow('completeSection', requestId);
        await openSection(nextLesson, { allowWhileBlocking: true });
        return 'opened-next';
      }

      state.succeedWorkflow('completeSection', requestId);
      return 'journey-complete';
    } catch (error) {
      state.failWorkflow('completeSection', requestId, getErrorMessage(error));
      throw error;
    }
  }

  async function advanceActiveSection(): Promise<AdvanceSectionOutcome> {
    if (!domain.learningPlan || !domain.activeSectionId) {
      return 'noop';
    }

    const nextLesson = getNextLesson(domain.learningPlan);
    if (!nextLesson) {
      return 'journey-complete';
    }

    await openSection(nextLesson, { allowWhileBlocking: true });
    return 'opened-next';
  }

  async function goToLibrary(): Promise<void> {
    releaseDocumentText(projectLibrary.getCurrentProjectId());
    stopAudio(true);
    state.invalidateOpenSectionRequests();
    state.invalidateWorkflows(READING_WORKFLOWS_TO_CANCEL_ON_LIBRARY_RETURN);
    state.resetSessionState();
    state.setScreenState(AppState.LIBRARY);
  }

  return {
    advanceActiveSection,
    completeActiveSection,
    createLessonFromSelection,
    goToLibrary,
    attachExerciseFiles,
    evaluateApplicationExercise,
    openExercise,
    openSection,
    repairApplicationExercises,
    resumeRetainedSublesson,
    regenerateActiveSection,
    updateApplicationExercise,
  };
};
