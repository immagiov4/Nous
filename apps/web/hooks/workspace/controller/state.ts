import type { SourcePreparationProgress } from '@shared/source/sourcePreparation';
import { useEffect, useReducer, useRef, useState } from 'react';
import type { DiagnosticAdapter } from '../../../components/library/diagnostic/diagnosticFlow.ts';
import { pushNousDebugTrace } from '../../../services/core/debugTrace.ts';
import {
  applyWorkflowEvent,
  createWorkspaceWorkflowState,
  invalidateWorkspaceWorkflows,
  type WorkspaceWorkflowEvent,
  type WorkspaceWorkflowState,
} from '../../../services/workspace/workflow.ts';
import { AppState, type Message, type UserProfile } from '../../../types.ts';
import type { WorkspaceControllerStateAdapter, WorkspaceGenerationKind } from './types.ts';

export const useWorkspaceControllerState = () => {
  const [screenState, setScreenStateValue] = useState<AppState>(AppState.LIBRARY);
  const [assessmentMessages, setAssessmentMessages] = useState<Message[]>([]);
  const [courseProposal, setCourseProposal] = useState<UserProfile | null>(null);
  const [supportsCoursePreferences, setSupportsCoursePreferences] = useState(false);
  const [diagnosticAdapter, setDiagnosticAdapter] = useState<DiagnosticAdapter | undefined>();
  const [openingProjectId, setOpeningProjectId] = useState<string | null>(null);
  const openingProjectIdRef = useRef<string | null>(null);
  const [workflowState, setWorkflowState] = useState<WorkspaceWorkflowState>(
    createWorkspaceWorkflowState
  );
  const [missingSourceProjects, setMissingSourceProjects] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [, commitGenerationChange] = useReducer(currentRevision => currentRevision + 1, 0);

  const assessmentMessagesRef = useRef(assessmentMessages);
  const courseProposalRef = useRef(courseProposal);
  const generationByProjectRef = useRef(
    new Map<
      string | null,
      {
        kind: WorkspaceGenerationKind;
        onReattach?: () => boolean;
        parentSectionId?: string;
        sectionId: string | null;
        token: number;
      }
    >()
  );
  const nextGenerationTokenRef = useRef(0);
  const nextOpenSectionRequestIdRef = useRef(0);
  const workflowStateRef = useRef(workflowState);
  const screenStateRef = useRef(screenState);

  useEffect(() => {
    assessmentMessagesRef.current = assessmentMessages;
  }, [assessmentMessages]);

  useEffect(() => {
    courseProposalRef.current = courseProposal;
  }, [courseProposal]);

  useEffect(() => {
    workflowStateRef.current = workflowState;
  }, [workflowState]);

  const commitWorkflowState = (nextState: WorkspaceWorkflowState) => {
    workflowStateRef.current = nextState;
    setWorkflowState(nextState);
  };

  const dispatchWorkflowEvent = (event: WorkspaceWorkflowEvent) => {
    const currentState = workflowStateRef.current;
    const nextState = applyWorkflowEvent(currentState, event);
    if (nextState === currentState) return false;
    commitWorkflowState(nextState);
    return true;
  };

  const setScreenState = (nextScreenState: AppState) => {
    screenStateRef.current = nextScreenState;
    setScreenStateValue(nextScreenState);
  };

  return {
    assessmentMessages,
    courseProposal,
    supportsCoursePreferences,
    diagnosticAdapter,
    openingProjectId,
    screenState,
    stateAdapter: {
      setDiagnosticAdapter,
      setSupportsCoursePreferences,
      beginOpenSectionRequest: () => {
        nextOpenSectionRequestIdRef.current += 1;
        return nextOpenSectionRequestIdRef.current;
      },
      beginWorkflow: (workflowId, message?: string) => {
        dispatchWorkflowEvent({ type: 'begin', workflowId, message });
        const { requestId } = workflowStateRef.current[workflowId];
        pushNousDebugTrace('workflow:begin', { message, requestId, workflowId });
        return requestId;
      },
      failWorkflow: (workflowId, requestId, errorMessage) => {
        if (dispatchWorkflowEvent({ type: 'fail', workflowId, requestId, error: errorMessage })) {
          pushNousDebugTrace('workflow:fail', { errorMessage, requestId, workflowId });
        }
      },
      finishGeneration: (projectId, token) => {
        const activeGeneration = generationByProjectRef.current.get(projectId);
        if (activeGeneration?.token !== token) {
          return;
        }

        generationByProjectRef.current.delete(projectId);
        commitGenerationChange();
      },
      getAssessmentMessages: () => assessmentMessagesRef.current,
      getCourseProposal: () => courseProposalRef.current,
      getGeneratingSectionId: projectId =>
        generationByProjectRef.current.get(projectId)?.sectionId ?? null,
      hasMissingSource: projectId => projectId !== null && missingSourceProjects.has(projectId),
      getOpeningProjectId: () => openingProjectIdRef.current,
      getScreenState: () => screenStateRef.current,
      getWorkflowState: () => workflowStateRef.current,
      invalidateGeneration: projectId => {
        if (!generationByProjectRef.current.delete(projectId)) return;
        commitGenerationChange();
      },
      invalidateOpenSectionRequests: () => {
        nextOpenSectionRequestIdRef.current += 1;
      },
      invalidateWorkflows: workflowIds => {
        const nextState = invalidateWorkspaceWorkflows(workflowStateRef.current, workflowIds);
        commitWorkflowState(nextState);
      },
      isGenerationActive: projectId => generationByProjectRef.current.has(projectId),
      isGenerationCurrent: (projectId, token) =>
        generationByProjectRef.current.get(projectId)?.token === token,
      isLessonGenerationActive: projectId =>
        generationByProjectRef.current.get(projectId)?.kind === 'lesson',
      isOpenSectionRequestCurrent: requestId => nextOpenSectionRequestIdRef.current === requestId,
      isWorkflowCurrent: (workflowId, requestId) =>
        workflowStateRef.current[workflowId].requestId === requestId,
      reattachLessonGeneration: (projectId, sectionId) => {
        const activeGeneration = generationByProjectRef.current.get(projectId);
        if (
          activeGeneration?.kind !== 'lesson' ||
          activeGeneration.sectionId !== sectionId ||
          !activeGeneration.onReattach
        ) {
          return false;
        }

        return activeGeneration.onReattach();
      },
      reattachSublessonGeneration: (projectId, parentSectionId) => {
        const activeGeneration = generationByProjectRef.current.get(projectId);
        if (
          activeGeneration?.kind !== 'lesson' ||
          activeGeneration.parentSectionId !== parentSectionId ||
          !activeGeneration.onReattach
        ) {
          return false;
        }

        return activeGeneration.onReattach();
      },
      resetSessionState: () => {
        setSupportsCoursePreferences(false);
        setAssessmentMessages([]);
        assessmentMessagesRef.current = [];
        setCourseProposal(null);
        setDiagnosticAdapter(undefined);
        courseProposalRef.current = null;
        openingProjectIdRef.current = null;
        setOpeningProjectId(null);
      },
      setAssessmentMessages: nextMessages => {
        setAssessmentMessages(currentMessages => {
          const resolvedMessages =
            typeof nextMessages === 'function' ? nextMessages(currentMessages) : nextMessages;
          assessmentMessagesRef.current = resolvedMessages;
          return resolvedMessages;
        });
      },
      setCourseProposal: proposal => {
        courseProposalRef.current = proposal;
        setCourseProposal(proposal);
      },
      setGeneratingSectionId: (projectId, token, sectionId) => {
        const activeGeneration = generationByProjectRef.current.get(projectId);
        if (activeGeneration?.token !== token || activeGeneration.sectionId === sectionId) {
          return;
        }

        generationByProjectRef.current.set(projectId, {
          ...activeGeneration,
          sectionId,
        });
        commitGenerationChange();
      },
      setLessonGenerationReattachHandler: (
        projectId,
        token,
        onReattach,
        parentSectionId = undefined
      ) => {
        const activeGeneration = generationByProjectRef.current.get(projectId);
        if (activeGeneration?.kind !== 'lesson' || activeGeneration.token !== token) {
          return;
        }

        generationByProjectRef.current.set(projectId, {
          ...activeGeneration,
          onReattach,
          parentSectionId,
        });
      },
      setOpeningProjectId: (projectId: string | null) => {
        openingProjectIdRef.current = projectId;
        setOpeningProjectId(projectId);
      },
      setProjectMissingSource: (projectId, missing) => {
        setMissingSourceProjects(currentProjects => {
          if (currentProjects.has(projectId) === missing) return currentProjects;

          const nextProjects = new Set(currentProjects);
          if (missing) nextProjects.add(projectId);
          else nextProjects.delete(projectId);
          return nextProjects;
        });
      },
      setScreenState,
      setWorkflowMessage: (
        workflowId,
        requestId,
        message,
        sourcePreparation?: SourcePreparationProgress
      ) => {
        if (
          dispatchWorkflowEvent({
            type: 'message',
            workflowId,
            requestId,
            message,
            sourcePreparation,
          })
        ) {
          pushNousDebugTrace('workflow:message', { message, requestId, workflowId });
        }
      },
      setWorkflowReasoning: (workflowId, requestId, reasoning) => {
        dispatchWorkflowEvent({ type: 'reasoning', workflowId, requestId, reasoning });
      },
      setWorkflowProgress: (workflowId, requestId, progress) => {
        dispatchWorkflowEvent({ type: 'progress', workflowId, requestId, progress });
      },
      succeedWorkflow: (workflowId, requestId, message?: string) => {
        if (dispatchWorkflowEvent({ type: 'succeed', workflowId, requestId, message })) {
          pushNousDebugTrace('workflow:succeed', { message, requestId, workflowId });
        }
      },
      tryBeginGeneration: (projectId, kind) => {
        if (generationByProjectRef.current.has(projectId)) {
          return null;
        }

        const token = nextGenerationTokenRef.current + 1;
        nextGenerationTokenRef.current = token;
        generationByProjectRef.current.set(projectId, { kind, sectionId: null, token });
        commitGenerationChange();
        return token;
      },
    } satisfies WorkspaceControllerStateAdapter,
    missingSourceProjects,
    workflowState,
  };
};
