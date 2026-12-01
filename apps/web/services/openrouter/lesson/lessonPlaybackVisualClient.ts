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
const prepareWithoutCancellation = new AbortController().signal;
const pending = new Map<string, { signal: AbortSignal; result: Promise<PreparedVisual> }>();

/** The durable block preparation owns paid work and persistence, independently of the mounted stage. */
export const prepareLessonPlaybackVisual = async (
  target: {
    projectId: string;
    sectionId: string;
    block: Pick<LessonPlaybackBlock, 'id' | 'speech'>;
    lessonKey?: string;
  },
  signal = prepareWithoutCancellation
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
  if (existing?.signal === signal) return existing.result;
  const sessionId = globalThis.crypto?.randomUUID?.();
  const submit = () => {
    const queuedAt = performance.now();
    return playbackServerPreparations.run(async () => {
      const queueWaitMs = performance.now() - queuedAt;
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
      return prepareLessonPlayback(request, signal, () => signal.throwIfAborted());
    }, signal);
  };
  const prepare = async () => {
    let result = await submit();
    while ('runId' in result) {
      await waitForLessonPlayback(result.runId, target.projectId, signal, {
        optionalPreparation: result.created === false && !result.visualOnly,
        allowEarlyPersistence: false,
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
  // Only HTTP admission uses a page slot. The stage can detach from polling.
  const result = prepare().finally(() => {
    if (pending.get(key)?.result === result) pending.delete(key);
  });
  pending.set(key, { signal, result });
  return result;
};
