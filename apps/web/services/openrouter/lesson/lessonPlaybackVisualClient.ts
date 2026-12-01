import {
  type LessonPlaybackBlock,
  resolvePlaybackNarration,
} from '@shared/playback/lessonPlayback';
import { isRetiredLessonScene } from '@shared/playback/lessonScene';
import {
  PLAYBACK_PREPARATION_CONCURRENCY,
  playbackServerPreparations,
} from '../../../utils/reader/lessonPlaybackBuffer.ts';
import { DEFAULT_TTS_VOICE } from '../../audio/voiceProfile.ts';
import {
  getLessonPlayback,
  prepareLessonPlayback,
  waitForLessonPlayback,
} from './lessonPlaybackClient.ts';

type PreparedVisual = NonNullable<LessonPlaybackBlock['prepared']>;
const pending = new Map<
  string,
  { listener: { signal: AbortSignal }; result: Promise<PreparedVisual> }
>();

/** The durable block preparation owns paid work and persistence, independently of the mounted stage. */
export const prepareLessonPlaybackVisual = async (
  target: {
    projectId: string;
    sectionId: string;
    block: LessonPlaybackBlock;
    lessonKey?: string;
  },
  signal = new AbortController().signal
): Promise<PreparedVisual> => {
  const playback = await getLessonPlayback(target, signal);
  signal.throwIfAborted();
  const block = playback.blocks.find(block => block.id === target.block.id);
  if (
    !block ||
    (target.lessonKey && target.lessonKey !== playback.lessonKey) ||
    resolvePlaybackNarration(block).speech !== target.block.speech
  )
    throw new Error('Playback visual source changed.');
  const key = JSON.stringify([target.projectId, target.sectionId, playback.lessonKey, block.id]);
  const existing = pending.get(key);
  if (existing) {
    existing.listener.signal = signal;
    return existing.result;
  }
  const listener = { signal };
  const queuedAt = performance.now();
  const prepare = async () => {
    const queueWaitMs = performance.now() - queuedAt;
    const sessionId = globalThis.crypto?.randomUUID?.();
    const request = {
      projectId: target.projectId,
      sectionId: target.sectionId,
      lessonKey: playback.lessonKey,
      blockId: block.id,
      voice: DEFAULT_TTS_VOICE,
      visualOnly: true,
      decision: sessionId
        ? () => ({
            sessionId,
            epoch: 0,
            blockIndex: playback.blocks.indexOf(block),
            leadTimeMs: null,
            horizonSeconds: 0,
            concurrency: PLAYBACK_PREPARATION_CONCURRENCY,
            queueWaitMs,
          })
        : undefined,
    };
    const submit = () => {
      listener.signal.throwIfAborted();
      return prepareLessonPlayback(request, undefined, () => listener.signal.throwIfAborted());
    };
    let result = await submit();
    while ('runId' in result) {
      await waitForLessonPlayback(result.runId, target.projectId, new AbortController().signal, {
        optionalPreparation: result.created === false && !result.visualOnly,
        allowEarlyPersistence: result.created === true,
      });
      result = await submit();
    }
    const prepared = result.block.prepared;
    if (
      !prepared ||
      (!prepared.textOnlyRanges?.length &&
        (!prepared.scene || isRetiredLessonScene(prepared.scene)))
    )
      throw new Error('Playback visual unavailable.');
    return prepared;
  };
  return playbackServerPreparations.run(() => {
    const active = pending.get(key);
    if (active) {
      active.listener.signal = signal;
      return active.result;
    }
    const result = prepare().finally(() => pending.delete(key));
    pending.set(key, { listener, result });
    return result;
  }, signal);
};
