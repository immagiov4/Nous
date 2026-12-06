import type {
  LessonWorkflowResult,
  LessonWorkflowSnapshot,
  LessonWorkflowStage,
} from '@shared/lesson/lessonWorkflowContract';
import * as z from 'zod';

import { translateUiMessage as t, type UiMessage } from '../../../i18n/uiMessages.ts';
import type { LessonNode, PdfDocumentAssets, ResearchLessonDossier } from '../../../types.ts';
import { fetchWithSupabaseAuth } from '../../auth/supabaseAuth.ts';
import { pushNousDebugTrace } from '../../core/debugTrace.ts';
import { getErrorMessage } from '../../core/errorMessage.ts';
import { logBackendFailureCorrelationId } from '../../feedback/browserDiagnostics.ts';
import { getBackendUrl } from '../transport/config.ts';
import {
  acquireWorkflowRequestKey,
  assertWorkflowPollResponse,
  clearWorkflowRequestKey,
  isDefinitiveWorkflowStartRejection,
  isWorkflowSnapshotEnvelope,
  logMalformedWorkflowSnapshotCorrelationId,
  pollWorkflow,
  readWorkflowJson,
  readWorkflowPollJson,
  readWorkflowRequestKey,
  resolveWorkflowFailureMessage,
  resolveWorkflowRequestByKey,
} from '../transport/workflowClientTransport.ts';

const pendingLessonOpenNotifications = new Set<string>();

export function notifyVisualBankOfCachedLesson(projectId: string, sectionId: string): void {
  const key = JSON.stringify([projectId, sectionId]);
  if (pendingLessonOpenNotifications.has(key)) return;
  pendingLessonOpenNotifications.add(key);
  void notifyCachedLessonOpened(projectId, sectionId)
    .catch(error =>
      pushNousDebugTrace('cached-lesson:visual-bank-notification-failed', {
        errorMessage: getErrorMessage(error),
        projectId,
        sectionId,
      })
    )
    .finally(() => pendingLessonOpenNotifications.delete(key));
}

const LessonOpenWaitSchema = z.object({ waitForRunId: z.string().min(1) });
const LessonOpenRunStateSchema = z.object({
  success: z.literal(true),
  state: z.object({
    run: z.object({
      id: z.string(),
      projectId: z.string(),
      workflowId: z.string().optional(),
      status: z.enum([
        'queued',
        'running',
        'waiting',
        'completed',
        'failed',
        'cancelled',
        'expired',
      ]),
    }),
  }),
});

async function waitForLessonOpenRun(projectId: string, runId: string): Promise<boolean> {
  const state = await pollWorkflow<{
    status: z.infer<typeof LessonOpenRunStateSchema>['state']['run']['status'];
    workflowId?: string;
  }>({
    initialState: { status: 'queued' },
    isTerminal: ({ status }) => status !== 'queued' && status !== 'running' && status !== 'waiting',
    readState: async () => {
      const response = await fetchWithSupabaseAuth(
        `${getBackendUrl()}/api/workflows/runs/${encodeURIComponent(runId)}`,
        { cache: 'no-store' }
      );
      const errorMessage = 'Could not read the lesson open dependency.';
      assertWorkflowPollResponse(response, errorMessage);
      const {
        state: { run },
      } = LessonOpenRunStateSchema.parse(await readWorkflowPollJson(response, errorMessage));
      if (run.id !== runId || run.projectId !== projectId) throw new Error(errorMessage);
      return run;
    },
  });
  return state.status === 'completed' || state.workflowId === 'lesson-generation';
}

export async function notifyCachedLessonOpened(
  projectId: string,
  sectionId: string
): Promise<void> {
  const awaitedRuns = new Set<string>();
  for (;;) {
    const response = await fetchWithSupabaseAuth(
      `${getBackendUrl()}/api/lesson-workflows/lessons/open`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, sectionId }),
      }
    );
    if (!response.ok) throw new Error(`Lesson open returned ${response.status}`);
    if (response.status !== 202) return;
    const { waitForRunId } = LessonOpenWaitSchema.parse(await response.json());
    if (awaitedRuns.has(waitForRunId) || !(await waitForLessonOpenRun(projectId, waitForRunId)))
      return;
    awaitedRuns.add(waitForRunId);
  }
}

const LESSON_GENERATION_ERROR = 'La generazione della lezione non è riuscita. Riprova.';
const LESSON_GENERATION_TIMEOUT_ERROR =
  'La generazione della lezione ha superato il tempo disponibile. Riprova.';
const LESSON_GENERATION_BUSY_STATUS = 409;
const LESSON_FACTUAL_FAILURE_MESSAGES: Readonly<Partial<Record<string, UiMessage>>> = {
  lesson_factual_support_failed:
    'Non è stato possibile verificare che tutti i contenuti della nuova lezione siano supportati dalle fonti. Puoi riprovare a generarla.',
  lesson_factual_review_invalid:
    'La verifica delle fonti della nuova lezione non è stata completata. Puoi riprovare a generarla.',
};
const LESSON_TERMINAL_PHASE_MESSAGES: Readonly<Record<string, string>> = {
  lesson_document_sources_failed:
    'Non è stato possibile elaborare le immagini delle fonti PDF. Riprova.',
  lesson_draft_failed: 'Non è stato possibile creare la bozza della lezione. Riprova.',
  lesson_finalization_failed:
    'Non è stato possibile completare il salvataggio della lezione. Riprova.',
  lesson_learning_aids_failed: 'Non è stato possibile preparare gli aiuti didattici. Riprova.',
  lesson_normalization_failed:
    'Non è stato possibile preparare il contenuto finale della lezione. Riprova.',
  lesson_persistence_failed: 'Non è stato possibile salvare la lezione. Riprova.',
  lesson_preparation_failed:
    'Non è stato possibile preparare la generazione della lezione. Riprova.',
  lesson_research_failed: 'La ricerca per la lezione non è riuscita. Riprova.',
  lesson_review_failed: 'La verifica della lezione non è riuscita. Riprova.',
  lesson_source_coverage_failed:
    'Non è stato possibile verificare la copertura delle fonti. Riprova.',
  lesson_youtube_research_failed: 'La ricerca nei video non è riuscita. Riprova.',
  sublesson_planning_failed:
    'Non è stato possibile preparare la lezione di approfondimento. Riprova.',
  sublesson_source_mapping_failed:
    'Non è stato possibile preparare le fonti della lezione di approfondimento. Riprova.',
};
const LESSON_REQUEST_KEY_PREFIX = 'nous:lesson-workflow-request:';
const FORCE_REGENERATION_INTENT_SUFFIX = ':force-regenerate';
const LESSON_WORKFLOW_FAILURE_KINDS: ReadonlySet<string> = new Set([
  'corrective',
  'operational',
  'permanent',
]);
const LESSON_WORKFLOW_STAGES: ReadonlySet<string> = new Set([
  'sources',
  'structure',
  'drafting',
  'quiz',
  'verification',
]);
const LESSON_WORKFLOW_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'queued',
  'running',
]);
export const LESSON_SOURCE_UNAVAILABLE_MESSAGE =
  'Il materiale sorgente originale non è disponibile. Ricollegalo per generare o rigenerare le lezioni.' as const;

export class LessonSourceUnavailableError extends Error {
  constructor() {
    super(LESSON_SOURCE_UNAVAILABLE_MESSAGE);
    this.name = 'LessonSourceUnavailableError';
  }
}

export class LessonGenerationBusyError extends Error {
  constructor(readonly activeSectionId?: string) {
    super('È già in corso la generazione di un’altra lezione di questo corso.');
    this.name = 'LessonGenerationBusyError';
  }
}

export type DurableLessonResult = Omit<
  LessonWorkflowResult,
  | 'contentBlocks'
  | 'documentAssets'
  | 'generatedVisuals'
  | 'imageRefs'
  | 'learningAids'
  | 'quiz'
  | 'researchDossier'
  | 'visualPlanningDecision'
> & {
  contentBlocks: NonNullable<LessonNode['contentBlocks']>;
  documentAssets?: PdfDocumentAssets | null;
  generatedVisuals: NonNullable<LessonNode['generatedVisuals']>;
  imageRefs: NonNullable<LessonNode['imageRefs']>;
  learningAids: NonNullable<LessonNode['learningAids']>;
  quiz: NonNullable<LessonNode['quiz']>;
  researchDossier?: ResearchLessonDossier;
  visualPlanningDecision?: LessonNode['visualPlanningDecision'];
};

export interface DurableSublessonFocus {
  annotationNote?: string;
  contextAfter?: string;
  contextBefore?: string;
  instructions: string;
  selectedText: string;
}

const getLessonRequestKeyStorageKey = (projectId: string, requestIdentity: string): string =>
  `${LESSON_REQUEST_KEY_PREFIX}${projectId}:${requestIdentity}`;

const getForceRegenerationIntentStorageKey = (requestStorageKey: string): string =>
  `${requestStorageKey}${FORCE_REGENERATION_INTENT_SUFFIX}`;

const readForceRegenerationIntent = (requestStorageKey: string): boolean => {
  try {
    return (
      globalThis.sessionStorage.getItem(getForceRegenerationIntentStorageKey(requestStorageKey)) ===
      'true'
    );
  } catch {
    return false;
  }
};

const setForceRegenerationIntent = (requestStorageKey: string): void => {
  try {
    globalThis.sessionStorage.setItem(
      getForceRegenerationIntentStorageKey(requestStorageKey),
      'true'
    );
  } catch {
    // Session storage is optional; the current request still carries the force flag.
  }
};

const clearForceRegenerationIntent = (requestStorageKey: string): void => {
  try {
    globalThis.sessionStorage.removeItem(getForceRegenerationIntentStorageKey(requestStorageKey));
  } catch {
    // Session storage is optional.
  }
};

const clearLessonRequestState = (storageKey: string, expectedRequestKey?: string): void => {
  if (
    expectedRequestKey !== undefined &&
    readWorkflowRequestKey(storageKey) !== expectedRequestKey
  ) {
    return;
  }
  clearWorkflowRequestKey(storageKey);
  clearForceRegenerationIntent(storageKey);
};

const clearDurableLessonRequestStorage = (prefix: string): void => {
  try {
    for (let index = globalThis.sessionStorage.length - 1; index >= 0; index -= 1) {
      const storageKey = globalThis.sessionStorage.key(index);
      if (storageKey?.startsWith(prefix)) {
        globalThis.sessionStorage.removeItem(storageKey);
      }
    }
  } catch {
    // Session storage is optional.
  }
};

export const clearAllDurableLessonRequests = (): void => {
  clearDurableLessonRequestStorage(LESSON_REQUEST_KEY_PREFIX);
};

export const clearDurableLessonRequestsForProject = (projectId: string): void => {
  clearDurableLessonRequestStorage(`${LESSON_REQUEST_KEY_PREFIX}${projectId}:`);
};

export const hasDurableLessonRequest = (projectId: string, sectionId: string): boolean => {
  const storageKey = getLessonRequestKeyStorageKey(projectId, sectionId);
  return readWorkflowRequestKey(storageKey) !== null || readForceRegenerationIntent(storageKey);
};

export const retainDurableLessonForceRegenerationIntent = (
  projectId: string,
  sectionId: string
): void => {
  setForceRegenerationIntent(getLessonRequestKeyStorageKey(projectId, sectionId));
};

export const clearDurableLessonForceRegenerationIntent = (
  projectId: string,
  sectionId: string
): void => {
  clearForceRegenerationIntent(getLessonRequestKeyStorageKey(projectId, sectionId));
};

export const hasDurableSublessonRequest = (projectId: string, parentSectionId: string): boolean =>
  readWorkflowRequestKey(
    getLessonRequestKeyStorageKey(projectId, `sublesson:${parentSectionId}`)
  ) !== null;

const parseCompletedResult = (
  job: LessonWorkflowSnapshot,
  projectId: string,
  sectionId: string
): DurableLessonResult => {
  const lesson = job.result;
  if (
    lesson?.projectId !== projectId ||
    lesson.sectionId !== sectionId ||
    typeof lesson.content !== 'string' ||
    !lesson.content.trim() ||
    !Array.isArray(lesson.contentBlocks)
  ) {
    throw new TypeError(LESSON_GENERATION_ERROR);
  }
  return {
    content: lesson.content,
    contentBlocks: lesson.contentBlocks as NonNullable<LessonNode['contentBlocks']>,
    generatedVisuals: (Array.isArray(lesson.generatedVisuals)
      ? lesson.generatedVisuals
      : []) as NonNullable<LessonNode['generatedVisuals']>,
    imageRefs: (Array.isArray(lesson.imageRefs) ? lesson.imageRefs : []) as NonNullable<
      LessonNode['imageRefs']
    >,
    learningAids: (Array.isArray(lesson.learningAids) ? lesson.learningAids : []) as NonNullable<
      LessonNode['learningAids']
    >,
    projectId,
    ...(typeof lesson.projectRevision === 'number'
      ? { projectRevision: lesson.projectRevision }
      : {}),
    quiz: (Array.isArray(lesson.quiz) ? lesson.quiz : []) as NonNullable<LessonNode['quiz']>,
    sectionId,
    warnings: lesson.warnings,
    ...(lesson.alreadyCompleted ? { alreadyCompleted: true } : {}),
    ...(lesson.documentAssets !== undefined
      ? { documentAssets: lesson.documentAssets as PdfDocumentAssets | null }
      : {}),
    ...(lesson.researchDossier
      ? { researchDossier: lesson.researchDossier as unknown as ResearchLessonDossier }
      : {}),
    ...(lesson.visualPlanningDecision != null
      ? {
          visualPlanningDecision: lesson.visualPlanningDecision as NonNullable<
            LessonNode['visualPlanningDecision']
          >,
        }
      : {}),
  };
};

const isLessonWorkflowSnapshot = (value: unknown): value is LessonWorkflowSnapshot => {
  if (!isWorkflowSnapshotEnvelope(value)) return false;
  const failure = value.failure;
  return (
    typeof value.retrying === 'boolean' &&
    typeof value.sectionId === 'string' &&
    Boolean(value.sectionId.trim()) &&
    LESSON_WORKFLOW_STAGES.has(value.stage) &&
    LESSON_WORKFLOW_STATUSES.has(value.status) &&
    (failure === undefined ||
      (typeof failure === 'object' &&
        failure !== null &&
        !Array.isArray(failure) &&
        'code' in failure &&
        typeof failure.code === 'string' &&
        Boolean(failure.code.trim()) &&
        'kind' in failure &&
        typeof failure.kind === 'string' &&
        LESSON_WORKFLOW_FAILURE_KINDS.has(failure.kind)))
  );
};

const readWorkflowJob = (
  payload: unknown,
  requireSuccess = true
): LessonWorkflowSnapshot | null => {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const response = payload as Record<string, unknown>;
  if (requireSuccess && response.success !== true) return null;
  if (isLessonWorkflowSnapshot(response.job)) return response.job;
  logMalformedWorkflowSnapshotCorrelationId(response.job);
  return null;
};

const waitForReadableLesson = async (
  initialJob: LessonWorkflowSnapshot,
  onProgressStage?: (stage: LessonWorkflowStage) => void,
  onWorkflowSnapshot?: (snapshot: LessonWorkflowSnapshot) => void
): Promise<LessonWorkflowSnapshot> => {
  let reportedStage: LessonWorkflowStage | null = null;
  return pollWorkflow({
    initialState: initialJob,
    isTerminal: job => Boolean(job.result) || (job.status !== 'queued' && job.status !== 'running'),
    onState: job => {
      onWorkflowSnapshot?.(job);
      if (job.stage === reportedStage) return;
      onProgressStage?.(job.stage);
      reportedStage = job.stage;
    },
    readState: async currentJob => {
      const response = await fetchWithSupabaseAuth(
        `${getBackendUrl()}/api/lesson-workflows/runs/${encodeURIComponent(currentJob.id)}`,
        { cache: 'no-store' }
      );
      assertWorkflowPollResponse(response, LESSON_GENERATION_ERROR);
      const job = readWorkflowJob(await readWorkflowPollJson(response, LESSON_GENERATION_ERROR));
      if (
        job?.id !== currentJob.id ||
        job.projectId !== currentJob.projectId ||
        job.sectionId !== currentJob.sectionId
      ) {
        throw new Error(LESSON_GENERATION_ERROR);
      }
      return job;
    },
  });
};

const throwForTerminalFailure = (job: LessonWorkflowSnapshot): never => {
  logBackendFailureCorrelationId(job.correlationId);
  if (job.errorCode === 'lesson_source_unavailable') {
    throw new LessonSourceUnavailableError();
  }
  const factualMessage = job.errorCode && LESSON_FACTUAL_FAILURE_MESSAGES[job.errorCode];
  if (factualMessage) throw new Error(t(factualMessage));
  const fallbackMessage =
    job.errorCode === 'workflow_step_timeout'
      ? LESSON_GENERATION_TIMEOUT_ERROR
      : (job.errorCode && LESSON_TERMINAL_PHASE_MESSAGES[job.errorCode]) || LESSON_GENERATION_ERROR;
  throw new Error(resolveWorkflowFailureMessage(job.errorCode, fallbackMessage));
};

function readSavedLessonResult(
  job: LessonWorkflowSnapshot,
  projectId: string,
  sectionId = job.sectionId
): DurableLessonResult {
  if (!job.result && job.status !== 'completed') throwForTerminalFailure(job);
  try {
    const result = parseCompletedResult(job, projectId, sectionId);
    const waitsForVisualBank =
      Array.isArray(result.warnings) &&
      result.warnings.some(
        warning => warning?.code === 'lesson_visual_generation_incomplete' && warning.sourceId
      );
    if (job.status === 'running' || job.status === 'failed' || waitsForVisualBank) {
      notifyVisualBankOfCachedLesson(projectId, sectionId);
    }
    return result;
  } catch (error) {
    logBackendFailureCorrelationId(job.correlationId);
    throw error;
  }
}

interface DurableLessonRequest {
  endpoint: 'lessons' | 'sublessons';
  expectedSectionId?: string;
  onProgressStage?: (stage: LessonWorkflowStage) => void;
  onWorkflowSnapshot?: (snapshot: LessonWorkflowSnapshot) => void;
  payload: Record<string, unknown>;
  projectId: string;
  requestIdentity: string;
}

const getMatchingBusyJob = (
  busyJob: LessonWorkflowSnapshot | null,
  projectId: string,
  expectedSectionId: string | undefined
): LessonWorkflowSnapshot | null =>
  busyJob?.projectId === projectId &&
  expectedSectionId !== undefined &&
  busyJob.sectionId === expectedSectionId
    ? busyJob
    : null;

const runDurableLessonRequest = async ({
  endpoint,
  expectedSectionId,
  onProgressStage,
  onWorkflowSnapshot,
  payload: requestPayload,
  projectId,
  requestIdentity,
}: DurableLessonRequest): Promise<DurableLessonResult> => {
  const storageKey = getLessonRequestKeyStorageKey(projectId, requestIdentity);
  if (endpoint === 'lessons' && requestPayload.forceRegenerate === true) {
    setForceRegenerationIntent(storageKey);
  }
  const request = acquireWorkflowRequestKey(storageKey);
  const clearRequest = () => clearLessonRequestState(storageKey, request.requestKey);
  const response = await fetchWithSupabaseAuth(
    `${getBackendUrl()}/api/lesson-workflows/${endpoint}`,
    {
      body: JSON.stringify({ ...requestPayload, projectId, requestKey: request.requestKey }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    },
    { expectedStatuses: [LESSON_GENERATION_BUSY_STATUS] }
  );
  if (
    response.status !== LESSON_GENERATION_BUSY_STATUS &&
    isDefinitiveWorkflowStartRejection(response)
  ) {
    clearRequest();
  }
  const payload = await readWorkflowJson(response);
  const busyJob =
    response.status === LESSON_GENERATION_BUSY_STATUS ? readWorkflowJob(payload, false) : null;
  const reattachedBusyJob = getMatchingBusyJob(busyJob, projectId, expectedSectionId);
  if (busyJob && !reattachedBusyJob) {
    clearRequest();
    throw new LessonGenerationBusyError(busyJob.sectionId);
  }
  if (response.status === LESSON_GENERATION_BUSY_STATUS) {
    logBackendFailureCorrelationId(response.headers.get('x-request-id'));
  }
  const job = reattachedBusyJob ?? readWorkflowJob(payload);
  if (
    (!response.ok && !reattachedBusyJob) ||
    job?.projectId !== projectId ||
    (expectedSectionId !== undefined && job.sectionId !== expectedSectionId)
  ) {
    if (response.status === LESSON_GENERATION_BUSY_STATUS) clearRequest();
    throw new Error(LESSON_GENERATION_ERROR);
  }

  const terminalJob = await waitForReadableLesson(job, onProgressStage, onWorkflowSnapshot);
  clearRequest();
  return readSavedLessonResult(terminalJob, projectId, expectedSectionId);
};

export interface DurableLessonRecovery {
  job: LessonWorkflowSnapshot;
  requestKey: string;
  storageKey: string;
}

const resolveRetainedLessonRequest = async ({
  projectId,
  requestIdentity,
}: {
  projectId: string;
  requestIdentity: string;
}): Promise<DurableLessonRecovery | null> => {
  const storageKey = getLessonRequestKeyStorageKey(projectId, requestIdentity);
  const requestKey = readWorkflowRequestKey(storageKey);
  if (!requestKey) return null;

  const job = await resolveWorkflowRequestByKey({
    request: () =>
      fetchWithSupabaseAuth(
        `${getBackendUrl()}/api/lesson-workflows/requests/resolve`,
        {
          body: JSON.stringify({ requestKey }),
          headers: { 'Content-Type': 'application/json' },
          method: 'POST',
        },
        { expectedStatuses: [404] }
      ),
    readJob: readWorkflowJob,
    errorMessage: LESSON_GENERATION_ERROR,
  });
  if (!job) {
    clearWorkflowRequestKey(storageKey, requestKey);
    return null;
  }
  return { job, requestKey, storageKey };
};

export const resolveDurableSublessonRequestForSection = async (
  projectId: string,
  parentSectionId: string,
  sectionId: string
): Promise<DurableLessonRecovery | null> => {
  const retained = await resolveDurableSublessonRequestForParent(projectId, parentSectionId);
  return retained?.job.sectionId === sectionId ? retained : null;
};

export const resolveDurableSublessonRequestForParent = async (
  projectId: string,
  parentSectionId: string
): Promise<DurableLessonRecovery | null> => {
  const retained = await resolveRetainedLessonRequest({
    projectId,
    requestIdentity: `sublesson:${parentSectionId}`,
  });
  return retained?.job.projectId === projectId ? retained : null;
};

export const isDurableSublessonRequestForSection = async (
  projectId: string,
  parentSectionId: string,
  sectionId: string
): Promise<boolean> =>
  (await resolveDurableSublessonRequestForSection(projectId, parentSectionId, sectionId)) !== null;

const resumeRetainedLessonRequest = async ({
  onProgressStage,
  onWorkflowSnapshot,
  projectId,
  recovery,
  sectionId,
}: {
  onProgressStage?: (stage: LessonWorkflowStage) => void;
  onWorkflowSnapshot?: (snapshot: LessonWorkflowSnapshot) => void;
  projectId: string;
  recovery: DurableLessonRecovery;
  sectionId: string;
}): Promise<DurableLessonResult> => {
  if (recovery.job.projectId !== projectId || recovery.job.sectionId !== sectionId) {
    throw new Error(LESSON_GENERATION_ERROR);
  }

  const terminalJob = await waitForReadableLesson(
    recovery.job,
    onProgressStage,
    onWorkflowSnapshot
  );
  clearLessonRequestState(recovery.storageKey, recovery.requestKey);
  return readSavedLessonResult(terminalJob, projectId, sectionId);
};

const retireTerminalRetainedSublessonRequest = async (
  projectId: string,
  parentSectionId: string
): Promise<void> => {
  const retained = await resolveRetainedLessonRequest({
    projectId,
    requestIdentity: `sublesson:${parentSectionId}`,
  });
  if (!retained) return;
  if (retained.job.projectId !== projectId) {
    throw new Error(LESSON_GENERATION_ERROR);
  }
  if (retained.job.status === 'queued' || retained.job.status === 'running') {
    throw new LessonGenerationBusyError(retained.job.sectionId);
  }
  clearLessonRequestState(retained.storageKey, retained.requestKey);
};

const resolveSublessonRecovery = async ({
  parentSectionId,
  projectId,
  recovery,
  sectionId,
}: {
  parentSectionId: string;
  projectId: string;
  recovery: DurableLessonRecovery | null | undefined;
  sectionId: string;
}): Promise<DurableLessonRecovery | null> => {
  if (recovery !== undefined) return recovery;
  return resolveDurableSublessonRequestForSection(projectId, parentSectionId, sectionId);
};

export const generateDurableLesson = async ({
  forceRegenerate = false,
  onProgressStage,
  onWorkflowSnapshot,
  parentSectionId,
  projectId,
  recovery,
  sectionId,
}: {
  forceRegenerate?: boolean;
  onProgressStage?: (stage: LessonWorkflowStage) => void;
  onWorkflowSnapshot?: (snapshot: LessonWorkflowSnapshot) => void;
  parentSectionId?: string;
  projectId: string;
  recovery?: DurableLessonRecovery | null;
  sectionId: string;
}): Promise<DurableLessonResult> => {
  const lessonRequestStorageKey = getLessonRequestKeyStorageKey(projectId, sectionId);
  const retainedForceRegenerate = readForceRegenerationIntent(lessonRequestStorageKey);
  const retainedLessonRequest = await resolveRetainedLessonRequest({
    projectId,
    requestIdentity: sectionId,
  });
  if (retainedLessonRequest) {
    if (
      !forceRegenerate ||
      retainedLessonRequest.job.status === 'queued' ||
      retainedLessonRequest.job.status === 'running'
    ) {
      return resumeRetainedLessonRequest({
        onProgressStage,
        onWorkflowSnapshot,
        projectId,
        recovery: retainedLessonRequest,
        sectionId,
      });
    }
    clearLessonRequestState(retainedLessonRequest.storageKey, retainedLessonRequest.requestKey);
  }
  if (parentSectionId) {
    const sublessonRecovery = await resolveSublessonRecovery({
      parentSectionId,
      projectId,
      recovery,
      sectionId,
    });
    if (sublessonRecovery) {
      return resumeRetainedLessonRequest({
        onProgressStage,
        onWorkflowSnapshot,
        projectId,
        recovery: sublessonRecovery,
        sectionId,
      });
    }
  }
  return runDurableLessonRequest({
    endpoint: 'lessons',
    expectedSectionId: sectionId,
    onProgressStage,
    onWorkflowSnapshot,
    payload: { forceRegenerate: forceRegenerate || retainedForceRegenerate, sectionId },
    projectId,
    requestIdentity: sectionId,
  });
};

export const generateDurableSublesson = async ({
  annotationNote,
  contextAfter,
  contextBefore,
  instructions,
  onProgressStage,
  onWorkflowSnapshot,
  parentSectionId,
  projectId,
  selectedText,
}: DurableSublessonFocus & {
  onProgressStage?: (stage: LessonWorkflowStage) => void;
  onWorkflowSnapshot?: (snapshot: LessonWorkflowSnapshot) => void;
  parentSectionId: string;
  projectId: string;
}): Promise<DurableLessonResult> => {
  await retireTerminalRetainedSublessonRequest(projectId, parentSectionId);
  return runDurableLessonRequest({
    endpoint: 'sublessons',
    onProgressStage,
    onWorkflowSnapshot,
    payload: {
      annotationNote,
      contextAfter,
      contextBefore,
      instructions,
      parentSectionId,
      selectedText,
    },
    projectId,
    requestIdentity: `sublesson:${parentSectionId}`,
  });
};
