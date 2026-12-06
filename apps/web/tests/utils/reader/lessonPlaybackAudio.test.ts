// @vitest-environment jsdom

import SignalsmithStretch from 'signalsmith-stretch';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { LessonPlaybackAudio } from '../../../utils/reader/lessonPlaybackAudio.ts';

const clockNotifications = vi.hoisted(() => ({
  update: (): void => {
    throw new Error('Audio clock listener not installed');
  },
}));
const stretch = vi.hoisted(() => ({
  setUpdateInterval: vi.fn(async (_seconds: number, update: () => void) => {
    clockNotifications.update = update;
  }),
  connect: vi.fn(),
  disconnect: vi.fn(),
  schedule: vi.fn(async (_change: { input?: number }) => ({})),
  stop: vi.fn(async () => {}),
  addBuffers: vi.fn(async (_channels: Float32Array[]) => 0),
  dropBuffers: vi.fn(async (_toSeconds?: number) => {}),
}));
vi.mock('signalsmith-stretch', () => ({ default: vi.fn(async () => stretch) }));
let clock: {
  currentTime: number;
  sampleRate: number;
  createGain: typeof gain;
  createBufferSource: typeof createSource;
  destination: object;
  resume: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
};
let audio: LessonPlaybackAudio;
const gain = () => ({
  gain: {
    value: 1,
    cancelScheduledValues: vi.fn(),
    cancelAndHoldAtTime: vi.fn(),
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
  },
  connect: vi.fn(),
  disconnect: vi.fn(),
});
const createSource = () => ({
  buffer: null as AudioBuffer | null,
  connect: vi.fn(),
  disconnect: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  onended: null as (() => void) | null,
});
const sources: ReturnType<typeof createSource>[] = [];
const gains: ReturnType<typeof gain>[] = [];

const recording = (index: number, duration = 1) => ({
  index,
  buffer: {
    duration,
    numberOfChannels: 1,
    getChannelData: () => new Float32Array([index, index]),
  } as unknown as AudioBuffer,
});

beforeEach(() => {
  vi.useFakeTimers();
  sources.length = 0;
  gains.length = 0;
  vi.stubGlobal(
    'AudioWorkletNode',
    class {
      port = { postMessage: vi.fn() };
      connect = vi.fn();
      disconnect = vi.fn();
    }
  );
  clock = {
    currentTime: 0,
    sampleRate: 48_000,
    createGain: () => {
      const node = gain();
      gains.push(node);
      return node;
    },
    createBufferSource: () => {
      const source = createSource();
      sources.push(source);
      return source;
    },
    destination: {},
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  vi.stubGlobal('AudioContext', function MockAudioContext() {
    return clock;
  });
  audio = new LessonPlaybackAudio();
});
afterEach(() => {
  audio.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('unity schedules contiguous native sources on one clock', async () => {
  const positions = vi.fn(),
    ended = vi.fn();
  audio.onPosition = positions;
  audio.onEnded = ended;
  await audio.start([recording(0), recording(1)], 0, 1, new AbortController().signal);
  expect(sources.map(source => source.start.mock.calls)).toEqual([[[0, 0]], [[1, 0]]]);
  expect(stretch.connect).not.toHaveBeenCalled();
  clock.currentTime = 1;
  vi.advanceTimersByTime(100);
  expect(audio.position).toEqual({ index: 1, time: 0, duration: 1 });
  expect(positions).toHaveBeenLastCalledWith({ index: 1, time: 0, duration: 1 });
  expect(stretch.schedule).not.toHaveBeenCalled();
  expect(ended).not.toHaveBeenCalled();
  clock.currentTime = 2;
  vi.advanceTimersByTime(100);
  expect(ended).toHaveBeenCalledTimes(1);
});

test('serializes overlapping appends without duplicating or reordering samples', async () => {
  await audio.start([recording(0)], 0, 1, new AbortController().signal);
  await Promise.all([
    audio.append([recording(0), recording(1)]),
    audio.append([recording(0), recording(1), recording(2)]),
  ]);
  expect(sources.map(source => source.start.mock.calls[0])).toEqual([
    [0, 0],
    [1, 0],
    [2, 0],
  ]);
  clock.currentTime = 2;
  expect(audio.position).toEqual({ index: 2, time: 0, duration: 1 });
});

test('speed changes preserve position and pitch without restarting buffers', async () => {
  await audio.start([recording(0, 10), recording(1, 10)], 2, 1, new AbortController().signal);
  clock.currentTime = 3;
  audio.changeSpeed(2);
  await vi.waitFor(() => expect(stretch.schedule).toHaveBeenCalled());
  expect(stretch.schedule).toHaveBeenLastCalledWith({
    active: true,
    input: 5 + (128 / 48_000) * 2,
    output: 3,
    outputTime: 3,
    rate: 2,
    semitones: 0,
  });
  clock.currentTime = 5;
  expect(audio.position).toEqual({ index: 0, time: 9, duration: 10 });
  expect(stretch.dropBuffers).not.toHaveBeenCalled();
  audio.pause();
  clock.currentTime = 9;
  expect(audio.position).toEqual({ index: 0, time: 9, duration: 10 });
});

test('a pause while buffers are loading prevents the stale stream from starting', async () => {
  let release = () => {};
  stretch.addBuffers.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        release = () => resolve(1);
      })
  );
  const start = audio.start([recording(0)], 0, 1.5, new AbortController().signal);
  await vi.waitFor(() => expect(stretch.addBuffers).toHaveBeenCalled());
  audio.pause();
  release();
  await start;
  expect(stretch.schedule).not.toHaveBeenCalled();
});

test('returning to unity catches up to the heard clock when the main thread advances before routing', async () => {
  await audio.start([recording(0, 10)], 0, 1.5, new AbortController().signal);
  clock.currentTime = 2;
  audio.changeSpeed(1);
  clock.currentTime = 2.01;
  await audio.append([]);
  expect(sources.at(-1)?.start.mock.calls[0][0]).toBe(2.01);
  expect(sources.at(-1)?.start.mock.calls[0][1]).toBeCloseTo(3.011, 6);
  expect(audio.position?.time).toBeCloseTo(3.011, 6);
  expect(gains[0].gain.setValueAtTime).toHaveBeenLastCalledWith(1, 2.01);
  expect(gains[0].gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(1, 2.01 + 128 / 48_000);
  expect(gains[1].gain.setValueAtTime).toHaveBeenLastCalledWith(0, 2.01);
  expect(gains[1].gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(0, 2.01 + 128 / 48_000);
});

test('returning to unity during an append schedules each upcoming passage exactly once', async () => {
  const first = recording(0, 10),
    next = recording(1, 10);
  await audio.start([first], 0, 1.5, new AbortController().signal);
  let release = () => {};
  stretch.addBuffers.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        release = () => resolve(20);
      })
  );
  const appending = audio.append([next]);
  await vi.waitFor(() => expect(stretch.addBuffers).toHaveBeenCalledTimes(2));
  audio.changeSpeed(1);
  await Promise.resolve();
  release();
  await appending;
  await audio.append([]);
  expect(sources.map(source => source.buffer)).toEqual([first.buffer, next.buffer]);
});

test('a processed start primes lookahead before advancing the heard recording clock', async () => {
  await audio.start([recording(0, 10)], 0, 1.5, new AbortController().signal);
  clock.currentTime = 128 / 48_000;
  expect(audio.position?.time).toBe(0);
  clock.currentTime = 256 / 48_000;
  expect(audio.position?.time).toBeCloseTo(0.004);
  expect(stretch.schedule).toHaveBeenLastCalledWith({
    active: true,
    input: 0,
    output: 0,
    outputTime: 0,
    rate: 1.5,
    semitones: 0,
  });
});

test('native seek preserves the requested opening when source construction advances the context', async () => {
  vi.spyOn(clock, 'createBufferSource').mockImplementationOnce(() => {
    clock.currentTime = 0.01;
    const source = createSource();
    sources.push(source);
    return source;
  });
  await audio.start([recording(0, 10)], 0, 1, new AbortController().signal);
  expect(sources[0].start.mock.calls).toEqual([[0.01, 0]]);
  expect(audio.position?.time).toBe(0);
});

test('an aborted start never schedules audio and selecting a passage exposes the paused position', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(audio.start([recording(0)], 0, 1, controller.signal)).rejects.toThrow();
  expect(stretch.schedule).not.toHaveBeenCalled();
  audio.select(recording(3, 10), 7);
  expect(audio.position).toEqual({ index: 3, time: 7, duration: 10 });
});

test('audio clock notifications advance passages when animation frames are suspended', async () => {
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 0)
  );
  const positions = vi.fn();
  audio.onPosition = positions;
  await audio.start([recording(0), recording(1)], 0, 1, new AbortController().signal);
  clock.currentTime = 1;
  vi.advanceTimersByTime(100);
  expect(positions).toHaveBeenLastCalledWith({ index: 1, time: 0, duration: 1 });
});

test('a late append reports exhaustion instead of skipping the next clip opening', async () => {
  const ended = vi.fn();
  audio.onEnded = ended;
  await audio.start([recording(0)], 0, 1, new AbortController().signal);
  clock.currentTime = 1.05;
  await audio.append([recording(0), recording(1)]);
  expect(ended).toHaveBeenCalledTimes(1);
  expect(audio.position).toEqual({ index: 0, time: 1, duration: 1 });
  expect(stretch.addBuffers).not.toHaveBeenCalled();
});

test('native append schedules the full opening while a speed change loads its worklet', async () => {
  await audio.start([recording(0)], 0, 1, new AbortController().signal);
  let release = () => {};
  vi.mocked(SignalsmithStretch).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        release = () =>
          resolve(stretch as unknown as Awaited<ReturnType<typeof SignalsmithStretch>>);
      })
  );
  clock.currentTime = 0.99;
  const transition = audio.changeSpeed(1.5);
  await audio.append([recording(1)]);
  clock.currentTime = 1.05;
  expect(sources.map(source => source.start.mock.calls)).toEqual([[[0, 0]], [[1, 0]]]);
  expect(audio.position?.index).toBe(1);
  audio.changeSpeed(1);
  release();
  await transition;
  expect(stretch.schedule).not.toHaveBeenCalled();
});

test('initialization failure rejects start and an explicit unlock creates a working session', async () => {
  audio.close();
  vi.mocked(SignalsmithStretch).mockRejectedValueOnce(new Error('Module load failed'));
  audio = new LessonPlaybackAudio();
  const failed = vi.fn();
  audio.onError = failed;
  await expect(audio.start([recording(0)], 0, 1.5, new AbortController().signal)).rejects.toThrow(
    'Module load failed'
  );
  expect(failed).toHaveBeenCalled();
  await audio.unlock();
  await audio.start([recording(0)], 0, 1, new AbortController().signal);
  clock.currentTime = 1;
  expect(audio.position?.time).toBe(1);
});

test('a context constructor failure is observable and retry creates a context', async () => {
  audio.close();
  let fail = true;
  vi.stubGlobal('AudioContext', function MockAudioContext() {
    if (fail) {
      fail = false;
      throw new Error('Context failed');
    }
    return clock;
  });
  audio = new LessonPlaybackAudio();
  const failed = vi.fn();
  audio.onError = failed;
  await expect(audio.unlock()).rejects.toThrow('Context failed');
  await vi.waitFor(() => expect(failed).toHaveBeenCalled());
  await audio.unlock();
  await audio.start([recording(0)], 0, 1, new AbortController().signal);
  expect(audio.position).toEqual({ index: 0, time: 0, duration: 1 });
});

test('resume rejection reports an error and an explicit unlock recovers', async () => {
  const failed = vi.fn();
  audio.onError = failed;
  clock.resume.mockRejectedValueOnce(new Error('Context resume failed'));
  await expect(audio.unlock()).rejects.toThrow('Context resume failed');
  expect(failed).toHaveBeenCalled();
  await audio.unlock();
  await audio.start([recording(0)], 0, 1, new AbortController().signal);
  expect(audio.position).toEqual({ index: 0, time: 0, duration: 1 });
});

test('an error from a retired worklet cannot interrupt playback after retry', async () => {
  await audio.start([recording(0)], 0, 1.5, new AbortController().signal);
  let rejectStop = (_error: Error) => {};
  stretch.stop.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectStop = reject;
      })
  );
  audio.pause();
  await vi.waitFor(() => expect(stretch.stop).toHaveBeenCalled());
  clock.resume.mockRejectedValueOnce(new Error('Resume failed'));
  await expect(audio.unlock()).rejects.toThrow('Resume failed');
  await audio.unlock();
  await audio.start([recording(0)], 0, 1, new AbortController().signal);
  const failed = vi.fn();
  audio.onError = failed;
  rejectStop(new Error('Retired context closed'));
  await vi.advanceTimersByTimeAsync(0);
  expect(failed).not.toHaveBeenCalled();
  expect(audio.position?.index).toBe(0);
});

test('unity unlock, decode, start and append leave the stretcher unloaded', async () => {
  vi.clearAllMocks();
  const nativeAudio = new LessonPlaybackAudio();
  const first = recording(0);
  Object.assign(clock, { decodeAudioData: vi.fn(async () => first.buffer) });
  try {
    await nativeAudio.unlock();
    expect(await nativeAudio.decode(Uint8Array.of(42))).toBe(first.buffer);
    await nativeAudio.start([first], 0, 1, new AbortController().signal);
    await nativeAudio.append([recording(1)]);
    expect(SignalsmithStretch).not.toHaveBeenCalled();
    expect(stretch.addBuffers).not.toHaveBeenCalled();
  } finally {
    nativeAudio.close();
  }
});

test('hydrates from the retained passage, drops heard PCM at its boundary and releases the worklet at unity', async () => {
  await audio.start(
    [recording(0), recording(1), recording(2), recording(3)],
    0,
    1,
    new AbortController().signal
  );
  clock.currentTime = 2.25;
  audio.evictBefore(1);
  audio.changeSpeed(1.5);
  await vi.waitFor(() => expect(stretch.schedule).toHaveBeenCalled());
  expect(stretch.addBuffers.mock.calls.map(([channels]) => channels[0][0])).toEqual([1, 2, 3]);
  const schedule = stretch.schedule.mock.lastCall?.[0];
  expect(schedule).toEqual(
    expect.objectContaining({ input: expect.closeTo(1.25 + (128 / 48_000) * 1.5) })
  );
  clock.currentTime = 3;
  audio.evictBefore(2);
  await audio.append([]);
  expect(stretch.dropBuffers).toHaveBeenLastCalledWith(1);

  audio.changeSpeed(1);
  await audio.append([recording(4)]);
  clock.currentTime += 128 / 48_000;
  await vi.waitFor(() => expect(stretch.dropBuffers).toHaveBeenLastCalledWith());
  expect(stretch.disconnect).toHaveBeenCalled();
  expect(stretch.addBuffers).toHaveBeenCalledTimes(3);
  expect(audio.position).toEqual(expect.objectContaining({ index: 3 }));
});
