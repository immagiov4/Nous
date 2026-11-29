import type { LessonPlaybackBlock } from '@shared/lessonPlayback';
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  cancelLessonPlaybackPreparation,
  getLessonPlayback,
  LessonPlaybackRequestError,
  prepareLessonPlayback,
  subscribeToPlaybackChanges,
  waitForLessonPlayback,
} from '../../services/openrouter/lessonPlaybackClient.ts';
import { downloadProjectAssetBytes } from '../../services/projects/projectAssetClient.ts';
import { mergeRecordingAlignment, playbackTimeline } from '../../utils/reader/lessonPlayback.ts';
import {
  LessonPlaybackAudio,
  type PlaybackRecording,
} from '../../utils/reader/lessonPlaybackAudio.ts';
import {
  PLAYBACK_PREPARATION_CONCURRENCY,
  PlaybackPreparationQueue,
  playbackBufferIndexes,
  waitForPlaybackCancellation,
} from '../../utils/reader/lessonPlaybackBuffer.ts';
import { tracePlayback } from '../../utils/reader/playbackTrace.ts';
import { loadSceneIconNodes } from '../../utils/visuals/sceneIconNodes.ts';

// Approved product limit: a retry waits this long for an owned cancellation, then offers Riprova.
const PLAYBACK_CANCELLATION_WAIT_MS = 10_000;
type OwnedCancellation = { pending: Promise<void>; controller: AbortController };
// A player can close before its owned server cancellation settles.
const playbackCancellations = new Map<string, OwnedCancellation>();

type Playback = { lessonKey: string; blocks: readonly LessonPlaybackBlock[] };
type RecordedPlaybackResult = Extract<
  Awaited<ReturnType<typeof prepareLessonPlayback>>,
  { block: unknown }
>;
type PreparedPlayback = {
  block: LessonPlaybackBlock;
  voice: string;
  model: string;
  buffer: AudioBuffer;
  readyAt: number;
  runId?: string;
};

type PreparationProgress = {
  stage:
    | 'queue'
    | 'previous-cancellation'
    | 'server'
    | 'download-decode'
    | 'visual-queue'
    | 'visuals';
  runId?: string;
  ownership?: 'created' | 'joined';
};

type PlaybackCancellationCause =
  | 'audio-error'
  | 'close'
  | 'finished'
  | 'lesson-changed'
  | 'pause'
  | 'preparation-failed'
  | 'prewarm-failed'
  | 'replaced'
  | 'seek'
  | 'voice-changed';
type PlaybackStartTrigger = 'first-play' | 'automatic' | 'replaced' | 'seek' | 'voice-changed';

class PlaybackPreparationAbort extends DOMException {
  constructor(readonly cause: PlaybackCancellationCause) {
    super(cause, 'AbortError');
  }
}

/** Merge timing revisions without replacing unchanged lesson or recording content. */
function recordingTimingUpdate(incoming: Playback) {
  const byId = new Map(incoming.blocks.map(block => [block.id, block]));
  const merge = (block: LessonPlaybackBlock) => mergeRecordingAlignment(block, byId.get(block.id));
  return {
    merge,
    blocks: (current: readonly LessonPlaybackBlock[]) => {
      const next = current.map(merge);
      return next.some((block, index) => block !== current[index]) ? next : current;
    },
  };
}

/** Resumes the audio clock synchronously inside the opening or play gesture. */
export function unlockLessonPlaybackAudio(audio: LessonPlaybackAudio) {
  void audio.unlock().catch(error => console.error('Lesson audio unlock failed', error));
}

/** A creation response must remain observable so a late owned run can still be cancelled. */
async function requestPreparation({
  target,
  signal,
  cancellations,
  key,
  projectId,
  onLateCancellation,
}: {
  target: Parameters<typeof prepareLessonPlayback>[0];
  signal: AbortSignal;
  cancellations: Map<string, OwnedCancellation>;
  key: string;
  projectId: string;
  onLateCancellation: (runId: string) => void;
}) {
  const pending = prepareLessonPlayback(target);
  const cancel = () => {
    trackCancellation(cancellations, key, cancellationSignal =>
      pending.then(async result => {
        if ('runId' in result && result.created) {
          onLateCancellation(result.runId);
          await cancelLessonPlaybackPreparation(result.runId, projectId, cancellationSignal);
        }
      })
    );
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await waitForPlaybackCancellation(
      pending.then(() => {}),
      signal
    );
    return await pending;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

function trackCancellation(
  cancellations: Map<string, OwnedCancellation>,
  key: string,
  cancel: (signal: AbortSignal) => Promise<void>
) {
  const previous = cancellations.get(key);
  const controller = previous?.controller ?? new AbortController();
  // Start independently, but retain ownership even if an earlier cancellation fails.
  const cancellation = {
    pending: Promise.allSettled([previous?.pending, cancel(controller.signal)]).then(results => {
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    }),
    controller,
  };
  cancellations.set(key, cancellation);
  void cancellation.pending
    .finally(() => {
      if (cancellations.get(key) === cancellation) {
        controller.abort();
        cancellations.delete(key);
      }
    })
    .catch(error => console.error('Lesson playback cancellation failed', error));
}

/** Owns run cancellation and retains a saved recording when visual preparation fails. */
async function waitForPreparation({
  runId,
  projectId,
  signal,
  created,
  visualOnly,
  cancellations,
  key,
  recorded,
}: {
  recorded?: RecordedPlaybackResult;
  runId: string;
  projectId: string;
  signal: AbortSignal;
  created?: boolean;
  visualOnly?: boolean;
  cancellations: Map<string, OwnedCancellation>;
  key: string;
}) {
  const cancel = () => {
    trackCancellation(cancellations, key, cancellationSignal =>
      cancelLessonPlaybackPreparation(runId, projectId, cancellationSignal)
    );
  };
  if (created) signal.addEventListener('abort', cancel, { once: true });
  try {
    await waitForLessonPlayback(runId, projectId, signal, visualOnly);
  } catch (error) {
    signal.throwIfAborted();
    if (!recorded) throw error;
    console.warn('Lesson visual preparation failed; retaining the saved recording.', error);
    return recorded;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/** Owns cancellable preparation and schedules decoded passages on one audio clock. */
export function useLessonPlayback({
  projectId,
  sectionId,
  voice,
  speed,
  initialBlocks,
  prewarm = false,
  audioSessionRef,
  prepareVisuals,
}: {
  projectId: string;
  sectionId: string;
  voice: string;
  speed: number;
  initialBlocks: LessonPlaybackBlock[];
  prewarm?: boolean;
  audioSessionRef?: RefObject<LessonPlaybackAudio>;
  prepareVisuals?: (blocks: readonly LessonPlaybackBlock[], signal: AbortSignal) => Promise<void>;
}) {
  const [lessonKey, setLessonKey] = useState<string>();
  const [blocks, setBlocks] = useState<readonly LessonPlaybackBlock[]>(initialBlocks);
  const [index, setIndex] = useState(0);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [seekRevision, setSeekRevision] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const audioRef = useRef<LessonPlaybackAudio | null>(null);
  const getAudio = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) throw new Error('Playback audio must be mounted');
    return audio;
  }, []);
  const playbackRef = useRef<Playback | null>(null);
  const playbackRequest = useRef<{ signal: AbortSignal; pending: Promise<Playback> } | null>(null);
  const latestRecordingTimings = useRef<Playback | null>(null);
  const queue = useRef(new PlaybackPreparationQueue());
  const pending = useRef(
    new Map<string, { task: Promise<PreparedPlayback | null>; progress: PreparationProgress }>()
  );
  const visualTail = useRef<Promise<void> | undefined>(undefined);
  const advance = useRef<() => void>(() => {});
  const refill = useRef<() => Promise<unknown>>(() => Promise.resolve());
  const preparationController = useRef<AbortController | null>(null);
  const prefetchFailed = useRef(false);
  const intent = useRef({ playing: false, index: 0, epoch: 0 });
  const ready = useRef(new Map<string, PreparedPlayback>());
  const lastPassage = useRef(-1);
  const stalled = useRef<{ at: number; progress?: PreparationProgress } | null>(null);
  useEffect(() => {
    let controller: AbortController | undefined;
    const refresh = () => {
      if (!playbackRef.current) return;
      controller?.abort();
      const request = new AbortController();
      controller = request;
      void getLessonPlayback({ projectId, sectionId }, request.signal)
        .then(incoming => {
          if (request.signal.aborted || incoming.lessonKey !== playbackRef.current?.lessonKey)
            return;
          latestRecordingTimings.current = incoming;
          const update = recordingTimingUpdate(incoming);
          for (const [key, prepared] of ready.current) {
            const block = update.merge(prepared.block);
            if (block !== prepared.block) ready.current.set(key, { ...prepared, block });
          }
          playbackRef.current = {
            ...playbackRef.current,
            blocks: update.blocks(playbackRef.current.blocks),
          };
          setBlocks(update.blocks);
        })
        .catch(error => {
          if (!request.signal.aborted) console.warn('Could not refresh recording timing.', error);
        });
    };
    const stop = subscribeToPlaybackChanges(projectId, refresh);
    return () => {
      stop();
      controller?.abort();
    };
  }, [projectId, sectionId]);
  const isCurrentAttempt = useCallback(
    (epoch: number, signal: AbortSignal) => epoch === intent.current.epoch && !signal.aborted,
    []
  );

  const [resolvedVoices, setResolvedVoices] = useState(
    () => new Map<string, { voice: string; model: string }>()
  );
  const started = useRef(false);
  const activeStart = useRef(0);
  const previousVoice = useRef(voice);
  const loadedVoice = useRef<string | null>(null);
  const targetPosition = useRef({ offset: 0, relative: false });
  const latest = useRef({ voice, speed });
  useLayoutEffect(() => {
    latest.current = { voice, speed };
  }, [voice, speed]);

  const audioLifecycle = useRef({ generation: 0 });
  useLayoutEffect(() => {
    const lifecycleState = audioLifecycle.current;
    const lifecycle = ++lifecycleState.generation;
    audioRef.current ??= audioSessionRef?.current ?? new LessonPlaybackAudio();
    const audio = getAudio();
    const sessionIntent = intent.current;
    const recordingCache = ready.current;
    audio.onPosition = position => {
      if (lastPassage.current !== position.index) {
        // A user start can begin at a seek offset; only continuous boundaries have elapsed audio.
        const elapsed = lastPassage.current < 0 ? 0 : position.time;
        lastPassage.current = position.index;
        const now = performance.now();
        const prepared = ready.current.get(
          `${playbackRef.current?.lessonKey}:${position.index}:${latest.current.voice}`
        );
        if (prepared)
          tracePlayback('passage', position.index, now, {
            readyAheadMs:
              (stalled.current?.at ?? now - (elapsed / latest.current.speed) * 1000) -
              prepared.readyAt,
            durationSeconds: position.duration,
            runId: prepared.runId,
          });
        if (stalled.current) {
          tracePlayback('stall', position.index, stalled.current.at, {
            ...stalled.current.progress,
            runIdAtBoundary: stalled.current.progress?.runId,
            runId: prepared?.runId ?? stalled.current.progress?.runId,
            outcome: 'resumed',
          });
          stalled.current = null;
        }
      }
      sessionIntent.index = position.index;
      setIndex(position.index);
      setTime(position.time);
      setDuration(position.duration);
      void refill.current();
    };
    audio.onEnded = () => {
      const next = sessionIntent.index + 1;
      if (next < (playbackRef.current?.blocks.length ?? 0)) {
        const progress = pending.current.get(
          `${sessionIntent.epoch}:${next}:${latest.current.voice}`
        )?.progress;
        const at = performance.now();
        stalled.current = { at, progress: progress ? { ...progress } : undefined };
        tracePlayback('stall', next, at, { ...progress, outcome: 'waiting' });
      }
      advance.current();
    };
    audio.onError = () => {
      preparationController.current?.abort(new PlaybackPreparationAbort('audio-error'));
      sessionIntent.playing = false;
      setPlaying(false);
      setLoading(false);
      setFailed(true);
    };
    return () => {
      preparationController.current?.abort(new PlaybackPreparationAbort('close'));
      sessionIntent.epoch++;
      sessionIntent.playing = false;
      audio.pause();
      audio.onPosition = null;
      audio.onEnded = null;
      audio.onError = null;
      recordingCache.clear();
      // React can reconnect the same effect in development before this microtask runs.
      queueMicrotask(() => {
        if (!audioSessionRef && lifecycleState.generation === lifecycle) audio.close();
      });
    };
  }, [audioSessionRef, getAudio]);

  const beginPlaybackAttempt = useCallback(
    (continuing = false, cause: PlaybackCancellationCause = 'replaced') => {
      if (
        continuing &&
        preparationController.current &&
        !preparationController.current.signal.aborted
      )
        return { epoch: intent.current.epoch, signal: preparationController.current.signal };
      stalled.current = null;
      prefetchFailed.current = false;
      pending.current.clear();
      visualTail.current = undefined;
      preparationController.current?.abort(new PlaybackPreparationAbort(cause));
      const controller = new AbortController();
      preparationController.current = controller;
      return { epoch: ++intent.current.epoch, signal: controller.signal };
    },
    []
  );

  const loadPlayback = useCallback(
    (signal: AbortSignal) => {
      if (playbackRef.current) return Promise.resolve(playbackRef.current);
      if (playbackRequest.current?.signal === signal) return playbackRequest.current.pending;
      const pending = getLessonPlayback({ projectId, sectionId }, signal).then(playback => {
        signal.throwIfAborted();
        playbackRef.current = playback;
        return playback;
      });
      playbackRequest.current = { signal, pending };
      return pending;
    },
    [projectId, sectionId]
  );

  const prepare = useCallback(
    ({
      blockIndex,
      requestedVoice,
      epoch,
      signal,
    }: {
      blockIndex: number;
      requestedVoice: string;
      epoch: number;
      signal: AbortSignal;
    }) => {
      const cached =
        playbackRef.current &&
        ready.current.get(`${playbackRef.current.lessonKey}:${blockIndex}:${requestedVoice}`);
      if (cached) return Promise.resolve(cached);
      const pendingKey = `${epoch}:${blockIndex}:${requestedVoice}`;
      const existing = pending.current.get(pendingKey);
      if (existing) return existing.task;
      const queuedAt = performance.now();
      const progress: PreparationProgress = { stage: 'queue' };
      const timing: Record<string, number> = {};
      const isCurrentLesson = (playback: Playback) =>
        playbackRef.current?.lessonKey === playback.lessonKey;
      const reportLateCancellation = (runId: string) => {
        const abort = signal.reason;
        tracePlayback('preparation', blockIndex, queuedAt, {
          stage: 'server',
          runId,
          ownership: 'created',
          outcome: 'cancellation-requested',
          cancellationCause: abort instanceof PlaybackPreparationAbort ? abort.cause : undefined,
        });
      };
      const media = queue.current.run(async () => {
        timing.queueMs = performance.now() - queuedAt;
        signal.throwIfAborted();
        if (epoch !== intent.current.epoch) return null;
        const target = { projectId, sectionId };
        let playback = playbackRef.current ?? (await loadPlayback(signal));
        const preparationKey = () =>
          `${projectId}:${sectionId}:${playback.lessonKey}:${blockIndex}`;
        progress.stage = 'previous-cancellation';
        const cancellationAt = performance.now();
        await waitForPlaybackCancellation(
          playbackCancellations.get(preparationKey())?.pending,
          signal,
          PLAYBACK_CANCELLATION_WAIT_MS
        );
        signal.throwIfAborted();
        const requestedAt = performance.now();
        timing.previousCancellationMs = requestedAt - cancellationAt;
        progress.stage = 'server';
        const request = () => {
          const block = playback.blocks[blockIndex];
          if (!block) throw new Error('Playback block missing');
          return requestPreparation({
            target: {
              ...target,
              blockId: block.id,
              lessonKey: playback.lessonKey,
              voice: requestedVoice,
            },
            signal,
            cancellations: playbackCancellations,
            key: preparationKey(),
            projectId,
            onLateCancellation: reportLateCancellation,
          });
        };
        const requestCurrent = async () => {
          signal.throwIfAborted();
          try {
            return await request();
          } catch (error) {
            if (!(error instanceof LessonPlaybackRequestError) || error.status !== 409) throw error;
            signal.throwIfAborted();
            playback = await getLessonPlayback(target, signal);
            signal.throwIfAborted();
            if (!loadedVoice.current && intent.current.index === 0) {
              playbackRef.current = playback;
              setLessonKey(playback.lessonKey);
              return blockIndex === 0 ? request() : null;
            }
            // A regenerated lesson cannot share the old recording's captions or note anchors.
            intent.current.epoch++;
            preparationController.current?.abort(new PlaybackPreparationAbort('lesson-changed'));
            intent.current.index = 0;
            targetPosition.current = { offset: 0, relative: false };
            intent.current.playing = false;
            loadedVoice.current = null;
            playbackRef.current = playback;
            setLessonKey(playback.lessonKey);
            const audio = getAudio();
            audio.pause();
            setBlocks(playback.blocks);
            setIndex(0);
            setTime(0);
            setDuration(0);
            setPlaying(false);
            setLoading(false);
            return null;
          }
        };
        let result = await requestCurrent();
        signal.throwIfAborted();
        if (!result) return null;
        let lastWaitedRun: Pick<PreparationProgress, 'runId' | 'ownership'> = {};
        while ('runId' in result) {
          progress.runId = result.runId;
          progress.ownership = result.created ? 'created' : 'joined';
          const runAttachedAt = performance.now();
          const recorded = await waitForPreparation({
            runId: result.runId,
            created: result.created,
            recorded: result.recorded,
            visualOnly: result.visualOnly,
            projectId,
            signal,
            cancellations: playbackCancellations,
            key: preparationKey(),
          });
          signal.throwIfAborted();
          tracePlayback('preparation', blockIndex, runAttachedAt, {
            ...progress,
            outcome: 'server-released',
          });
          lastWaitedRun = { runId: progress.runId, ownership: progress.ownership };
          if (recorded) {
            result = recorded;
            break;
          }
          progress.runId = undefined;
          progress.ownership = undefined;
          result = await requestCurrent();
          signal.throwIfAborted();
          if (!result) return null;
        }
        if (!isCurrentLesson(playback)) return null;
        Object.assign(progress, lastWaitedRun);
        const deliveredAt = performance.now();
        timing.serverMs = deliveredAt - requestedAt;
        progress.stage = 'download-decode';
        const recording = result.block.audio.find(
          audio => audio.voice === result.voice && audio.model === result.model
        );
        if (!recording) throw new Error('Prepared playback audio missing');
        const bytes = await downloadProjectAssetBytes(projectId, recording.asset, signal);
        signal.throwIfAborted();
        if (!isCurrentLesson(playback)) return null;
        const buffer = await getAudio().decode(bytes);
        timing.downloadDecodeMs = performance.now() - deliveredAt;
        return { playback, result, buffer };
      }, signal);
      // Submit drawings in listening order even when later media finishes first.
      const precedingVisuals = visualTail.current;
      const task = media.then(async media => {
        if (!media) return null;
        const { playback, result, buffer } = media;
        signal.throwIfAborted();
        if (!isCurrentLesson(playback)) return null;
        const decodedAt = performance.now();
        let preparedBlock: LessonPlaybackBlock = result.block;
        progress.stage = 'visual-queue';
        await waitForPlaybackCancellation(precedingVisuals, signal);
        signal.throwIfAborted();
        if (!isCurrentLesson(playback)) return null;
        const drawingAt = performance.now();
        timing.visualQueueMs = drawingAt - decodedAt;
        progress.stage = 'visuals';
        await waitForPlaybackCancellation(prepareVisuals?.([preparedBlock], signal), signal);
        signal.throwIfAborted();
        if (!isCurrentLesson(playback)) return null;
        const latestTimings = latestRecordingTimings.current;
        if (latestTimings?.lessonKey === playback.lessonKey) {
          preparedBlock = mergeRecordingAlignment(
            preparedBlock,
            latestTimings.blocks.find(block => block.id === preparedBlock.id)
          );
        }
        const readyAt = performance.now();
        timing.visualMs = readyAt - drawingAt;
        const prepared = {
          ...result,
          block: preparedBlock,
          buffer,
          readyAt,
          runId: progress.runId,
        };
        ready.current.set(`${playback.lessonKey}:${blockIndex}:${requestedVoice}`, prepared);
        const profile = { voice: result.voice, model: result.model };
        setResolvedVoices(current => {
          const resolved = current.get(requestedVoice);
          if (resolved?.voice === profile.voice && resolved.model === profile.model) return current;
          return new Map(current).set(requestedVoice, profile);
        });
        // Preparations can overlap: merge into the latest lesson so a parallel one is not lost.
        const base = playbackRef.current ?? playback;
        const updated = {
          ...base,
          blocks: base.blocks.map(block => (block.id === preparedBlock.id ? preparedBlock : block)),
        };
        playbackRef.current = updated;
        setLessonKey(updated.lessonKey);
        setBlocks(updated.blocks);
        return prepared;
      });
      if (prepareVisuals) {
        // Failed media must not let a later drawing overtake the remaining earlier work.
        visualTail.current = Promise.allSettled([precedingVisuals, task]).then(() => {});
      }
      pending.current.set(pendingKey, { task, progress });
      // During playback, retain failed tasks until the next user attempt to prevent automatic retries.
      void task.then(
        prepared => {
          tracePlayback('preparation', blockIndex, queuedAt, {
            ...timing,
            ...progress,
            outcome: prepared ? 'ready' : 'superseded',
          });
          pending.current.delete(pendingKey);
        },
        () => {
          const abort = signal.reason;
          tracePlayback('preparation', blockIndex, queuedAt, {
            ...timing,
            ...progress,
            outcome: signal.aborted ? 'cancelled' : 'failed',
            cancellationCause: abort instanceof PlaybackPreparationAbort ? abort.cause : undefined,
          });
          if (!started.current) pending.current.delete(pendingKey);
        }
      );
      return task;
    },
    [getAudio, loadPlayback, prepareVisuals, projectId, sectionId]
  );

  useEffect(() => {
    if (!prewarm || !initialBlocks.length || started.current) return;
    const cause = previousVoice.current === voice ? 'replaced' : 'voice-changed';
    const { epoch, signal } = beginPlaybackAttempt(false, cause);
    const warm = async () => {
      const playback = await loadPlayback(signal);
      if (signal.aborted || !playback.blocks.length) return;
      const successors = playbackBufferIndexes(
        playbackTimeline(playback.blocks, voice),
        0,
        latest.current.speed
      );
      // A lesson left open without listening starts at most one wave of preparations.
      const indexes = [0, ...successors].slice(0, PLAYBACK_PREPARATION_CONCURRENCY);
      for (const blockIndex of indexes) {
        void prepare({ blockIndex, requestedVoice: voice, epoch, signal }).catch(error => {
          if (!signal.aborted) console.warn('Lesson playback prewarm failed', error);
        });
      }
    };
    void warm().catch(error => {
      if (!signal.aborted) {
        console.warn('Could not load lesson playback for prewarm', error);
        // A later Play can retry a failed background lookup.
        if (!started.current)
          preparationController.current?.abort(new PlaybackPreparationAbort('prewarm-failed'));
      }
    });
  }, [beginPlaybackAttempt, initialBlocks.length, loadPlayback, prepare, prewarm, voice]);

  const bufferedRecordings = useCallback(() => {
    const playback = playbackRef.current;
    const recordings: PlaybackRecording[] = [];
    if (!playback) return recordings;
    for (let index = intent.current.index; index < playback.blocks.length; index++) {
      const prepared = ready.current.get(`${playback.lessonKey}:${index}:${latest.current.voice}`);
      if (!prepared) break;
      recordings.push({ index, buffer: prepared.buffer });
    }
    return recordings;
  }, []);

  const fillBuffer = useCallback(
    async (epoch: number, signal: AbortSignal) => {
      const playback = playbackRef.current;
      if (!playback || signal.aborted || epoch !== intent.current.epoch) return;
      const requestedVoice = latest.current.voice;
      const profile = resolvedVoices.get(requestedVoice);
      const indexes = playbackBufferIndexes(
        playbackTimeline(playback.blocks, profile?.voice ?? requestedVoice, profile?.model),
        intent.current.index,
        latest.current.speed
      );
      await Promise.all(
        indexes.map(async blockIndex => {
          await prepare({ blockIndex, requestedVoice, epoch, signal });
          if (!signal.aborted && epoch === intent.current.epoch)
            await getAudio().append(bufferedRecordings());
        })
      );
    },
    [prepare, resolvedVoices, getAudio, bufferedRecordings]
  );
  const refillBuffer = useCallback(async () => {
    const controller = preparationController.current;
    if (
      !intent.current.playing ||
      !controller ||
      controller.signal.aborted ||
      prefetchFailed.current
    )
      return;
    const epoch = intent.current.epoch;
    try {
      await fillBuffer(epoch, controller.signal);
    } catch (error) {
      if (controller.signal.aborted || epoch !== intent.current.epoch) return;
      console.error('Lesson playback preparation failed', error);
      prefetchFailed.current = true;
      setFailed(true);
    }
  }, [fillBuffer]);
  useLayoutEffect(() => {
    refill.current = refillBuffer;
  }, [refillBuffer]);

  const stopPlayback = useCallback(
    (cause: PlaybackCancellationCause) => {
      const audio = getAudio();
      intent.current.epoch++;
      preparationController.current?.abort(new PlaybackPreparationAbort(cause));
      intent.current.playing = false;
      stalled.current = null;
      audio.pause();
      setPlaying(false);
      setLoading(false);
    },
    [getAudio]
  );
  const pause = useCallback(() => stopPlayback('pause'), [stopPlayback]);

  const start = useCallback(
    async function start(
      blockIndex: number,
      offset = 0,
      relative = false,
      trigger: PlaybackStartTrigger = 'replaced'
    ): Promise<void> {
      const audio = getAudio();
      const continuing = trigger === 'automatic' || trigger === 'first-play';
      started.current = true;
      const { epoch, signal } = beginPlaybackAttempt(
        continuing,
        trigger === 'automatic' || trigger === 'first-play' ? 'replaced' : trigger
      );
      const startId = ++activeStart.current;
      // A continuation shares preparation ownership, but owns its loading state.
      const isCurrentStart = () =>
        startId === activeStart.current && isCurrentAttempt(epoch, signal);
      const requestedVoice = latest.current.voice;
      lastPassage.current = -1;
      intent.current.index = blockIndex;
      targetPosition.current = { offset, relative };
      setIndex(blockIndex);
      setTime(offset);
      setDuration(0);
      setLoading(true);
      setFailed(false);
      audio.pause();
      loadedVoice.current = null;
      try {
        const visualAssets = loadSceneIconNodes().catch(error => {
          // Decorative paths can fail while the complete scene text remains available.
          console.error('Lesson scene icons could not be loaded.', error);
        });
        const playback = await loadPlayback(signal);
        signal.throwIfAborted();
        setLessonKey(playback.lessonKey);
        const startingKey = playback.lessonKey;
        const current = prepare({ blockIndex, requestedVoice, epoch, signal });
        void refill.current();
        // A ready recording bypasses preparation while preserving the active attempt.
        const prepared = await current;
        if (!isCurrentStart()) return;
        if (playbackRef.current?.lessonKey !== startingKey) return start(0);
        if (!prepared) return;
        const position = Math.min(
          relative ? offset * prepared.buffer.duration : offset,
          prepared.buffer.duration
        );
        setTime(position);
        setDuration(prepared.buffer.duration);
        targetPosition.current = { offset: position, relative: false };
        loadedVoice.current = requestedVoice;
        if (!intent.current.playing) {
          audio.select({ index: blockIndex, buffer: prepared.buffer }, position);
          return;
        }
        if (prepared.block.prepared?.scene) await visualAssets;
        if (!isCurrentStart()) return;
        if (trigger !== 'automatic') {
          const visualBlocks = playbackRef.current.blocks.map((block, index) =>
            index === blockIndex ? prepared.block : block
          );
          await waitForPlaybackCancellation(prepareVisuals?.(visualBlocks, signal), signal);
        }
        if (!isCurrentStart()) return;
        await audio.start(bufferedRecordings(), position, latest.current.speed, signal);
        if (!isCurrentStart()) return;
        setPlaying(true);
        void refill.current();
      } catch (error) {
        if (!isCurrentStart()) return;
        console.error('Lesson playback failed', error);
        stopPlayback('preparation-failed');
        setFailed(true);
      } finally {
        if (isCurrentStart()) setLoading(false);
      }
    },
    [
      bufferedRecordings,
      beginPlaybackAttempt,
      isCurrentAttempt,
      getAudio,
      stopPlayback,
      prepare,
      prepareVisuals,
      loadPlayback,
    ]
  );

  const play = useCallback(async () => {
    const audio = getAudio();
    unlockLessonPlaybackAudio(audio);
    const position = loadedVoice.current ? audio.position : null;
    intent.current.playing = true;
    const last = (playbackRef.current?.blocks.length ?? 0) - 1;
    if (position?.index === last && position.duration > 0 && position.time === position.duration) {
      await start(0);
      return;
    }
    const target = position ? { offset: position.time, relative: false } : targetPosition.current;
    await start(
      position?.index ?? intent.current.index,
      target.offset,
      target.relative,
      started.current ? 'replaced' : 'first-play'
    );
  }, [getAudio, start]);

  useEffect(() => {
    advance.current = () => {
      const next = intent.current.index + 1;
      if (next < (playbackRef.current?.blocks.length ?? 0)) void start(next, 0, false, 'automatic');
      else {
        stopPlayback('finished');
        // The audio clock has stopped at the end of the final passage. Keep that passage readable.
        const position = getAudio().position;
        if (position) setTime(position.time);
      }
    };
    return () => {
      advance.current = () => {};
    };
  }, [getAudio, start, stopPlayback]);

  useEffect(() => {
    getAudio().changeSpeed(speed);
    void refill.current();
  }, [getAudio, speed]);
  useEffect(() => {
    if (previousVoice.current === voice) return;
    previousVoice.current = voice;
    if (started.current) {
      const current = loadedVoice.current ? getAudio().position : null;
      const position = current
        ? { offset: current.duration > 0 ? current.time / current.duration : 0, relative: true }
        : targetPosition.current;
      void start(
        current?.index ?? intent.current.index,
        position.offset,
        position.relative,
        'voice-changed'
      );
    }
  }, [getAudio, start, voice]);

  const timeline = useMemo(() => {
    const resolved = resolvedVoices.get(voice);
    return playbackTimeline(blocks, resolved?.voice ?? voice, resolved?.model);
  }, [blocks, resolvedVoices, voice]);
  const readTime = useCallback(() => {
    // Child layout effects read the clock before the parent mounts its audio session.
    const position = audioRef.current?.position;
    if (!position) return 0;
    return position.index === index ? position.time : duration;
  }, [index, duration]);
  const readPosition = () => {
    const position = loadedVoice.current ? getAudio().position : null;
    if (position) return position;
    const { offset, relative } = targetPosition.current;
    return {
      index: intent.current.index,
      time: offset,
      duration: relative ? 1 : (timeline[intent.current.index]?.duration ?? 0),
    };
  };
  const elapsed = timeline.slice(0, index).reduce((sum, block) => sum + block.duration, 0) + time;
  const total = timeline.reduce((sum, block) => sum + block.duration, 0);
  const seek = (target: number) => {
    if (!started.current || !timeline.length) return;
    setSeekRevision(revision => revision + 1);
    if (target >= total) {
      stopPlayback('seek');
      void start(timeline.length - 1, 1, true);
      return;
    }
    let offset = Math.max(0, Math.min(total, target));
    let next = 0;
    while (next < timeline.length - 1 && offset >= timeline[next].duration) {
      offset -= timeline[next].duration;
      next++;
    }
    void start(next, offset, false, 'seek');
  };
  return {
    lessonKey,
    blocks,
    recording: blocks[index]?.audio.find(audio => {
      const resolved = resolvedVoices.get(voice);
      return audio.voice === resolved?.voice && audio.model === resolved.model;
    }),
    index,
    time,
    duration,
    elapsed,
    total,
    estimated: timeline.some(block => block.estimated),
    playing,
    loading,
    failed,
    play,
    pause,
    seek,
    readTime,
    seekRevision,
    readPosition,
  };
}
