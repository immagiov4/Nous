// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const { fetchMock, subscribe, streamListener } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  subscribe: vi.fn(),
  streamListener: { current: null as null | (() => void) },
}));
vi.mock('../../../../services/projects/repository/projectRevisionStream.ts', () => ({
  subscribeToProjectRevisionStream: subscribe,
}));
vi.mock('../../../../services/auth/supabaseAuth.ts', () => ({ fetchWithSupabaseAuth: fetchMock }));
vi.mock('../../../../services/openrouter/transport/config.ts', () => ({
  getBackendUrl: () => 'http://localhost:3301',
}));

import {
  LessonPlaybackRequestError,
  prepareLessonPlayback,
  reportLessonPlaybackStall,
  subscribeToPlaybackChanges,
  waitForLessonPlayback,
} from '../../../../services/openrouter/lesson/lessonPlaybackClient.ts';

const completed = () =>
  new Response(
    JSON.stringify({
      success: true,
      state: {
        run: {
          id: 'run',
          projectId: 'project',
          workflowId: 'prepare-lesson-playback-block',
          status: 'completed',
          cleanupStatus: 'not-required',
        },
      },
    })
  );
beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  streamListener.current = null;
  subscribe.mockImplementation(({ listener }) => {
    streamListener.current = () => listener({ projectId: 'project', revision: 1 });
    return vi.fn();
  });
});
afterEach(() => vi.useRealTimers());

test('playback listeners share one connection and stop it after the last listener leaves', () => {
  subscribe.mockClear();
  const stop = vi.fn();
  subscribe.mockReturnValueOnce(stop);
  const first = vi.fn();
  const second = vi.fn();
  const other = vi.fn();
  const unsubscribe = [
    subscribeToPlaybackChanges('project', first),
    subscribeToPlaybackChanges('project', second),
    subscribeToPlaybackChanges('other-project', other),
  ];
  try {
    expect(subscribe).toHaveBeenCalledOnce();
    subscribe.mock.calls[0][0].listener({ projectId: 'project', revision: 1 });
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
    unsubscribe[0]();
    expect(stop).not.toHaveBeenCalled();
  } finally {
    for (const stopListening of unsubscribe) stopListening();
  }
  expect(stop).toHaveBeenCalledOnce();
});

test('retains the active visual-only mode when an audio request joins it', async () => {
  fetchMock.mockImplementationOnce(async (_url, _init, options) => {
    options.beforeSend?.();
    return new Response(
      JSON.stringify({
        runId: 'run',
        blockId: 'block',
        voice: 'Kore',
        created: false,
        visualOnly: true,
      })
    );
  });
  const decision = {
    sessionId: 'd66d0827-550f-4e42-8592-9075166a26f9',
    epoch: 1,
    blockIndex: 2,
    leadTimeMs: -350,
    horizonSeconds: 60,
    concurrency: 3,
    queueWaitMs: 250,
  };
  expect(
    await prepareLessonPlayback({
      projectId: 'project',
      sectionId: 'section',
      blockId: 'block',
      lessonKey: 'a'.repeat(64),
      voice: 'Kore',
      decision: () => decision,
    })
  ).toMatchObject({ runId: 'run', visualOnly: true });
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe(
    'http://localhost:3301/api/projects/project/sections/section/playback/blocks/block/prepare'
  );
  expect(JSON.parse(new Headers(init.headers).get('x-nous-playback-decision') ?? '')).toEqual(
    decision
  );
  expect(JSON.parse(init.body)).toEqual({ lessonKey: 'a'.repeat(64), voice: 'Kore' });
});

test('resamples the remaining listening time every time the transport invokes beforeSend', async () => {
  const leadTimes: number[] = [];
  let leadTimeMs = 5000;
  fetchMock.mockImplementationOnce(async (_url, init, options) => {
    for (const remainingMs of [5000, 2000]) {
      leadTimeMs = remainingMs;
      options.beforeSend?.();
      const decision = new Headers(init.headers).get('x-nous-playback-decision');
      if (decision) leadTimes.push(JSON.parse(decision).leadTimeMs);
    }
    return new Response(JSON.stringify({ runId: 'run', blockId: 'block', voice: 'Kore' }));
  });
  await prepareLessonPlayback({
    projectId: 'project',
    sectionId: 'section',
    blockId: 'block',
    lessonKey: 'a'.repeat(64),
    voice: 'Kore',
    decision: () => ({
      sessionId: 'd66d0827-550f-4e42-8592-9075166a26f9',
      epoch: 1,
      blockIndex: 2,
      leadTimeMs,
      horizonSeconds: 60,
      concurrency: 3,
      queueWaitMs: 250,
    }),
  });
  expect(leadTimes).toEqual([5000, 2000]);
});

test.each([
  204, 401,
])('reports a stall through authenticated keepalive transport (%s)', async status => {
  const stall = {
    sessionId: 'd66d0827-550f-4e42-8592-9075166a26f9',
    epoch: 1,
    blockIndex: 2,
    lessonKey: 'a'.repeat(64),
    boundaryAtMs: 1000,
    readyAheadSeconds: 0,
    stage: 'queue' as const,
  };
  fetchMock.mockResolvedValueOnce(new Response(null, { status }));
  const reported = reportLessonPlaybackStall({ projectId: 'project', sectionId: 'section' }, stall);
  if (status === 204) await expect(reported).resolves.toBeUndefined();
  else await expect(reported).rejects.toMatchObject(new LessonPlaybackRequestError(401));
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
    'http://localhost:3301/api/projects/project/sections/section/playback/stalls',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(stall),
      keepalive: true,
    }
  );
});

test.each([
  false,
  true,
])('a failed run only releases the wait when it is an optional visual (%s)', async optionalVisual => {
  const failed = await completed().json();
  failed.state.run.status = 'failed';
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(failed)));
  const waiting = waitForLessonPlayback('run', 'project', new AbortController().signal, {
    optionalPreparation: optionalVisual,
  });
  if (optionalVisual) await expect(waiting).resolves.toBeUndefined();
  else await expect(waiting).rejects.toThrow();
});

test('an optional visual still propagates a polling permission failure', async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(
    waitForLessonPlayback('run', 'project', new AbortController().signal, {
      optionalPreparation: true,
    })
  ).rejects.toThrow();
});

test('plays the saved block while alignment is still queued', async () => {
  const saved = await completed().json();
  saved.state.run.status = 'running';
  fetchMock.mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        success: true,
        state: { run: saved.state.run, persistBlockCompleted: true },
      })
    )
  );
  const signal = new AbortController().signal;
  const waiting = waitForLessonPlayback('run', 'project', signal);
  const elapsed = vi.advanceTimersByTimeAsync(0).then(() => 'waiting for alignment');
  await expect(Promise.race([waiting.then(() => 'saved'), elapsed])).resolves.toBe('saved');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(new URL(fetchMock.mock.calls[0]?.[0]).searchParams.get('view')).toBe('playback-status');
});

test('a joined preparation can wait for the block key to be released', async () => {
  const saved = await completed().json();
  saved.state.run.status = 'running';
  saved.state.nodes = [{ definitionId: 'persist-block', status: 'completed' }];
  fetchMock
    .mockResolvedValueOnce(new Response(JSON.stringify(saved)))
    .mockResolvedValueOnce(completed());
  const waiting = waitForLessonPlayback('run', 'project', new AbortController().signal, {
    allowEarlyPersistence: false,
  });
  const elapsed = vi.advanceTimersByTimeAsync(0).then(() => 'waiting for release');
  await expect(Promise.race([waiting.then(() => 'released'), elapsed])).resolves.toBe(
    'waiting for release'
  );
  streamListener.current?.();
  await expect(waiting).resolves.toBeUndefined();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test('releases the saved narration checkpoint while the joined run has visuals pending', async () => {
  const saved = await completed().json();
  saved.state.run.status = 'running';
  saved.state.nodes = [
    { definitionId: 'persist-block', status: 'completed' },
    { definitionId: 'prepare-visuals', status: 'running' },
  ];
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(saved)));
  const waiting = waitForLessonPlayback('run', 'project', new AbortController().signal, {
    optionalPreparation: true,
    allowEarlyPersistence: true,
  });
  const elapsed = vi.advanceTimersByTimeAsync(0).then(() => 'waiting for visuals');
  await expect(Promise.race([waiting.then(() => 'saved'), elapsed])).resolves.toBe('saved');
});

test('waits a poll interval before reading a repeated saved-audio run', async () => {
  fetchMock.mockResolvedValueOnce(completed());
  const pending = waitForLessonPlayback('run', 'project', new AbortController().signal, {
    allowEarlyPersistence: false,
    waitBeforeFirstRead: true,
  });
  await vi.advanceTimersByTimeAsync(999);
  expect(fetchMock).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await expect(pending).resolves.toBeUndefined();
  expect(fetchMock).toHaveBeenCalledOnce();
});

test('an optional visual releases audio only after terminal cleanup', async () => {
  const cleaning = await completed().json();
  cleaning.state.run.status = 'failed';
  cleaning.state.run.cleanupStatus = 'running';
  const cleaned = structuredClone(cleaning);
  cleaned.state.run.cleanupStatus = 'completed';
  fetchMock
    .mockResolvedValueOnce(new Response(JSON.stringify(cleaning)))
    .mockResolvedValueOnce(new Response(JSON.stringify(cleaned)));
  let settled = false;
  const pending = waitForLessonPlayback('run', 'project', new AbortController().signal, {
    optionalPreparation: true,
  }).then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(false);
  streamListener.current?.();
  await pending;
  expect(settled).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test.each([
  'network',
  'server',
  'json',
])('recovers an initial transient %s polling failure', async failure => {
  if (failure === 'network') fetchMock.mockRejectedValueOnce(new TypeError('Network failure'));
  else
    fetchMock.mockResolvedValueOnce(
      failure === 'server' ? new Response(null, { status: 503 }) : new Response('{')
    );
  fetchMock.mockResolvedValueOnce(completed());
  const waiting = waitForLessonPlayback('run', 'project', new AbortController().signal);
  await vi.runAllTimersAsync();
  await expect(waiting).resolves.toBeUndefined();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test('propagates a definitive initial poll rejection without retrying', async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(
    waitForLessonPlayback('run', 'project', new AbortController().signal)
  ).rejects.toThrow();
  expect(fetchMock).toHaveBeenCalledOnce();
});

test('cancels polling after a transient initial failure', async () => {
  fetchMock.mockRejectedValueOnce(new TypeError('Network failure'));
  const controller = new AbortController();
  const waiting = waitForLessonPlayback('run', 'project', controller.signal);
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetchMock).toHaveBeenCalledOnce();
});

test('a committed revision wakes playback immediately, before the one-second recovery poll', async () => {
  const running = await completed().json();
  running.state.run.status = 'running';
  fetchMock
    .mockResolvedValueOnce(new Response(JSON.stringify(running)))
    .mockResolvedValueOnce(completed());
  const waiting = waitForLessonPlayback('run', 'project', new AbortController().signal);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchMock).toHaveBeenCalledOnce();
  streamListener.current?.();
  await waiting;
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

test('aborts the reader wait immediately while a durable preparation is retrying', async () => {
  const running = await completed().json();
  running.state.run.status = 'running';
  fetchMock.mockResolvedValue(new Response(JSON.stringify(running)));
  const stop = vi.fn();
  subscribe.mockReturnValueOnce(stop);
  const controller = new AbortController();
  const waiting = waitForLessonPlayback('run', 'project', controller.signal);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchMock).toHaveBeenCalledOnce();
  controller.abort();
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  expect(stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetchMock).toHaveBeenCalledOnce();
});
