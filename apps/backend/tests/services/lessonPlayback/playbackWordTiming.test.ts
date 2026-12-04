import { PlaybackWordAlignmentSchema } from '@shared/playback/lessonPlaybackSchema';
import {
  alignedRangeTime,
  alignedWordIndex,
  alignedWordTimes,
} from '@shared/playback/playbackWordTiming';
import { expect, test } from 'vitest';

test('keeps repeated Italian mathematical words distinct through forward and backward seek', () => {
  const speech = 'ics più ics uguale due ics';
  const times = alignedWordTimes(speech, 4, {
    status: 'aligned',
    onsets: [0.2, 0.6, 1.1, 1.8, 2.3, 3],
  });
  expect(times).toBeDefined();
  if (!times) throw new Error('Expected complete alignment');
  expect(alignedRangeTime(times, { start: 8, end: 11 })).toEqual({ start: 1.1, end: 1.8 });
  expect(alignedWordIndex(times, 3.2)).toBe(5);
  expect(alignedWordIndex(times, 0.7)).toBe(1);
});

test.each([
  [0.1],
  [0.4, 0.2],
  [-1, 0.3],
  [0.1, 4],
  [0.1, Number.NaN],
])('declines unusable alignment %j so consumers retain their estimated clock', (...onsets) => {
  expect(alignedWordTimes('due parole', 2, { status: 'aligned', onsets })).toBeUndefined();
});

test('preserves optional word ends through the saved alignment schema and uses them across pauses', () => {
  const alignment = PlaybackWordAlignmentSchema.parse({
    status: 'aligned',
    onsets: [0.1, 1.6],
    ends: [0.4, 1.9],
  });
  expect(alignedWordTimes('due parole', 2, alignment)?.map(word => word.endTime)).toEqual([
    0.4, 1.9,
  ]);
});

test.each([
  { ends: [0.4] },
  { ends: [Number.NaN, 1.9] },
  { ends: [0.05, 1.9] },
  { ends: [0.4, 2.1] },
  { ends: [1.7, 1.9] },
])('rejects invalid explicit word ends (%j)', ({ ends }) => {
  const alignment = { status: 'aligned' as const, onsets: [0.1, 1.6], ends };
  expect(alignedWordTimes('due parole', 2, alignment)).toBeUndefined();
});
