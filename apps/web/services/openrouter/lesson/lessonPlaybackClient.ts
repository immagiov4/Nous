import {
  PLAYBACK_DECISION_HEADER,
  type PlaybackDecision,
  type PlaybackStall,
} from '@shared/playback/lessonPlaybackObservations';
import {
  LessonPlaybackResponseSchema,
  PrepareLessonPlaybackResponseSchema,
} from '@shared/playback/lessonPlaybackSchema';
import * as z from 'zod';
import { fetchWithSupabaseAuth } from '../../auth/supabaseAuth.ts';
import { subscribeToProjectRevisionStream } from '../../projects/repository/projectRevisionStream.ts';
import { getBackendUrl } from '../transport/config.ts';
import {
  assertWorkflowPollResponse,
  isTransientWorkflowPollError,
  pollWorkflow,
  readWorkflowPollJson,
  waitForNextWorkflowPoll,
} from '../transport/workflowClientTransport.ts';

const PLAYBACK_ERROR = 'Impossibile preparare l’ascolto della lezione. Riprova.';
interface PlaybackTarget {
  projectId: string;
  sectionId: string;
}
const playbackUrl = (target: PlaybackTarget) =>
  `${getBackendUrl()}/api/projects/${encodeURIComponent(target.projectId)}/sections/${encodeURIComponent(target.sectionId)}/playback`;

export class LessonPlaybackRequestError extends Error {
  constructor(readonly status: number) {
    super(PLAYBACK_ERROR);
    this.name = 'LessonPlaybackRequestError';
  }
}

export const getLessonPlayback = async (target: PlaybackTarget, signal?: AbortSignal) => {
  const response = await fetchWithSupabaseAuth(playbackUrl(target), { cache: 'no-store', signal });
  if (!response.ok) throw new LessonPlaybackRequestError(response.status);
  const parsed = LessonPlaybackResponseSchema.safeParse(
    await readWorkflowPollJson(response, PLAYBACK_ERROR)
  );
  if (!parsed.success) throw new Error(PLAYBACK_ERROR);
  return parsed.data;
};

export const prepareLessonPlayback = async (
  target: PlaybackTarget & {
    blockId: string;
    lessonKey: string;
    voice: string;
    visualOnly?: boolean;
    decision?: PlaybackDecision | (() => PlaybackDecision | undefined);
  },
  signal?: AbortSignal,
  beforeSend?: () => void
) => {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  const response = await fetchWithSupabaseAuth(
    `${playbackUrl(target)}/blocks/${encodeURIComponent(target.blockId)}/prepare`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        lessonKey: target.lessonKey,
        voice: target.voice,
        ...(target.visualOnly ? { visualOnly: true } : {}),
      }),
      signal,
    },
    {
      beforeSend() {
        beforeSend?.();
        const decision =
          typeof target.decision === 'function' ? target.decision() : target.decision;
        if (decision) headers.set(PLAYBACK_DECISION_HEADER, JSON.stringify(decision));
        else headers.delete(PLAYBACK_DECISION_HEADER);
      },
    }
  );
  if (!response.ok) throw new LessonPlaybackRequestError(response.status);
  const parsed = PrepareLessonPlaybackResponseSchema.safeParse(
    await readWorkflowPollJson(response, PLAYBACK_ERROR)
  );
  if (!parsed.success) throw new Error(PLAYBACK_ERROR);
  return parsed.data;
};

export const reportLessonPlaybackStall = async (target: PlaybackTarget, stall: PlaybackStall) => {
  const response = await fetchWithSupabaseAuth(`${playbackUrl(target)}/stalls`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(stall),
    keepalive: true,
  });
  if (!response.ok) throw new LessonPlaybackRequestError(response.status);
};

const PlaybackRunSchema = z.object({
  success: z.literal(true),
  state: z.object({
    nodes: z.array(z.object({ definitionId: z.string(), status: z.string() })).optional(),
    persistBlockCompleted: z.boolean().optional(),
    run: z.object({
      id: z.string(),
      projectId: z.string(),
      workflowId: z.literal('prepare-lesson-playback-block'),
      status: z.string(),
      cleanupStatus: z.string(),
    }),
  }),
});

const playbackRevisionListeners = new Set<{ projectId: string; notify: () => void }>();
let stopPlaybackRevisionStream: (() => void) | undefined;

/** Reuse the revision connection for every passage waiting on audio or visuals. */
export const subscribeToPlaybackChanges = (projectId: string, notify: () => void) => {
  const subscription = { projectId, notify };
  playbackRevisionListeners.add(subscription);
  stopPlaybackRevisionStream ??= subscribeToProjectRevisionStream({
    url: `${getBackendUrl()}/api/projects/events`,
    listener: event => {
      for (const listener of playbackRevisionListeners)
        if (event.projectId === listener.projectId) listener.notify();
    },
    onCatchUp: () => {
      for (const listener of playbackRevisionListeners) listener.notify();
    },
  });
  return () => {
    if (!playbackRevisionListeners.delete(subscription) || playbackRevisionListeners.size) return;
    stopPlaybackRevisionStream?.();
    stopPlaybackRevisionStream = undefined;
  };
};

/** Wait for the saved block, or for a run in another mode to release its active key. */
export const waitForLessonPlayback = async (
  runId: string,
  projectId: string,
  signal: AbortSignal,
  options:
    | boolean
    | {
        optionalPreparation?: boolean;
        allowEarlyPersistence?: boolean;
        waitBeforeFirstRead?: boolean;
      } = {}
) => {
  const {
    optionalPreparation = false,
    allowEarlyPersistence = !optionalPreparation,
    waitBeforeFirstRead = false,
  } = typeof options === 'boolean' ? { optionalPreparation: options } : options;
  if (waitBeforeFirstRead) await waitForNextWorkflowPoll(signal);
  let changed = false;
  let wake: (() => void) | undefined;
  const notify = () => {
    changed = true;
    wake?.();
  };
  const stop = subscribeToPlaybackChanges(projectId, notify);
  try {
    const readState = async () => {
      changed = false;
      const response = await fetchWithSupabaseAuth(
        `${getBackendUrl()}/api/workflows/runs/${encodeURIComponent(runId)}?view=playback-status`,
        { cache: 'no-store', signal }
      );
      assertWorkflowPollResponse(response, PLAYBACK_ERROR);
      const {
        state: { run, nodes, persistBlockCompleted },
      } = PlaybackRunSchema.parse(await readWorkflowPollJson(response, PLAYBACK_ERROR));
      if (run.id !== runId || run.projectId !== projectId) throw new Error(PLAYBACK_ERROR);
      const persisted =
        allowEarlyPersistence &&
        (persistBlockCompleted ??
          nodes?.some(
            node => node.definitionId === 'persist-block' && node.status === 'completed'
          ));
      return { ...run, persisted };
    };
    const initialState = await readState().catch(error => {
      if (signal.aborted || !isTransientWorkflowPollError(error)) throw error;
      return {
        id: runId,
        projectId,
        workflowId: 'prepare-lesson-playback-block' as const,
        status: 'running',
        cleanupStatus: 'not-required',
        persisted: false,
      };
    });
    const run = await pollWorkflow({
      initialState,
      readState,
      signal,
      subscribeToChanges: listener => {
        wake = listener;
        if (changed) queueMicrotask(listener);
        return () => {
          wake = undefined;
        };
      },
      isTerminal: state =>
        state.status === 'completed' ||
        state.persisted === true ||
        (!['queued', 'running', 'waiting'].includes(state.status) &&
          !['pending', 'running'].includes(state.cleanupStatus)),
    });
    // Failure in another joined mode releases the caller to prepare its own requested result.
    if (run.status !== 'completed' && !run.persisted && !optionalPreparation)
      throw new Error(PLAYBACK_ERROR);
  } finally {
    stop();
  }
};
