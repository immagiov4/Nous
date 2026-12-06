import type {
  LessonWorkflowSnapshot,
  LessonWorkflowStage,
  LessonWorkflowStatus,
} from '@shared/lesson/lessonWorkflowContract.js';

import { findProjectLessonSection } from '../../projects/lessons/projectLesson.js';
import type {
  ProjectSnapshotWithRevision,
  ProjectStore,
} from '../../projects/persistence/types.js';
import { isRecord } from '../../utils/validation.js';
import { toWorkflowErrorDiagnostic } from '../diagnostics/workflowErrorDiagnostics.js';
import { WorkflowRunNotFoundError } from '../diagnostics/workflowErrors.js';
import type { WorkflowNodeRunState, WorkflowRunState } from '../persistence/workflowReadModel.js';
import { WorkflowRuntimeUnavailableError } from '../runtime/workflowRuntimeApi.js';
import type { WorkflowRun } from '../shared/types.js';
import { COURSE_VISUAL_BANK_WORKFLOW_ID } from '../visuals/courseVisualBank/workflow.js';
import type { LessonVisualRetryStarter } from '../visuals/lessonVisualRetryStart.js';
import { LESSON_VISUAL_RETRY_WORKFLOW_ID } from '../visuals/lessonVisualWorkflow.js';
import { readCompletedResult } from './lessonGenerationStageServices.js';
import type { LessonGenerationStarter } from './lessonGenerationStart.js';
import { LESSON_GENERATION_WORKFLOW_ID } from './lessonGenerationStart.js';
import {
  LessonGenerationRequestSchema,
  LessonGenerationWorkflowResultSchema,
} from './lessonGenerationWorkflowContract.js';

const SOURCE_STAGE_NODES = new Set([
  'compact-sublesson-request',
  'finalize-sublesson',
  'prepare-lesson',
  'plan-lesson-research-sources',
  'return-existing-lesson',
  'stage-document-sources',
]);
const STRUCTURE_STAGE_NODES = new Set([
  'assess-source-coverage',
  'plan-sublesson',
  'research-lesson',
  'select-lesson-evidence',
  'research-youtube',
  'unwrap-generation-context',
]);
const VERIFICATION_STAGE_NODES = new Set([
  'generate-learning-aids',
  'normalize-lesson',
  'persist-lesson',
  'render-visuals',
  'persist-reviewed-lesson',
  'start-optional-visuals',
  'attach-optional-visuals',
  'return-saved-lesson',
  'return-generated-lesson',
]);

type LessonGenerationStartRequest = Parameters<LessonGenerationStarter['start']>[0];
type ExistingLessonGenerationStartRequest = Omit<LessonGenerationStartRequest, 'kind'>;
type OpenLessonRequest = Pick<
  ExistingLessonGenerationStartRequest,
  'aiProvider' | 'aiProviderOverrides' | 'projectId' | 'sectionId' | 'userId' | 'modelProfileId'
>;
type SublessonGenerationStartRequest = Omit<
  Extract<LessonGenerationStartRequest, { kind: 'sublesson' }>,
  'forceRegenerate' | 'kind' | 'sectionId'
>;

interface LessonGenerationRunReader {
  getRun(input: { runId: string; userId: string }): Promise<WorkflowRun | null>;
  getRunByRequestKey(input: {
    requestKey: string;
    userId: string;
    workflowId: string;
  }): Promise<WorkflowRun | null>;
  getRunState(input: { runId: string; userId: string }): Promise<WorkflowRunState | null>;
}

interface LessonGenerationApiDependencies {
  readonly startCourseVisualBank?: (
    project: ProjectSnapshotWithRevision,
    userId: string,
    modelProfileId?: string
  ) => Promise<Pick<WorkflowRun, 'id' | 'status'> | undefined>;
  readonly createSectionId: () => string;
  readonly recoverInterruptedVisuals?: (input: {
    projectId: string;
    runId: string;
    sectionId: string;
    userId: string;
  }) => Promise<void>;
  readonly projectReader: Pick<ProjectStore, 'loadProjectWithRevision'>;
  readonly runReader: LessonGenerationRunReader;
  readonly starter: LessonGenerationStarter;
  readonly visualRetryStarter?: LessonVisualRetryStarter;
}

export interface LessonGenerationApi {
  openLesson?(input: OpenLessonRequest): Promise<{ waitForRunId: string } | undefined>;
  get(input: { runId: string; userId: string }): Promise<LessonWorkflowSnapshot | null>;
  getByRequestKey(input: {
    requestKey: string;
    userId: string;
  }): Promise<LessonWorkflowSnapshot | null>;
  start(input: ExistingLessonGenerationStartRequest): Promise<{
    busy: boolean;
    created: boolean;
    job: LessonWorkflowSnapshot;
  }>;
  startSublesson(input: SublessonGenerationStartRequest): Promise<{
    busy: boolean;
    created: boolean;
    job: LessonWorkflowSnapshot;
  }>;
}

export class LessonGenerationTargetNotFoundError extends Error {
  constructor() {
    super('The requested lesson generation target does not exist.');
    this.name = 'LessonGenerationTargetNotFoundError';
  }
}

const rejectUnavailableRuntime = (): Promise<never> =>
  Promise.reject(new WorkflowRuntimeUnavailableError());

export const unavailableLessonGenerationApi: LessonGenerationApi = {
  openLesson: rejectUnavailableRuntime,
  get: rejectUnavailableRuntime,
  getByRequestKey: rejectUnavailableRuntime,
  start: rejectUnavailableRuntime,
  startSublesson: rejectUnavailableRuntime,
};

const mapRunStatus = (status: WorkflowRun['status']): LessonWorkflowStatus => {
  if (status === 'completed') return 'completed';
  if (status === 'failed' || status === 'cancelled' || status === 'expired') return 'failed';
  if (status === 'queued') return 'queued';
  return 'running';
};

const pendingReaderBankSlots = (warnings: unknown): string[] => {
  if (!Array.isArray(warnings)) return [];
  return warnings.flatMap(warning =>
    isRecord(warning) &&
    warning.stage === 'visuals' &&
    warning.code === 'lesson_visual_generation_incomplete' &&
    warning.sourceId === COURSE_VISUAL_BANK_WORKFLOW_ID &&
    typeof warning.subjectId === 'string'
      ? [warning.subjectId]
      : []
  );
};

const isStartedNode = (node: WorkflowNodeRunState): boolean => node.status !== 'queued';

const mapNodeStage = (node: WorkflowNodeRunState): LessonWorkflowStage | null => {
  if (node.definitionId === 'review-lesson') {
    return isStartedNode(node) ? 'verification' : 'quiz';
  }
  if (VERIFICATION_STAGE_NODES.has(node.definitionId)) return 'verification';
  if (node.definitionId === 'draft-lesson') return 'drafting';
  if (STRUCTURE_STAGE_NODES.has(node.definitionId)) return 'structure';
  if (SOURCE_STAGE_NODES.has(node.definitionId)) return 'sources';
  return null;
};

const mapProgress = (
  state: WorkflowRunState
): Pick<LessonWorkflowSnapshot, 'attempt' | 'failure' | 'retrying' | 'stage'> => {
  const mappedNodes = state.nodes.flatMap(node => {
    const stage = mapNodeStage(node);
    return stage ? [{ node, stage }] : [];
  });
  const current = [...mappedNodes].reverse().find(({ node }) => node.status !== 'completed');
  const progressNode = current?.node ?? mappedNodes.at(-1)?.node;
  const retrying = Boolean(
    current &&
      (current.node.status === 'retrying' ||
        (current.node.status === 'running' && current.node.attemptCount > 1)) &&
      current.node.error
  );
  const failure = retrying ? current?.node.error : state.run.error;
  return {
    ...(progressNode && progressNode.attemptCount > 0
      ? { attempt: progressNode.attemptCount }
      : {}),
    ...(failure ? { failure: { code: failure.code, kind: failure.kind } } : {}),
    retrying,
    stage:
      state.run.status === 'completed'
        ? 'verification'
        : (current?.stage ?? mappedNodes.at(-1)?.stage ?? 'sources'),
  };
};

const parseRunInput = (run: WorkflowRun) => LessonGenerationRequestSchema.parse(run.input);

const createQueuedSnapshot = (
  run: WorkflowRun,
  stage: LessonWorkflowStage
): LessonWorkflowSnapshot => {
  const input = parseRunInput(run);
  return {
    ...(run.correlationId ? { correlationId: run.correlationId } : {}),
    createdAt: run.createdAt,
    id: run.id,
    projectId: input.projectId,
    retrying: false,
    sectionId: input.sectionId,
    stage,
    ...(run.startedAt ? { startedAt: run.startedAt } : {}),
    status: mapRunStatus(run.status),
    updatedAt: run.updatedAt,
  };
};

const createSnapshot = (run: WorkflowRun, state: WorkflowRunState): LessonWorkflowSnapshot => {
  const input = parseRunInput(run);
  const result =
    state.run.status === 'completed'
      ? LessonGenerationWorkflowResultSchema.parse(run.output)
      : undefined;

  return {
    ...mapProgress(state),
    ...(run.correlationId ? { correlationId: run.correlationId } : {}),
    createdAt: state.run.createdAt,
    ...(state.run.error?.code ? { errorCode: state.run.error.code } : {}),
    id: run.id,
    projectId: input.projectId,
    ...(result ? { result } : {}),
    sectionId: input.sectionId,
    ...(state.run.startedAt ? { startedAt: state.run.startedAt } : {}),
    status: mapRunStatus(state.run.status),
    updatedAt: state.run.updatedAt,
  };
};

export const createLessonGenerationApi = (
  dependencies: LessonGenerationApiDependencies
): LessonGenerationApi => {
  const snapshotFor = async (run: WorkflowRun, state: WorkflowRunState) => {
    const job = createSnapshot(run, state);
    if (
      (job.status !== 'running' && job.status !== 'failed') ||
      !state.nodes.some(
        node => node.definitionId === 'persist-reviewed-lesson' && node.status === 'completed'
      )
    )
      return job;
    const project = await dependencies.projectReader.loadProjectWithRevision(
      run.userId,
      job.projectId
    );
    if (
      !project ||
      findProjectLessonSection(project.snapshot, job.sectionId)?.lastGenerationRunId !== run.id
    ) {
      return job;
    }
    const saved = readCompletedResult(project.snapshot, job.sectionId, project.revision);
    return saved ? { ...job, result: { ...saved.result, alreadyCompleted: undefined } } : job;
  };
  const startValidated = async (
    input: LessonGenerationStartRequest
  ): Promise<{ busy: boolean; created: boolean; job: LessonWorkflowSnapshot }> => {
    const started = await dependencies.starter.start(input);
    let job: LessonWorkflowSnapshot;
    if (started.created) {
      job = createQueuedSnapshot(started.run, input.kind === 'sublesson' ? 'structure' : 'sources');
    } else {
      const request = { runId: started.run.id, userId: input.userId };
      const state = await dependencies.runReader.getRunState(request);
      const run = state ? await dependencies.runReader.getRun(request) : null;
      if (!run || !state || run.workflowId !== LESSON_GENERATION_WORKFLOW_ID) {
        throw new WorkflowRunNotFoundError();
      }
      job = await snapshotFor(run, state);
    }
    return {
      busy: !started.created && started.run.requestKey !== input.requestKey,
      created: started.created,
      job,
    };
  };

  const loadLesson = async ({ projectId, sectionId, userId }: OpenLessonRequest) => {
    const project = await dependencies.projectReader.loadProjectWithRevision(userId, projectId);
    const section = project && findProjectLessonSection(project.snapshot, sectionId);
    if (!project || !section) throw new LessonGenerationTargetNotFoundError();
    return { project, section };
  };

  const startBank = (project: ProjectSnapshotWithRevision, input: OpenLessonRequest) =>
    dependencies
      .startCourseVisualBank?.(project, input.userId, input.modelProfileId ?? undefined)
      .catch(error => {
        console.warn('[course-visual-bank] Enqueue failed', {
          projectId: input.projectId,
          sectionId: input.sectionId,
          cause: toWorkflowErrorDiagnostic(error, { includeContent: false }),
        });
      });

  const resumeReaderVisual = async (
    starter: LessonVisualRetryStarter,
    input: OpenLessonRequest,
    {
      bankId,
      generationRunId,
      slotId,
    }: { bankId: string; generationRunId: unknown; slotId: string }
  ) => {
    const identity = [
      COURSE_VISUAL_BANK_WORKFLOW_ID,
      bankId,
      generationRunId,
      input.sectionId,
      slotId,
    ];
    let requestKey = JSON.stringify(identity);
    // Keep each successor stable so concurrent opens share the same attempt.
    while (true) {
      const previous = await dependencies.runReader.getRunByRequestKey({
        requestKey,
        userId: input.userId,
        workflowId: LESSON_VISUAL_RETRY_WORKFLOW_ID,
      });
      if (!previous) break;
      if (previous.error?.kind === 'permanent') return;
      if (previous.status !== 'expired' && (previous.status !== 'failed' || !previous.error))
        return;
      requestKey = JSON.stringify([...identity, previous.id]);
    }
    await starter.start({
      ...input,
      modelProfileId: input.modelProfileId ?? undefined,
      slotId,
      requestKey,
    });
  };

  const openLesson = async (input: OpenLessonRequest) => {
    const { project, section: initialSection } = await loadLesson(input);
    const bank = await startBank(project, input);
    if (!bank || !initialSection.content) return;
    const status = mapRunStatus(bank.status);
    if (status === 'queued' || status === 'running') return { waitForRunId: bank.id };
    const starter = dependencies.visualRetryStarter;
    if (status !== 'completed' || !starter) return;

    const generationRunId = initialSection.lastGenerationRunId;
    let section = initialSection;
    let slotIds = pendingReaderBankSlots(section.generationWarnings);
    if (slotIds.length === 0 && typeof generationRunId === 'string') {
      // Reviewed text can be visible before the visual fan-in has saved its deferred slots.
      const run = await dependencies.runReader.getRun({
        runId: generationRunId,
        userId: input.userId,
      });
      const status = run && mapRunStatus(run.status);
      if (status === 'queued' || status === 'running') return { waitForRunId: generationRunId };
      if (status === 'failed' && run?.workflowId === LESSON_GENERATION_WORKFLOW_ID) {
        await dependencies
          .recoverInterruptedVisuals?.({
            projectId: input.projectId,
            runId: generationRunId,
            sectionId: input.sectionId,
            userId: input.userId,
          })
          .catch(error => {
            console.warn('[course-visual-bank] Interrupted lesson visual recovery failed', {
              projectId: input.projectId,
              sectionId: input.sectionId,
              runId: generationRunId,
              cause: toWorkflowErrorDiagnostic(error, { includeContent: false }),
            });
          });
      }
      if (status) {
        ({ section } = await loadLesson(input));
        slotIds = pendingReaderBankSlots(section.generationWarnings);
      }
    }

    await Promise.all(
      slotIds.map(slotId =>
        resumeReaderVisual(starter, input, {
          bankId: bank.id,
          generationRunId: section.lastGenerationRunId,
          slotId,
        }).catch(error => {
          console.warn('[course-visual-bank] Reader visual resume failed', {
            projectId: input.projectId,
            sectionId: input.sectionId,
            slotId,
            runId: bank.id,
            cause: toWorkflowErrorDiagnostic(error, { includeContent: false }),
          });
        })
      )
    );
  };

  return {
    openLesson,
    async get(input) {
      const state = await dependencies.runReader.getRunState(input);
      const run = state ? await dependencies.runReader.getRun(input) : null;
      if (!run || !state || run.workflowId !== LESSON_GENERATION_WORKFLOW_ID) return null;
      return snapshotFor(run, state);
    },

    async getByRequestKey(input) {
      const resolvedRun = await dependencies.runReader.getRunByRequestKey({
        ...input,
        workflowId: LESSON_GENERATION_WORKFLOW_ID,
      });
      const request = resolvedRun ? { runId: resolvedRun.id, userId: input.userId } : null;
      const state = request ? await dependencies.runReader.getRunState(request) : null;
      const run = request && state ? await dependencies.runReader.getRun(request) : null;
      if (!run || !state || run.workflowId !== LESSON_GENERATION_WORKFLOW_ID) return null;
      return snapshotFor(run, state);
    },

    async start(input) {
      const { project } = await loadLesson(input);
      void startBank(project, input);
      return startValidated({ ...input, kind: 'existing' });
    },

    async startSublesson(input) {
      const project = await dependencies.projectReader.loadProjectWithRevision(
        input.userId,
        input.projectId
      );
      if (!project || !findProjectLessonSection(project.snapshot, input.parentSectionId)) {
        throw new LessonGenerationTargetNotFoundError();
      }
      return startValidated({
        ...input,
        forceRegenerate: false,
        idempotencyInput: {
          focus: input.focus,
          kind: 'sublesson',
          parentSectionId: input.parentSectionId,
          projectId: input.projectId,
          userId: input.userId,
        },
        kind: 'sublesson',
        sectionId: dependencies.createSectionId(),
      });
    },
  };
};
