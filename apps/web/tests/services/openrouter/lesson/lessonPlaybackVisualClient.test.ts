import { segmentLessonPlayback } from '@shared/playback/lessonPlayback';
import type { LessonScene } from '@shared/playback/lessonScene';
import { beforeEach, expect, test, vi } from 'vitest';

const { get, prepare, wait } = vi.hoisted(() => ({
  get: vi.fn(),
  prepare: vi.fn(),
  wait: vi.fn(),
}));
vi.mock('../../../../services/openrouter/lesson/lessonPlaybackClient.ts', () => ({
  getLessonPlayback: get,
  prepareLessonPlayback: prepare,
  waitForLessonPlayback: wait,
}));

import { prepareLessonPlaybackVisual } from '../../../../services/openrouter/lesson/lessonPlaybackVisualClient.ts';

import {
  PLAYBACK_PREPARATION_CONCURRENCY,
  playbackServerPreparations,
} from '../../../../utils/reader/lessonPlaybackBuffer.ts';

const block = segmentLessonPlayback([
  { type: 'markdown', markdown: 'DNS trova il controller. Il controller verifica le credenziali.' },
])[0];
const scene: LessonScene = {
  type: 'steps',
  title: 'Accesso al dominio',
  body: '',
  quote: '',
  note: '',
  groups: [],
  items: [
    { label: 'DNS', detail: 'Trovare il controller', icon: '' },
    { label: 'Controller', detail: 'Verificare le credenziali', icon: '' },
  ],
};
const prepared = {
  scene,
  motion: [
    {
      effect: 'reveal' as const,
      targets: ['item:1'],
      quote: 'Il controller verifica le credenziali.',
    },
  ],
};
const target = { projectId: 'project', sectionId: 'section', block, lessonKey: 'lesson-key' };

beforeEach(() => {
  vi.resetAllMocks();
  get.mockResolvedValue({ lessonKey: 'lesson-key', blocks: [block] });
});

test('shares visual-only work across consumers and returns the persisted scene and motion', async () => {
  prepare.mockResolvedValueOnce({ runId: 'run', created: true }).mockResolvedValueOnce({
    block: { ...block, prepared },
    voice: 'Zephyr',
    model: 'stored-model',
  });
  wait.mockResolvedValue(undefined);
  expect(
    await Promise.all([prepareLessonPlaybackVisual(target), prepareLessonPlaybackVisual(target)])
  ).toEqual([prepared, prepared]);
  const decision = {
    sessionId: expect.any(String),
    epoch: 0,
    blockIndex: 0,
    leadTimeMs: null,
    horizonSeconds: 0,
    concurrency: 3,
    queueWaitMs: expect.any(Number),
  };
  expect(
    prepare.mock.calls.map(([request]) => ({
      ...request,
      decision: typeof request.decision === 'function' ? request.decision() : request.decision,
    }))
  ).toEqual([
    {
      projectId: 'project',
      sectionId: 'section',
      lessonKey: 'lesson-key',
      blockId: block.id,
      voice: 'Zephyr',
      visualOnly: true,
      decision,
    },
    {
      projectId: 'project',
      sectionId: 'section',
      lessonKey: 'lesson-key',
      blockId: block.id,
      voice: 'Zephyr',
      visualOnly: true,
      decision,
    },
  ]);
  expect(wait.mock.calls.map(([runId, projectId]) => [runId, projectId])).toEqual([
    ['run', 'project'],
  ]);
});

test('continues its visual request after a joined audio failure releases the run', async () => {
  prepare.mockResolvedValueOnce({ runId: 'audio-run', created: false }).mockResolvedValueOnce({
    block: { ...block, prepared },
    voice: 'Zephyr',
    model: 'stored-model',
  });
  wait.mockImplementationOnce(async (_runId, _projectId, _signal, options) => {
    if (typeof options !== 'object' || !options.optionalPreparation)
      throw new Error('Audio preparation failed');
  });
  await expect(prepareLessonPlaybackVisual(target)).resolves.toEqual(prepared);
  expect(wait).toHaveBeenCalledWith('audio-run', 'project', expect.any(AbortSignal), {
    optionalPreparation: true,
    allowEarlyPersistence: false,
  });
  expect(prepare).toHaveBeenCalledTimes(2);
});

test('shares a pending failure and releases the entry for a later preparation', async () => {
  let failPreparation!: (error: Error) => void;
  const pendingPreparation = new Promise<never>((_resolve, reject) => {
    failPreparation = reject;
  });
  prepare.mockReturnValueOnce(pendingPreparation).mockResolvedValueOnce({
    block: { ...block, prepared },
    voice: 'Zephyr',
    model: 'stored-model',
  });
  const sharedResults = Promise.allSettled([
    prepareLessonPlaybackVisual(target),
    prepareLessonPlaybackVisual(target),
  ]);
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
  const failure = new Error('Visual preparation failed');
  failPreparation(failure);
  expect(await sharedResults).toEqual([
    { status: 'rejected', reason: failure },
    { status: 'rejected', reason: failure },
  ]);
  expect(prepare).toHaveBeenCalledOnce();
  await expect(prepareLessonPlaybackVisual(target)).resolves.toEqual(prepared);
  expect(prepare).toHaveBeenCalledTimes(2);
});

test.each([
  true,
  undefined,
])('surfaces its own visual failure without starting another paid attempt (%s)', async visualOnly => {
  prepare.mockResolvedValueOnce({ runId: 'visual-run', created: true, visualOnly });
  wait.mockImplementationOnce(async (_runId, _projectId, _signal, options) => {
    if (typeof options !== 'object' || !options.optionalPreparation)
      throw new Error('Visual preparation failed');
  });
  await expect(prepareLessonPlaybackVisual(target)).rejects.toThrow('Visual preparation failed');
  expect(wait).toHaveBeenCalledWith('visual-run', 'project', expect.any(AbortSignal), {
    optionalPreparation: false,
    allowEarlyPersistence: false,
  });
  expect(prepare).toHaveBeenCalledOnce();
});

test.each([
  'speech',
  'lesson-key',
])('rejects replaced %s before requesting a paid preparation', async changed => {
  get.mockResolvedValueOnce({
    lessonKey: changed === 'lesson-key' ? 'new-lesson' : 'lesson-key',
    blocks: [{ ...block, speech: changed === 'speech' ? 'Un’altra spiegazione.' : block.speech }],
  });
  await expect(prepareLessonPlaybackVisual(target)).rejects.toThrow(
    'Playback visual source changed.'
  );
  expect(prepare).not.toHaveBeenCalled();
});

test('an obsolete visual request cannot bypass three occupied server slots', async () => {
  let releaseAudio = () => {};
  const audio = new Promise<void>(resolve => {
    releaseAudio = resolve;
  });
  const signal = new AbortController().signal;
  const occupied = Array.from({ length: PLAYBACK_PREPARATION_CONCURRENCY }, () =>
    playbackServerPreparations.run(() => audio, signal)
  );
  const visual = new AbortController();
  try {
    const obsolete = prepareLessonPlaybackVisual(target, visual.signal);
    await Promise.resolve();
    expect(prepare).not.toHaveBeenCalled();
    visual.abort();
    await expect(obsolete).rejects.toMatchObject({ name: 'AbortError' });
    expect(prepare).not.toHaveBeenCalled();
  } finally {
    releaseAudio();
    await Promise.all(occupied);
  }
});

test('audio can be submitted while three admitted visual requests wait for their scenes', async () => {
  let releaseVisuals = () => {};
  const held = new Promise<void>(resolve => {
    releaseVisuals = resolve;
  });
  let ready = false;
  prepare.mockImplementation(async () =>
    ready ? { block: { ...block, prepared } } : { runId: 'visual-run', created: true }
  );
  wait.mockReturnValue(held);
  const scenes = Array.from({ length: PLAYBACK_PREPARATION_CONCURRENCY }, (_, index) =>
    prepareLessonPlaybackVisual({ ...target, projectId: `visual-${index}` })
  );
  try {
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(PLAYBACK_PREPARATION_CONCURRENCY));
    const narration = playbackServerPreparations.run(
      async () => 'audio',
      new AbortController().signal
    );
    const blocked = new Promise(resolve => setTimeout(() => resolve('blocked'), 200));
    await expect(Promise.race([narration, blocked])).resolves.toBe('audio');
  } finally {
    ready = true;
    releaseVisuals();
    await Promise.all(scenes);
  }
});

test('leaving a passage stops its local visual wait without resubmitting', async () => {
  prepare.mockResolvedValueOnce({ runId: 'visual-run', created: true });
  wait.mockImplementationOnce(
    (_runId: string, _projectId: string, signal: AbortSignal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })
  );
  const stage = new AbortController();
  const result = prepareLessonPlaybackVisual({ ...target, projectId: 'leaving' }, stage.signal);
  const outcome = result.catch((error: unknown) => error);
  await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
  stage.abort();
  expect(wait.mock.calls[0][2].aborted).toBe(true);
  await expect(outcome).resolves.toMatchObject({ name: 'AbortError' });
  expect(prepare).toHaveBeenCalledOnce();
});
