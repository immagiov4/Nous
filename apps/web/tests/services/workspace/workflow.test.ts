import { expect, test } from 'vitest';
import {
  applyWorkflowEvent,
  createWorkspaceWorkflowState,
  invalidateWorkspaceWorkflows,
  selectBlockingMessage,
  selectBlockingProgress,
  selectBlockingReasoning,
  selectIsBlocking,
  WORKSPACE_WORKFLOW_IDS,
  type WorkflowEntry,
  type WorkspaceWorkflowEvent,
} from '../../../services/workspace/workflow.ts';

const progress: NonNullable<WorkflowEntry['progress']> = {
  operation: 'lesson',
  sections: ['First lesson'],
  stage: 'drafting',
  startedAt: 0,
  stepOffset: 0,
  subject: 'History',
};

const sourcePreparation = { step: 'extraction', completed: 0, total: 1 } as const;

test.each([
  'after replacement',
  'after invalidation',
] as const)('ignores all updates from the old workflow request %s', scenario => {
  const workflowId = 'assessment';
  const first = applyWorkflowEvent(createWorkspaceWorkflowState(), {
    type: 'begin',
    workflowId,
  });
  const current =
    scenario === 'after replacement'
      ? applyWorkflowEvent(first, { type: 'begin', workflowId, message: 'New request' })
      : invalidateWorkspaceWorkflows(first, [workflowId]);
  const oldRequest = { workflowId, requestId: first[workflowId].requestId } as const;
  const lateEvents: WorkspaceWorkflowEvent[] = [
    { ...oldRequest, type: 'message', message: 'Old message', sourcePreparation },
    { ...oldRequest, type: 'reasoning', reasoning: 'Old reasoning' },
    { ...oldRequest, type: 'progress', progress },
    { ...oldRequest, type: 'fail', error: 'Old error' },
    { ...oldRequest, type: 'succeed', message: 'Old result' },
  ];

  for (const event of lateEvents) {
    expect(applyWorkflowEvent(current, event), event.type).toBe(current);
  }
});

test.each([
  'succeed',
  'fail',
] as const)('publishes live updates and clears transient feedback on %s', type => {
  const workflowId = 'generatePlan';
  const started = applyWorkflowEvent(createWorkspaceWorkflowState(), { type: 'begin', workflowId });
  const request = { workflowId, requestId: started[workflowId].requestId } as const;
  const withMessage = applyWorkflowEvent(started, {
    ...request,
    type: 'message',
    message: 'Preparing',
    sourcePreparation,
  });
  const withReasoning = applyWorkflowEvent(withMessage, {
    ...request,
    type: 'reasoning',
    reasoning: 'Planning',
  });
  const running = applyWorkflowEvent(withReasoning, { ...request, type: 'progress', progress });
  expect(running[workflowId]).toMatchObject({
    status: 'pending',
    message: 'Preparing',
    sourcePreparation,
    reasoning: 'Planning',
    progress,
  });

  const finished = applyWorkflowEvent(
    running,
    type === 'succeed'
      ? { ...request, type, message: 'Ready' }
      : { ...request, type, error: 'Failed to prepare' }
  );
  expect(finished[workflowId]).toEqual({
    requestId: request.requestId,
    status: type === 'succeed' ? 'succeeded' : 'failed',
    message: type === 'succeed' ? 'Ready' : undefined,
    error: type === 'fail' ? 'Failed to prepare' : undefined,
    reasoning: undefined,
    progress: undefined,
    sourcePreparation: undefined,
  });
  expect(applyWorkflowEvent(finished, { ...request, type: 'progress', progress })).toBe(finished);
  expect(
    applyWorkflowEvent(finished, {
      ...request,
      type: 'message',
      message: 'Late',
      sourcePreparation,
    })
  ).toBe(finished);
  const restarted = applyWorkflowEvent(finished, { type: 'begin', workflowId });
  expect(restarted[workflowId]).toEqual({ requestId: request.requestId + 1, status: 'pending' });
});

test('lesson loading reports feedback while leaving navigation available', () => {
  const state = createWorkspaceWorkflowState();
  for (const workflowId of WORKSPACE_WORKFLOW_IDS) {
    const pending = {
      ...state,
      [workflowId]: {
        requestId: 1,
        status: 'pending',
        message: 'Loading',
        reasoning: 'Working',
        progress,
      },
    };
    const blocks = [
      'openProject',
      'attachSource',
      'importProject',
      'assessment',
      'generatePlan',
      'completeSection',
    ].includes(workflowId);
    const showsFeedback = blocks || workflowId === 'loadSection';
    expect(selectIsBlocking(pending), workflowId).toBe(blocks);
    expect(selectBlockingMessage(pending), workflowId).toBe(showsFeedback ? 'Loading' : undefined);
    expect(selectBlockingReasoning(pending), workflowId).toBe(
      showsFeedback ? 'Working' : undefined
    );
    expect(selectBlockingProgress(pending), workflowId).toBe(
      workflowId === 'generatePlan' || workflowId === 'loadSection' ? progress : undefined
    );
  }
});

test('feedback follows workflow priority and skips settled or missing feedback', () => {
  const state = createWorkspaceWorkflowState();
  for (const workflowId of WORKSPACE_WORKFLOW_IDS) {
    state[workflowId] = {
      requestId: 1,
      status: 'pending',
      message: workflowId,
      reasoning: workflowId,
      progress: { ...progress, subject: workflowId },
    };
  }
  expect(selectBlockingProgress(state)?.subject).toBe('generatePlan');
  state.generatePlan.progress = undefined;
  expect(selectBlockingProgress(state)?.subject).toBe('loadSection');

  for (const winner of [
    'generatePlan',
    'loadSection',
    'assessment',
    'openProject',
    'attachSource',
    'importProject',
    'completeSection',
  ] as const) {
    expect(selectBlockingMessage(state)).toBe(winner);
    expect(selectBlockingReasoning(state)).toBe(winner);
    state[winner].status = 'succeeded';
  }
  expect(selectBlockingMessage(state)).toBeUndefined();
  expect(selectBlockingReasoning(state)).toBeUndefined();
  expect(selectBlockingProgress(state)).toBeUndefined();
});
