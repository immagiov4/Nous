import type {
  CourseWorkflowSnapshot,
  CourseWorkflowStage,
  CourseWorkflowStatus,
} from '@shared/course/courseWorkflowContract.js';

import type { ProjectSnapshot } from '../../../projects/persistence/types.js';
import { WorkflowRunNotFoundError } from '../../diagnostics/workflowErrors.js';
import type {
  WorkflowNodeRunState,
  WorkflowRunState,
} from '../../persistence/workflowReadModel.js';
import { WorkflowRuntimeUnavailableError } from '../../runtime/workflowRuntimeApi.js';
import type { WorkflowRun } from '../../shared/types.js';
import type { CourseGenerationStarter } from './courseGenerationStart.js';
import { COURSE_GENERATION_WORKFLOW_ID } from './courseGenerationWorkflow.js';
import {
  CourseGenerationWorkflowConfigSchema,
  CourseGenerationWorkflowInputSchema,
  CourseGenerationWorkflowResultSchema,
} from './courseGenerationWorkflowContract.js';

const SOURCE_STAGE_NODES = new Set([
  'prepare-course',
  'gather-course-research',
  'plan-course-research-sources',
  'research-course-web',
  'plan-course-youtube-queries',
  'research-course-youtube-query',
  'finalize-course-youtube-research',
  'finalize-selected-course-research',
]);
const STRUCTURE_STAGE_NODES = new Set([
  'draft-course-plan',
  'draft-archive-course',
  'draft-source-course',
  'plan-learn-course',
  'plan-source-set-course',
]);
const DRAFTING_STAGE_NODES = new Set([
  'verify-course-plan',
  'refine-course-plan',
  'refine-archive-course',
  'refine-source-course',
]);
const VERIFICATION_STAGE_NODES = new Set([
  'validate-course-plan',
  'finalize-course-sources',
  'persist-course',
  'publish-course-project-revision',
  'return-generated-course',
]);

type CourseGenerationStartRequest = Parameters<CourseGenerationStarter['start']>[0];

interface CourseGenerationProjectReader {
  loadProject(userId: string, projectId: string): Promise<ProjectSnapshot | null>;
}

interface CourseGenerationRunReader {
  getRunByRequestKey(input: {
    requestKey: string;
    userId: string;
    workflowId: string;
  }): Promise<WorkflowRun | null>;
  getActiveRun(input: {
    projectId: string;
    userId: string;
    workflowId: string;
  }): Promise<WorkflowRun | null>;
  getRun(input: { runId: string; userId: string }): Promise<WorkflowRun | null>;
  getRunState(input: { runId: string; userId: string }): Promise<WorkflowRunState | null>;
}

interface CourseGenerationApiDependencies {
  readonly projectReader: CourseGenerationProjectReader;
  readonly runReader: CourseGenerationRunReader;
  readonly starter: CourseGenerationStarter;
}

export interface CourseGenerationApi {
  retry(
    input: Pick<
      CourseGenerationStartRequest,
      'aiProvider' | 'aiProviderOverrides' | 'modelProfileId' | 'projectId' | 'userId'
    > & { runId: string }
  ): Promise<{ created: boolean; job: CourseWorkflowSnapshot }>;
  get(input: { runId: string; userId: string }): Promise<CourseWorkflowSnapshot | null>;
  getActive(input: { projectId: string; userId: string }): Promise<CourseWorkflowSnapshot | null>;
  start(input: CourseGenerationStartRequest): Promise<{
    created: boolean;
    job: CourseWorkflowSnapshot;
  }>;
}

export class CourseGenerationTargetNotFoundError extends Error {
  constructor() {
    super('The requested course generation target does not exist.');
    this.name = 'CourseGenerationTargetNotFoundError';
  }
}

export class CourseGenerationCleanupIncompleteError extends Error {
  constructor() {
    super('The previous course generation has not completed cleanup.');
    this.name = 'CourseGenerationCleanupIncompleteError';
  }
}

export class CourseGenerationRetryChainError extends Error {
  constructor() {
    super('The course generation replacement chain contains a cycle.');
    this.name = 'CourseGenerationRetryChainError';
  }
}

const rejectUnavailableRuntime = (): Promise<never> =>
  Promise.reject(new WorkflowRuntimeUnavailableError());

export const unavailableCourseGenerationApi: CourseGenerationApi = {
  retry: rejectUnavailableRuntime,
  get: rejectUnavailableRuntime,
  getActive: rejectUnavailableRuntime,
  start: rejectUnavailableRuntime,
};

const mapRunStatus = (status: WorkflowRun['status']): CourseWorkflowStatus => {
  if (status === 'completed') return 'completed';
  if (status === 'failed' || status === 'cancelled' || status === 'expired') return 'failed';
  if (status === 'queued') return 'queued';
  return 'running';
};

const mapNodeStage = (node: WorkflowNodeRunState): CourseWorkflowStage | null => {
  if (VERIFICATION_STAGE_NODES.has(node.definitionId)) return 'verification';
  if (node.definitionId === 'place-application-exercises') return 'quiz';
  if (DRAFTING_STAGE_NODES.has(node.definitionId)) return 'drafting';
  if (STRUCTURE_STAGE_NODES.has(node.definitionId)) return 'structure';
  if (SOURCE_STAGE_NODES.has(node.definitionId)) return 'sources';
  return null;
};

const mapProgress = (
  state: WorkflowRunState
): Pick<CourseWorkflowSnapshot, 'attempt' | 'retrying' | 'stage'> => {
  if (state.run.status === 'completed') {
    return { retrying: false, stage: 'ready' };
  }
  const mappedNodes = state.nodes.flatMap(node => {
    const stage = mapNodeStage(node);
    return stage ? [{ node, stage }] : [];
  });
  const current = [...mappedNodes].reverse().find(({ node }) => node.status !== 'completed');
  const progressNode = current?.node ?? mappedNodes.at(-1)?.node;
  return {
    ...(progressNode && progressNode.attemptCount > 0
      ? { attempt: progressNode.attemptCount }
      : {}),
    retrying: current?.node.status === 'retrying',
    stage: current?.stage ?? mappedNodes.at(-1)?.stage ?? 'sources',
  };
};

const parseRunInput = (run: WorkflowRun) => CourseGenerationWorkflowInputSchema.parse(run.input);

const createQueuedSnapshot = (run: WorkflowRun): CourseWorkflowSnapshot => {
  const input = parseRunInput(run);
  return {
    ...(run.correlationId ? { correlationId: run.correlationId } : {}),
    createdAt: run.createdAt,
    id: run.id,
    mode: input.mode,
    projectId: input.projectId,
    retrying: false,
    stage: 'sources',
    ...(run.startedAt ? { startedAt: run.startedAt } : {}),
    status: mapRunStatus(run.status),
    updatedAt: run.updatedAt,
  };
};

const createSnapshot = (run: WorkflowRun, state: WorkflowRunState): CourseWorkflowSnapshot => {
  const input = parseRunInput(run);
  const result =
    state.run.status === 'completed'
      ? CourseGenerationWorkflowResultSchema.parse(run.output)
      : undefined;
  return {
    ...mapProgress(state),
    ...(run.correlationId ? { correlationId: run.correlationId } : {}),
    createdAt: state.run.createdAt,
    ...(state.run.error?.code ? { errorCode: state.run.error.code } : {}),
    id: run.id,
    mode: input.mode,
    projectId: input.projectId,
    ...(result ? { result } : {}),
    ...(state.run.startedAt ? { startedAt: state.run.startedAt } : {}),
    status: mapRunStatus(state.run.status),
    updatedAt: state.run.updatedAt,
  };
};

const RETRY_REQUEST_NAMESPACE = 'course-generation-retry';

export const isReservedCourseGenerationRequestKey = (requestKey: string): boolean => {
  try {
    const key: unknown = JSON.parse(requestKey);
    return Array.isArray(key) && key[0] === RETRY_REQUEST_NAMESPACE;
  } catch {
    return false;
  }
};

const retryRequestKey = (runId: string): string => JSON.stringify([RETRY_REQUEST_NAMESPACE, runId]);

export const createCourseGenerationApi = (
  dependencies: CourseGenerationApiDependencies
): CourseGenerationApi => ({
  async retry(input) {
    let run = await dependencies.runReader.getRun(input);
    if (run?.workflowId !== COURSE_GENERATION_WORKFLOW_ID || run.projectId !== input.projectId) {
      throw new CourseGenerationTargetNotFoundError();
    }
    const visited = new Set<string>();
    for (;;) {
      if (visited.has(run.id)) throw new CourseGenerationRetryChainError();
      visited.add(run.id);
      const successor = await dependencies.runReader.getRunByRequestKey({
        requestKey: retryRequestKey(run.id),
        userId: input.userId,
        workflowId: COURSE_GENERATION_WORKFLOW_ID,
      });
      if (!successor) break;
      run = successor;
    }
    if (run.status !== 'failed') {
      const job = await this.get({ runId: run.id, userId: input.userId });
      if (!job) throw new WorkflowRunNotFoundError();
      return { created: false, job };
    }
    if (run.cleanupStatus !== 'completed' && run.cleanupStatus !== 'not-required') {
      throw new CourseGenerationCleanupIncompleteError();
    }
    const savedConfig = CourseGenerationWorkflowConfigSchema.safeParse(run.resolvedConfig);
    return this.start({
      ...parseRunInput(run),
      aiProvider: input.aiProvider,
      aiProviderOverrides: input.aiProviderOverrides,
      ...(input.modelProfileId === undefined ? {} : { modelProfileId: input.modelProfileId }),
      ...(savedConfig.success ? { models: savedConfig.data.models } : {}),
      // Keep retries idempotent and traceable without persisting learner content in diagnostics.
      requestKey: retryRequestKey(run.id),
      userId: input.userId,
    });
  },
  async get(input) {
    const state = await dependencies.runReader.getRunState(input);
    const run = state ? await dependencies.runReader.getRun(input) : null;
    if (!run || !state || run.workflowId !== COURSE_GENERATION_WORKFLOW_ID) return null;
    return createSnapshot(run, state);
  },

  async getActive(input) {
    const run = await dependencies.runReader.getActiveRun({
      ...input,
      workflowId: COURSE_GENERATION_WORKFLOW_ID,
    });
    if (!run) return null;
    const state = await dependencies.runReader.getRunState({
      runId: run.id,
      userId: input.userId,
    });
    if (!state || run.workflowId !== COURSE_GENERATION_WORKFLOW_ID) return null;
    return createSnapshot(run, state);
  },

  async start(input) {
    const project = await dependencies.projectReader.loadProject(input.userId, input.projectId);
    if (!project) throw new CourseGenerationTargetNotFoundError();

    const started = await dependencies.starter.start(input);
    if (started.created) {
      return { created: true, job: createQueuedSnapshot(started.run) };
    }
    const request = { runId: started.run.id, userId: input.userId };
    const state = await dependencies.runReader.getRunState(request);
    const run = state ? await dependencies.runReader.getRun(request) : null;
    if (!run || !state || run.workflowId !== COURSE_GENERATION_WORKFLOW_ID) {
      throw new WorkflowRunNotFoundError();
    }
    return { created: false, job: createSnapshot(run, state) };
  },
});
