import {
  type LessonPlaybackBlock,
  resolvePlaybackNarration,
} from '@shared/playback/lessonPlayback';
import type { PlaybackDecision } from '@shared/playback/lessonPlaybackObservations';
import { isRetiredLessonScene } from '@shared/playback/lessonScene';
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
  getLessonPlayback,
  LessonPlaybackRequestError,
  prepareLessonPlayback,
  reportLessonPlaybackStall,
  subscribeToPlaybackChanges,
  waitForLessonPlayback,
} from '../../services/openrouter/lesson/lessonPlaybackClient.ts';
import { downloadProjectAssetBytes } from '../../services/projects/assets/projectAssetClient.ts';
import { mergeRecordingAlignment, playbackTimeline } from '../../utils/reader/lessonPlayback.ts';
import {
  LessonPlaybackAudio,
  type PlaybackRecording,
} from '../../utils/reader/lessonPlaybackAudio.ts';
import {
  PLAYBACK_BUFFER_SECONDS,
  PLAYBACK_PREPARATION_CONCURRENCY,
  PlaybackPreparationQueue,
  playbackBufferIndexes,
  playbackLeadTimeMs,
  playbackServerPreparations,
  waitForPlaybackCancellation,
} from '../../utils/reader/lessonPlaybackBuffer.ts';
import { tracePlayback } from '../../utils/reader/playbackTrace.ts';

type Playback = { lessonKey: string; blocks: readonly LessonPlaybackBlock[] };
type PreparedPlayback = {
  block: LessonPlaybackBlock;
  voice: string;
  model: string;
  buffer: AudioBuffer;
  readyAt: number;
  blockIndex: number;
  requestedVoice: string;
  runId?: string;
};

function pruneReadyRecordings(
  ready: Map<string, PreparedPlayback>,
  keep: (recording: PreparedPlayback) => boolean
) {
  let seconds = 0;
  for (const [key, recording] of ready) {
    if (keep(recording)) seconds += recording.buffer.duration;
    else ready.delete(key);
  }
  return { bufferCount: ready.size, seconds };
}

function trimReadyForSeek(
  ready: Map<string, PreparedPlayback>,
  playback: Playback,
  { blockIndex, voice, speed }: { blockIndex: number; voice: string; speed: number }
) {
  const cached = ready.get(`${playback.lessonKey}:${blockIndex}:${voice}`);
  const timeline = playbackTimeline(playback.blocks, cached?.voice ?? voice, cached?.model);
  const keep = new Set([
    blockIndex - 1,
    blockIndex,
    ...playbackBufferIndexes(timeline, blockIndex, speed),
  ]);
  pruneReadyRecordings(ready, recording => keep.has(recording.blockIndex));
}

type PreparationRun = { runId: string; ownership: 'created' | 'joined' };
type PreparationRuns = {
  active?: PreparationRun;
  lastWaited?: PreparationRun;
  usingSavedAudioBeforeVisuals?: boolean;
};
type PreparationProgress = {
  stage: 'queue' | 'server' | 'download-decode' | 'visual-queue' | 'visuals';
  runs?: PreparationRuns;
};
type PreparationResponse = Awaited<ReturnType<typeof prepareLessonPlayback>>;
type RecordedPreparation = Exclude<PreparationResponse, { runId: string }>;
type PreparationListener = {
  signal: AbortSignal;
  decision: () => PlaybackDecision | undefined;
};
type SubmittedPreparation = {
  runs: PreparationRuns;
  listener: PreparationListener;
  result: Promise<RecordedPreparation>;
};

function preparationDetail(progress: PreparationProgress | undefined) {
  return { stage: progress?.stage, ...progress?.runs?.active };
}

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

/** Keep the active passage's visual stable while adopting saved visuals for future passages. */
function recordingTimingUpdate(incoming: Playback, activeBlockId?: string) {
  const byId = new Map(incoming.blocks.map(block => [block.id, block]));
  const merge = (block: LessonPlaybackBlock) => {
    const saved = byId.get(block.id);
    const aligned = mergeRecordingAlignment(block, saved);
    if (block.id === activeBlockId) return aligned;
    const prepared = saved?.prepared;
    if (
      !saved ||
      !(
        prepared?.textOnlyRanges?.length ||
        (prepared?.scene && !isRetiredLessonScene(prepared.scene))
      )
    )
      return aligned;
    if (block.prepared?.sections?.length && !prepared.sections?.length) return aligned;
    if (resolvePlaybackNarration(block).speech !== resolvePlaybackNarration(saved).speech)
      return aligned;
    const updated = {
      ...prepared,
      spokenMath: block.prepared?.spokenMath,
      fencedCode: block.prepared?.fencedCode,
    };
    return JSON.stringify(block.prepared) === JSON.stringify(updated)
      ? aligned
      : { ...aligned, prepared: updated };
  };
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

async function requestPreparation({
  requests,
  target,
  progress,
  signal,
  blockIndex,
  onSubmission,
  decision,
}: {
  requests: Map<string, SubmittedPreparation>;
  target: Parameters<typeof prepareLessonPlayback>[0];
  progress: PreparationProgress;
  signal: AbortSignal;
  blockIndex: number;
  onSubmission: () => void;
  decision: PreparationListener['decision'];
}) {
  const key = JSON.stringify([
    target.projectId,
    target.sectionId,
    target.lessonKey,
    target.blockId,
    target.voice,
  ]);
  const submitted = requests.get(key);
  const runs = submitted?.runs ?? {};
  const listener = submitted?.listener ?? { signal, decision };
  listener.signal = signal;
  listener.decision = decision;
  progress.runs = runs;
  if (submitted) onSubmission();
  const result =
    submitted?.result ??
    playbackServerPreparations.run(() => {
      onSubmission();
      const result = submitPreparation(target, runs, blockIndex, listener).finally(() =>
        requests.delete(key)
      );
      requests.set(key, { runs, listener, result });
      return result;
    }, signal);
  await waitForPlaybackCancellation(
    result.then(() => {}),
    signal
  );
  return result;
}

async function readSavedRecording(
  target: Parameters<typeof prepareLessonPlayback>[0],
  recorded: RecordedPreparation,
  listener: { signal: AbortSignal },
  serverSignal: AbortSignal
) {
  for (;;) {
    const signal = listener.signal;
    signal.throwIfAborted();
    const playback = await getLessonPlayback(target, serverSignal);
    if (signal !== listener.signal) continue;
    signal.throwIfAborted();
    if (playback.lessonKey !== target.lessonKey) throw new LessonPlaybackRequestError(409);
    const block = playback.blocks.find(block => block.id === target.blockId);
    if (
      block?.audio.some(audio => audio.voice === recorded.voice && audio.model === recorded.model)
    )
      return { ...recorded, block };
    return undefined;
  }
}

type PendingPreparation = Extract<PreparationResponse, { runId: string }>;

async function observePreparation({
  response,
  target,
  runs,
  blockIndex,
  signal,
  repeatedRun,
}: {
  response: PendingPreparation;
  target: Parameters<typeof prepareLessonPlayback>[0];
  runs: PreparationRuns;
  blockIndex: number;
  signal: AbortSignal;
  repeatedRun: boolean;
}) {
  const run: PreparationRun = {
    runId: response.runId,
    ownership: response.created ? 'created' : 'joined',
  };
  runs.lastWaited = run;
  if (response.visualOnly && response.recorded) {
    runs.usingSavedAudioBeforeVisuals = true;
    return response.recorded;
  }
  runs.active = run;
  const attachedAt = performance.now();
  try {
    await waitForLessonPlayback(response.runId, target.projectId, signal, {
      optionalPreparation: response.voice !== target.voice || response.visualOnly,
      allowEarlyPersistence:
        !repeatedRun && (response.audioCheckpoint ?? response.created === true),
      ...(repeatedRun && { waitBeforeFirstRead: true }),
    });
    tracePlayback('preparation', blockIndex, attachedAt, {
      stage: 'server',
      ...run,
      outcome: 'server-released',
    });
  } catch (error) {
    tracePlayback('preparation', blockIndex, attachedAt, {
      stage: 'server',
      ...run,
      outcome: 'failed',
    });
    if (!response.recorded) throw error;
    console.warn('Lesson visual preparation failed; retaining the saved recording.', error);
    return response.recorded;
  }
}

async function submitPreparation(
  target: Parameters<typeof prepareLessonPlayback>[0],
  runs: PreparationRuns,
  blockIndex: number,
  listener: PreparationListener
) {
  const serverSignal = new AbortController().signal;
  const observedRunIds = new Set<string>();
  let requestSignal = listener.signal;
  const request = () => {
    requestSignal = listener.signal;
    requestSignal.throwIfAborted();
    return prepareLessonPlayback(
      { ...target, decision: () => listener.decision() },
      undefined,
      () => {
        requestSignal = listener.signal;
        requestSignal.throwIfAborted();
      }
    );
  };
  let response = await request();
  while ('runId' in response || requestSignal !== listener.signal) {
    if ('runId' in response) {
      const repeatedRun = observedRunIds.has(response.runId);
      observedRunIds.add(response.runId);
      const recorded = await observePreparation({
        response,
        target,
        runs,
        blockIndex,
        signal: serverSignal,
        repeatedRun,
      });
      runs.active = undefined;
      if (recorded) {
        const saved =
          requestSignal === listener.signal
            ? recorded
            : await readSavedRecording(target, recorded, listener, serverSignal);
        if (saved) return saved;
      }
    }
    // Complete the cache lookup before releasing the slot to later passages.
    response = await request();
  }
  return response;
}

/** Schedules decoded passages on one audio clock. Server work outlives its local listeners. */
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
  const submitted = useRef(new Map<string, SubmittedPreparation>());
  const pending = useRef(
    new Map<string, { task: Promise<PreparedPlayback | null>; progress: PreparationProgress }>()
  );
  const visualTail = useRef<Promise<void> | undefined>(undefined);
  const advance = useRef<() => void>(() => {});
  const refill = useRef<() => Promise<unknown>>(() => Promise.resolve());
  const preparationController = useRef<AbortController | null>(null);
  const prefetchFailed = useRef(false);
  const intent = useRef({ playing: false, index: 0, epoch: 0 });
  const sessionId = useRef<string | undefined>(undefined);
  const ready = useRef(new Map<string, PreparedPlayback>());
  const appendedThrough = useRef<number | undefined>(undefined);
  const lastPassage = useRef(-1);
  const stalled = useRef<{
    at: number;
    blockIndex: number;
    progress: ReturnType<typeof preparationDetail>;
  } | null>(null);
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
  const playbackRefresh = useRef<Partial<Record<'revision' | 'identity', AbortController>>>({});
  const resetForLesson = useCallback(
    (playback: Playback) => {
      ready.current.clear();
      intent.current.epoch++;
      preparationController.current?.abort(new PlaybackPreparationAbort('lesson-changed'));
      intent.current.index = 0;
      targetPosition.current = { offset: 0, relative: false };
      intent.current.playing = false;
      loadedVoice.current = null;
      playbackRef.current = playback;
      getAudio().pause();
      setLessonKey(playback.lessonKey);
      setBlocks(playback.blocks);
      setIndex(0);
      setTime(0);
      setDuration(0);
      setPlaying(false);
      setLoading(false);
      setFailed(false);
    },
    [getAudio]
  );
  const refreshPlayback = useCallback(
    (identityOnly = false) => {
      const lessonKey = playbackRef.current?.lessonKey;
      if (!lessonKey) return;
      const reason = identityOnly ? 'identity' : 'revision';
      playbackRefresh.current[reason]?.abort();
      const request = new AbortController();
      playbackRefresh.current[reason] = request;
      void getLessonPlayback({ projectId, sectionId }, request.signal)
        .then(incoming => {
          const playback = playbackRef.current;
          if (request.signal.aborted || playback?.lessonKey !== lessonKey) return;
          if (incoming.lessonKey !== lessonKey) {
            if (!loadedVoice.current && intent.current.index === 0 && intent.current.playing) {
              ready.current.clear();
              playbackRef.current = incoming;
            } else resetForLesson(incoming);
            return;
          }
          if (identityOnly) return;
          latestRecordingTimings.current = incoming;
          const position = getAudio().activePosition;
          const activeBlockId = position ? playback.blocks[position.index]?.id : undefined;
          const update = recordingTimingUpdate(incoming, activeBlockId);
          for (const [key, prepared] of ready.current) {
            const block = update.merge(prepared.block);
            if (block !== prepared.block) ready.current.set(key, { ...prepared, block });
          }
          playbackRef.current = { ...playback, blocks: update.blocks(playback.blocks) };
          setBlocks(update.blocks);
        })
        .catch(error => {
          if (!request.signal.aborted) console.warn('Could not refresh recording timing.', error);
        });
    },
    [getAudio, projectId, resetForLesson, sectionId]
  );
  useEffect(() => {
    const refreshRequests = playbackRefresh.current;
    const stop = subscribeToPlaybackChanges(projectId, refreshPlayback);
    return () => {
      stop();
      for (const request of Object.values(refreshRequests)) request.abort();
    };
  }, [projectId, refreshPlayback]);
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
        const retainFrom = position.index - 1;
        audio.evictBefore(retainFrom);
        const retainedPcm = pruneReadyRecordings(
          recordingCache,
          recording => recording.blockIndex >= retainFrom
        );
        const latestRevision = latestRecordingTimings.current;
        const playback = playbackRef.current;
        if (playback) {
          if (latestRevision?.lessonKey === playback.lessonKey) {
            const update = recordingTimingUpdate(latestRevision);
            playbackRef.current = { ...playback, blocks: update.blocks(playback.blocks) };
            setBlocks(update.blocks);
          }
        }
        const now = performance.now();
        const prepared = ready.current.get(
          `${playbackRef.current?.lessonKey}:${position.index}:${latest.current.voice}`
        );
        tracePlayback('passage', position.index, now, {
          retainedPcmSeconds: retainedPcm.seconds,
          retainedPcmBufferCount: retainedPcm.bufferCount,
          readyAheadMs:
            (stalled.current?.at ?? now - (elapsed / latest.current.speed) * 1000) -
            (prepared?.readyAt ?? now),
          durationSeconds: position.duration,
          runId: prepared?.runId,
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
      const playback = playbackRef.current;
      if (playback && next < playback.blocks.length) {
        const progress = pending.current.get(
          `${sessionIntent.epoch}:${next}:${latest.current.voice}`
        )?.progress;
        const detail = preparationDetail(progress);
        const at = performance.now();
        stalled.current = { at, blockIndex: next, progress: detail };
        tracePlayback('stall', next, at, { ...detail, outcome: 'waiting' });
        let readyAheadSeconds = 0;
        for (let index = next; index < playback.blocks.length; index++) {
          const recording = ready.current.get(
            `${playback.lessonKey}:${index}:${latest.current.voice}`
          );
          if (!recording) break;
          readyAheadSeconds += recording.buffer.duration / latest.current.speed;
        }
        sessionId.current ??= globalThis.crypto?.randomUUID?.();
        if (sessionId.current) {
          void reportLessonPlaybackStall(
            { projectId, sectionId },
            {
              sessionId: sessionId.current,
              epoch: sessionIntent.epoch,
              blockIndex: next,
              lessonKey: playback.lessonKey,
              boundaryAtMs: Date.now(),
              readyAheadSeconds,
              blockedRunId: detail.runId,
              stage: detail.stage,
            }
          ).catch(() => {});
        }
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
  }, [audioSessionRef, getAudio, projectId, sectionId]);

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
      timeline,
    }: {
      blockIndex: number;
      requestedVoice: string;
      epoch: number;
      signal: AbortSignal;
      timeline?: ReturnType<typeof playbackTimeline>;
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
      const media = queue.current.run(async () => {
        timing.queueMs = performance.now() - queuedAt;
        signal.throwIfAborted();
        if (epoch !== intent.current.epoch) return null;
        const target = { projectId, sectionId };
        const requests = submitted.current;
        let playback = playbackRef.current ?? (await loadPlayback(signal));
        let requestedAt = performance.now();
        const onSubmission = () => {
          if (progress.stage !== 'queue') return;
          requestedAt = performance.now();
          timing.queueMs = requestedAt - queuedAt;
          progress.stage = 'server';
        };
        const decision = (): PlaybackDecision | undefined => {
          sessionId.current ??= globalThis.crypto?.randomUUID?.();
          if (!sessionId.current) return undefined;
          const stall = stalled.current?.blockIndex === blockIndex ? stalled.current : null;
          let leadTimeMs: number | null = null;
          if (intent.current.playing) {
            if (stall) leadTimeMs = stall.at - performance.now();
            else if (blockIndex === intent.current.index) leadTimeMs = 0;
            else
              leadTimeMs = playbackLeadTimeMs(
                getAudio().activePosition,
                timeline,
                blockIndex,
                latest.current.speed
              );
          }
          return {
            sessionId: sessionId.current,
            epoch,
            blockIndex,
            leadTimeMs,
            horizonSeconds: PLAYBACK_BUFFER_SECONDS,
            concurrency: PLAYBACK_PREPARATION_CONCURRENCY,
            queueWaitMs: timing.queueMs,
          };
        };
        const request = async () => {
          const block = playback.blocks[blockIndex];
          if (!block) throw new Error('Playback block missing');
          const requestTarget = {
            ...target,
            blockId: block.id,
            lessonKey: playback.lessonKey,
            voice: requestedVoice,
          };
          return requestPreparation({
            requests,
            target: requestTarget,
            progress,
            signal,
            blockIndex,
            onSubmission,
            decision,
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
            if (playback.lessonKey !== playbackRef.current?.lessonKey) ready.current.clear();
            if (!loadedVoice.current && intent.current.index === 0) {
              playbackRef.current = playback;
              setLessonKey(playback.lessonKey);
              return blockIndex === 0 ? request() : null;
            }
            // A regenerated lesson cannot share the old recording's captions or note anchors.
            resetForLesson(playback);
            return null;
          }
        };
        const result = await requestCurrent();
        if (result && progress.runs?.usingSavedAudioBeforeVisuals && isCurrentLesson(playback))
          refreshPlayback(true);
        signal.throwIfAborted();
        if (!result || !isCurrentLesson(playback)) return null;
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
      const task = media.then(media => {
        if (!media) return null;
        const { playback, result, buffer } = media;
        signal.throwIfAborted();
        if (!isCurrentLesson(playback)) return null;
        let preparedBlock: LessonPlaybackBlock = result.block;
        const latestTimings = latestRecordingTimings.current;
        if (latestTimings?.lessonKey === playback.lessonKey) {
          preparedBlock = recordingTimingUpdate(latestTimings).merge(preparedBlock);
        }
        const readyAt = performance.now();
        const prepared = {
          ...result,
          block: preparedBlock,
          buffer,
          readyAt,
          blockIndex,
          requestedVoice,
          runId: progress.runs?.lastWaited?.runId,
        };
        if (blockIndex >= intent.current.index - 1 && requestedVoice === latest.current.voice)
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
        // A queued drawing needs its block and can release the decoded PCM immediately.
        const visualBlock = task.then(
          prepared => prepared?.block,
          () => undefined
        );
        visualTail.current = Promise.resolve(visualTail.current)
          .then(async () => {
            const block = await visualBlock;
            if (block && !signal.aborted) {
              await waitForPlaybackCancellation(prepareVisuals([block], signal), signal);
            }
          })
          .catch(error => {
            if (!signal.aborted) console.warn('Could not prepare playback drawings.', error);
          });
      }
      pending.current.set(pendingKey, { task, progress });
      // During playback, retain failed tasks until the next user attempt to prevent automatic retries.
      void task.then(
        prepared => {
          tracePlayback('preparation', blockIndex, queuedAt, {
            ...timing,
            ...preparationDetail(progress),
            ...(prepared && progress.runs?.lastWaited),
            outcome: prepared ? 'ready' : 'superseded',
          });
          pending.current.delete(pendingKey);
        },
        () => {
          const abort = signal.reason;
          tracePlayback('preparation', blockIndex, queuedAt, {
            ...timing,
            ...preparationDetail(progress),
            outcome: signal.aborted ? 'cancelled' : 'failed',
            cancellationCause: abort instanceof PlaybackPreparationAbort ? abort.cause : undefined,
          });
          if (!started.current) pending.current.delete(pendingKey);
        }
      );
      return task;
    },
    [getAudio, loadPlayback, prepareVisuals, projectId, refreshPlayback, resetForLesson, sectionId]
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

  const bufferedRecordings = useCallback((from = intent.current.index) => {
    const playback = playbackRef.current;
    const recordings: PlaybackRecording[] = [];
    if (!playback) return recordings;
    for (let index = from; index < playback.blocks.length; index++) {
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
      const timeline = playbackTimeline(
        playback.blocks,
        profile?.voice ?? requestedVoice,
        profile?.model
      );
      const indexes = playbackBufferIndexes(timeline, intent.current.index, latest.current.speed);
      await Promise.all(
        indexes.map(async blockIndex => {
          await prepare({ blockIndex, requestedVoice, epoch, signal, timeline });
          if (
            signal.aborted ||
            epoch !== intent.current.epoch ||
            appendedThrough.current === undefined
          )
            return;
          const suffix = bufferedRecordings(appendedThrough.current + 1);
          const last = suffix.at(-1);
          if (!last) return;
          // Reserve the contiguous suffix once, even when several preparations resolve together.
          appendedThrough.current = last.index;
          await getAudio().append(suffix);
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
      appendedThrough.current = undefined;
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
        const playback = await loadPlayback(signal);
        signal.throwIfAborted();
        setLessonKey(playback.lessonKey);
        const startingKey = playback.lessonKey;
        if (trigger === 'seek' || blockIndex === 0)
          trimReadyForSeek(ready.current, playback, {
            blockIndex,
            voice: requestedVoice,
            speed: latest.current.speed,
          });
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
        const recordings = bufferedRecordings();
        await audio.start(recordings, position, latest.current.speed, signal);
        if (!isCurrentStart()) return;
        appendedThrough.current = recordings.at(-1)?.index;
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
    void getAudio().changeSpeed(speed);
    void refill.current();
  }, [getAudio, speed]);
  useEffect(() => {
    if (previousVoice.current === voice) return;
    previousVoice.current = voice;
    for (const [key, recording] of ready.current) {
      if (recording.requestedVoice !== voice) ready.current.delete(key);
    }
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
    const position = loadedVoice.current ? audioRef.current?.position : undefined;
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
    readRetainedPcm: () => ({
      bufferCount: ready.current.size,
      seconds: Array.from(ready.current.values()).reduce(
        (sum, recording) => sum + recording.buffer.duration,
        0
      ),
    }),
  };
}
