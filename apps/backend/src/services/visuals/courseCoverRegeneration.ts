import {
  buildCourseCoverDirectionUserPrompt,
  buildCourseCoverPrompt,
  COURSE_COVER_DIRECTION_JSON_SCHEMA,
  COURSE_COVER_DIRECTION_SYSTEM_PROMPT,
  COURSE_COVER_PROMPT_VERSION,
  type CourseCoverVisualDirection,
  formatCourseCoverVisualDirection,
} from '@shared/course/courseCoverPrompt';

import {
  type AiProvider,
  type GlobalModelConfig,
  getResolvedGlobalModelConfig,
  getResolvedModelConfigForUser,
  type ModelProfileAssignment,
  type ModelProviderOverrides,
  resolveImageModelConfig,
} from '../../config/modelConfig.js';
import { publishProjectRevision } from '../../projects/persistence/projectEvents.js';
import { getProjectStore } from '../../projects/persistence/projectStore.js';
import type {
  ProjectCoverFile,
  ProjectStore,
  SavedProjectMeta,
} from '../../projects/persistence/types.js';
import { createEntityId } from '../../utils/ids.js';
import { timestampIso } from '../../utils/time.js';
import { CODEX_TURN_TIMEOUT_MS } from '../providers/codexAppServer.js';
import { generateStructuredOutput } from '../providers/structuredGeneration.js';
import { imageClient } from './imageClient.js';

const MAX_CONCURRENT_COURSE_COVER_REGENERATIONS = 6;
const COMPLETED_JOB_COOLDOWN_MS = 15 * 60 * 1_000;
const COURSE_COVER_REGENERATION_FAILURE_MESSAGE = 'Course cover regeneration failed.';
const COURSE_COVER_REGENERATION_SKIPPED_MESSAGE = 'Course changed before its cover could be saved.';
const COURSE_COVER_JOB_FAILURE_MESSAGE = 'Course cover regeneration could not be started.';

type ScheduledOperation<T> = {
  operation: () => Promise<T>;
  reject: (error: unknown) => void;
  resolve: (result: T) => void;
};

const scheduledOperationsByUser = new Map<string, Array<ScheduledOperation<unknown>>>();
const scheduledUserOrder: string[] = [];
let activeScheduledOperations = 0;

const drainScheduledOperations = (): void => {
  while (
    activeScheduledOperations < MAX_CONCURRENT_COURSE_COVER_REGENERATIONS &&
    scheduledUserOrder.length > 0
  ) {
    const userId = scheduledUserOrder.shift();
    if (!userId) return;
    const queue = scheduledOperationsByUser.get(userId);
    const scheduled = queue?.shift();
    if (!queue || !scheduled) {
      scheduledOperationsByUser.delete(userId);
      continue;
    }

    if (queue.length > 0) scheduledUserOrder.push(userId);
    else scheduledOperationsByUser.delete(userId);

    activeScheduledOperations += 1;
    void scheduled
      .operation()
      .then(scheduled.resolve, scheduled.reject)
      .finally(() => {
        activeScheduledOperations -= 1;
        drainScheduledOperations();
      });
  }
};

const scheduleCourseCoverOperation = <T>(userId: string, operation: () => Promise<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const queue = scheduledOperationsByUser.get(userId);
    const scheduled = { operation, reject, resolve } as ScheduledOperation<unknown>;
    if (queue) queue.push(scheduled);
    else {
      scheduledOperationsByUser.set(userId, [scheduled]);
      scheduledUserOrder.push(userId);
    }
    drainScheduledOperations();
  });

export type CourseCoverRegenerationResult =
  | {
      coverName: string;
      projectId: string;
      status: 'regenerated';
      title: string;
    }
  | {
      message: typeof COURSE_COVER_REGENERATION_FAILURE_MESSAGE;
      projectId: string;
      status: 'failed';
      title: string;
    }
  | {
      message: typeof COURSE_COVER_REGENERATION_SKIPPED_MESSAGE;
      projectId: string;
      status: 'skipped';
      title: string;
    };

export interface CourseCoverRegenerationJob {
  completedAt?: string;
  error?: typeof COURSE_COVER_JOB_FAILURE_MESSAGE;
  id: string;
  promptVersion: number;
  results: CourseCoverRegenerationResult[];
  startedAt: string;
  status: 'completed' | 'failed' | 'running';
  summary: {
    failed: number;
    pending: number;
    regenerated: number;
    skipped: number;
    total: number;
  };
  updatedAt: string;
}

interface MutableCourseCoverRegenerationJob extends CourseCoverRegenerationJob {
  completedAtEpochMs?: number;
  resultSlots: Array<CourseCoverRegenerationResult | undefined>;
}

const jobByUserAndPromptVersion = new Map<string, MutableCourseCoverRegenerationJob>();
const getJobKey = (userId: string): string => `${userId}:p${COURSE_COVER_PROMPT_VERSION}`;

const snapshotJob = (job: MutableCourseCoverRegenerationJob): CourseCoverRegenerationJob => ({
  ...(job.completedAt ? { completedAt: job.completedAt } : {}),
  ...(job.error ? { error: job.error } : {}),
  id: job.id,
  promptVersion: job.promptVersion,
  results: job.resultSlots.filter(
    (result): result is CourseCoverRegenerationResult => result !== undefined
  ),
  startedAt: job.startedAt,
  status: job.status,
  summary: { ...job.summary },
  updatedAt: job.updatedAt,
});

const readVisualDirection = (value: unknown): string | null => {
  if (!value || typeof value !== 'object') return null;
  const direction = value as Record<string, unknown>;
  return formatCourseCoverVisualDirection({
    dominantColor:
      typeof direction.dominantColor === 'string'
        ? (direction.dominantColor as CourseCoverVisualDirection['dominantColor'])
        : undefined,
    composition: typeof direction.composition === 'string' ? direction.composition : '',
    distinctiveDetails:
      typeof direction.distinctiveDetails === 'string' ? direction.distinctiveDetails : '',
    subject: typeof direction.subject === 'string' ? direction.subject : '',
  });
};

// Cover planning has always relied on the AI SDK's default transport retries.
const COURSE_COVER_PLANNER_MAX_RETRIES = 2;

const planCourseCoverVisualDirection = async (
  config: GlobalModelConfig,
  project: SavedProjectMeta
): Promise<string> => {
  const context = `Source: ${project.coverLabel}. Source kind: ${project.sourceKind}.`;
  const direction = readVisualDirection(
    await generateStructuredOutput<unknown>({
      config,
      maxRetries: COURSE_COVER_PLANNER_MAX_RETRIES,
      // Cover jobs have no request signal; bound every provider by the Codex turn limit.
      signal: AbortSignal.timeout(CODEX_TURN_TIMEOUT_MS),
      output: {
        name: 'course_cover_visual_direction',
        schema: COURSE_COVER_DIRECTION_JSON_SCHEMA as unknown as Record<string, unknown>,
      },
      prompt: buildCourseCoverDirectionUserPrompt(project.title, context),
      slot: 'artifact',
      system: COURSE_COVER_DIRECTION_SYSTEM_PROMPT,
    })
  );
  if (!direction) throw new Error('Course cover visual direction is invalid.');
  return direction;
};

const buildCoverFile = (
  projectId: string,
  image: { bytes: Uint8Array; mediaType: ProjectCoverFile['mimeType'] }
): ProjectCoverFile => {
  const mimeType = image.mediaType;
  const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice('image/'.length);
  return {
    data: Buffer.from(image.bytes).toString('base64'),
    mimeType,
    name: `${projectId}-cover-v${COURSE_COVER_PROMPT_VERSION}.${extension}`,
  };
};

const skippedResult = (project: SavedProjectMeta): CourseCoverRegenerationResult => ({
  message: COURSE_COVER_REGENERATION_SKIPPED_MESSAGE,
  projectId: project.id,
  status: 'skipped',
  title: project.title,
});

const regenerateProjectCover = (
  models: { config: GlobalModelConfig; imageTarget: ReturnType<typeof resolveImageModelConfig> },
  project: SavedProjectMeta,
  store: ProjectStore,
  userId: string
): Promise<CourseCoverRegenerationResult> =>
  scheduleCourseCoverOperation(userId, async () => {
    try {
      if (!Number.isInteger(project.revision)) return skippedResult(project);
      const visualDirection = await planCourseCoverVisualDirection(models.config, project);
      const image = await imageClient.generateImage({
        ...models.imageTarget,
        prompt: buildCourseCoverPrompt(project.title, visualDirection),
      });
      const cover = buildCoverFile(project.id, image);
      const currentProject = await store.loadProject(userId, project.id);
      if (
        currentProject?.title !== project.title ||
        currentProject?.updatedAt !== project.updatedAt
      ) {
        return skippedResult(project);
      }
      const savedMeta = await store.saveProjectCover(userId, project.id, cover, {
        expectedRevision: project.revision,
      });
      if (!savedMeta) return skippedResult(project);
      if (typeof savedMeta.revision === 'number') {
        publishProjectRevision(userId, {
          projectId: savedMeta.id,
          revision: savedMeta.revision,
        });
      }
      return {
        coverName: cover.name,
        projectId: project.id,
        status: 'regenerated',
        title: project.title,
      };
    } catch (error) {
      console.error('[Nous][CourseCover] Regeneration failed.', {
        error,
        projectId: project.id,
        userId,
      });
      return {
        message: COURSE_COVER_REGENERATION_FAILURE_MESSAGE,
        projectId: project.id,
        status: 'failed',
        title: project.title,
      };
    }
  });

const recordJobResult = (
  job: MutableCourseCoverRegenerationJob,
  index: number,
  result: CourseCoverRegenerationResult
): void => {
  job.resultSlots[index] = result;
  job.summary.pending -= 1;
  job.summary[result.status] += 1;
  job.updatedAt = timestampIso();
};

const completeJob = (
  job: MutableCourseCoverRegenerationJob,
  status: 'completed' | 'failed'
): void => {
  const completedAtEpochMs = Date.now();
  job.completedAtEpochMs = completedAtEpochMs;
  job.completedAt = new Date(completedAtEpochMs).toISOString();
  job.updatedAt = job.completedAt;
  job.status = status;
};

const runCourseCoverRegenerationJob = async (
  job: MutableCourseCoverRegenerationJob,
  userId: string,
  assignment: ModelProfileAssignment
): Promise<void> => {
  try {
    const store = getProjectStore();
    const [config, projects] = await Promise.all([
      getResolvedModelConfigForUser(assignment),
      store.listProjects(userId),
    ]);
    const assignedImage = resolveImageModelConfig(config);
    // Cover jobs snapshot the legacy target when direct OpenAI requires workflow metering.
    const imageTarget =
      assignedImage.provider === 'openai'
        ? resolveImageModelConfig(await getResolvedGlobalModelConfig())
        : assignedImage;
    const models = { config, imageTarget };
    job.resultSlots = Array.from({ length: projects.length });
    job.summary.total = projects.length;
    job.summary.pending = projects.length;
    job.updatedAt = timestampIso();

    await Promise.all(
      projects.map(async (project, index) => {
        const result = await regenerateProjectCover(models, project, store, userId);
        recordJobResult(job, index, result);
      })
    );
    completeJob(job, 'completed');
  } catch (error) {
    console.error('[Nous][CourseCover] Regeneration job setup failed.', { error, userId });
    job.error = COURSE_COVER_JOB_FAILURE_MESSAGE;
    completeJob(job, 'failed');
  }
};

export const startOrResumeCourseCoverRegeneration = (
  userId: string,
  aiProvider?: AiProvider,
  aiProviderOverrides?: ModelProviderOverrides,
  modelProfileId?: string
): CourseCoverRegenerationJob => {
  const jobKey = getJobKey(userId);
  const existingJob = jobByUserAndPromptVersion.get(jobKey);
  const existingJobIsReusable =
    existingJob?.status === 'running' ||
    (existingJob?.status === 'completed' &&
      existingJob.completedAtEpochMs !== undefined &&
      Date.now() - existingJob.completedAtEpochMs < COMPLETED_JOB_COOLDOWN_MS);
  if (existingJob && existingJobIsReusable) return snapshotJob(existingJob);

  const startedAt = timestampIso();
  const job: MutableCourseCoverRegenerationJob = {
    id: `course-cover-p${COURSE_COVER_PROMPT_VERSION}-${createEntityId('cover-job')}`,
    promptVersion: COURSE_COVER_PROMPT_VERSION,
    results: [],
    resultSlots: [],
    startedAt,
    status: 'running',
    summary: { failed: 0, pending: 0, regenerated: 0, skipped: 0, total: 0 },
    updatedAt: startedAt,
  };
  jobByUserAndPromptVersion.set(jobKey, job);
  void runCourseCoverRegenerationJob(job, userId, {
    aiProvider,
    aiProviderOverrides,
    modelProfileId,
  });
  return snapshotJob(job);
};

export const getCourseCoverRegenerationStatus = (
  userId: string
): CourseCoverRegenerationJob | null => {
  const job = jobByUserAndPromptVersion.get(getJobKey(userId));
  return job ? snapshotJob(job) : null;
};
