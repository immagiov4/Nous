import type { SourcePreparationProgress } from '@shared/source/sourcePreparation';
import type { GenerationProgressSnapshot } from '../openrouter/course/generationProgress.ts';

export const WORKSPACE_WORKFLOW_IDS = [
  'openProject',
  'attachSource',
  'importProject',
  'assessment',
  'generatePlan',
  'generateExercise',
  'evaluateExercise',
  'loadSection',
  'createLesson',
  'completeSection',
] as const;

export type WorkspaceWorkflowId = (typeof WORKSPACE_WORKFLOW_IDS)[number];
export type AsyncWorkflowStatus = 'idle' | 'pending' | 'succeeded' | 'failed';

export interface WorkflowEntry {
  status: AsyncWorkflowStatus;
  message?: string;
  reasoning?: string;
  progress?: GenerationProgressSnapshot;
  sourcePreparation?: SourcePreparationProgress;
  error?: string;
  requestId: number;
}

export type WorkspaceWorkflowState = Record<WorkspaceWorkflowId, WorkflowEntry>;

export type WorkspaceWorkflowEvent = { workflowId: WorkspaceWorkflowId } & (
  | { type: 'begin'; message?: string }
  | ({ requestId: number } & (
      | { type: 'fail'; error: string }
      | { type: 'succeed'; message?: string }
      | { type: 'message'; message: string; sourcePreparation?: SourcePreparationProgress }
      | { type: 'reasoning'; reasoning: string }
      | { type: 'progress'; progress: GenerationProgressSnapshot }
    ))
);

const createIdleWorkflowEntry = (): WorkflowEntry => ({
  status: 'idle',
  requestId: 0,
});

export const createWorkspaceWorkflowState = (): WorkspaceWorkflowState =>
  Object.fromEntries(
    WORKSPACE_WORKFLOW_IDS.map(workflowId => [workflowId, createIdleWorkflowEntry()])
  ) as WorkspaceWorkflowState;

const clearedTransientFeedback = {
  reasoning: undefined,
  progress: undefined,
  sourcePreparation: undefined,
};

const transitionWorkflowEntry = (
  entry: WorkflowEntry,
  event: WorkspaceWorkflowEvent
): WorkflowEntry => {
  if (event.type !== 'begin' && event.requestId !== entry.requestId) return entry;

  switch (event.type) {
    case 'begin':
      return {
        ...clearedTransientFeedback,
        status: 'pending',
        requestId: entry.requestId + 1,
        message: event.message,
        error: undefined,
      };
    case 'fail':
      return {
        ...entry,
        ...clearedTransientFeedback,
        status: 'failed',
        message: undefined,
        error: event.error,
      };
    case 'succeed':
      return {
        ...entry,
        ...clearedTransientFeedback,
        status: 'succeeded',
        message: event.message,
        error: undefined,
      };
    case 'message':
      if (event.sourcePreparation && entry.status !== 'pending') return entry;
      return { ...entry, message: event.message, sourcePreparation: event.sourcePreparation };
    case 'reasoning':
      return { ...entry, reasoning: event.reasoning };
    case 'progress':
      if (entry.status !== 'pending') return entry;
      return { ...entry, progress: event.progress };
  }
};

/** Apply an event, retaining the current state when its request no longer owns the workflow. */
export const applyWorkflowEvent = (
  state: WorkspaceWorkflowState,
  event: WorkspaceWorkflowEvent
): WorkspaceWorkflowState => {
  const entry = state[event.workflowId];
  const nextEntry = transitionWorkflowEntry(entry, event);
  return nextEntry === entry ? state : { ...state, [event.workflowId]: nextEntry };
};

export const invalidateWorkspaceWorkflows = (
  workflowState: WorkspaceWorkflowState,
  workflowIds: WorkspaceWorkflowId[]
): WorkspaceWorkflowState => {
  if (workflowIds.length === 0) {
    return workflowState;
  }

  const workflowIdSet = new Set(workflowIds);

  return Object.fromEntries(
    WORKSPACE_WORKFLOW_IDS.map(workflowId => {
      if (!workflowIdSet.has(workflowId)) {
        return [workflowId, workflowState[workflowId]];
      }

      return [
        workflowId,
        {
          status: 'idle' as const,
          requestId: workflowState[workflowId].requestId + 1,
        },
      ];
    })
  ) as WorkspaceWorkflowState;
};

const WORKFLOW_POLICY: readonly {
  workflowId: WorkspaceWorkflowId;
  blocksNavigation: boolean;
  showsProgress?: boolean;
}[] = [
  { workflowId: 'generatePlan', blocksNavigation: true, showsProgress: true },
  { workflowId: 'loadSection', blocksNavigation: false, showsProgress: true },
  { workflowId: 'assessment', blocksNavigation: true },
  { workflowId: 'openProject', blocksNavigation: true },
  { workflowId: 'attachSource', blocksNavigation: true },
  { workflowId: 'importProject', blocksNavigation: true },
  { workflowId: 'completeSection', blocksNavigation: true },
];

export const selectIsBlocking = (workflowState: WorkspaceWorkflowState): boolean =>
  WORKFLOW_POLICY.some(
    ({ workflowId, blocksNavigation }) =>
      blocksNavigation && workflowState[workflowId].status === 'pending'
  );

const selectPendingFeedback = <Field extends 'message' | 'reasoning' | 'progress'>(
  workflowState: WorkspaceWorkflowState,
  field: Field
): WorkflowEntry[Field] | undefined => {
  for (const { workflowId, showsProgress } of WORKFLOW_POLICY) {
    if (field === 'progress' && !showsProgress) continue;
    const workflow = workflowState[workflowId];
    if (workflow.status === 'pending' && workflow[field]) return workflow[field];
  }
  return undefined;
};

export const selectBlockingMessage = (workflowState: WorkspaceWorkflowState) =>
  selectPendingFeedback(workflowState, 'message');

export const selectBlockingReasoning = (workflowState: WorkspaceWorkflowState) =>
  selectPendingFeedback(workflowState, 'reasoning');

export const selectBlockingProgress = (workflowState: WorkspaceWorkflowState) =>
  selectPendingFeedback(workflowState, 'progress');

export const selectIsContextBusy = (workflowState: WorkspaceWorkflowState): boolean =>
  workflowState.createLesson.status === 'pending';
