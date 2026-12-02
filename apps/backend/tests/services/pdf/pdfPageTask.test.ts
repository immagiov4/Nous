import * as processes from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test, vi } from 'vitest';

vi.mock('node:child_process', { spy: true });

import * as pdfTasks from '../../../src/services/pdf/pdfPageTask.js';
import { buildPdfPageFixture } from '../../fixtures/pdfText.js';

const { runPdfPageTask } = pdfTasks;

const extracted = {
  text: '',
  pages: [],
  sourceHash: 'synthetic',
  parser: 'pdf-parse' as const,
  usedFallbackParser: true,
  outline: [],
  outlineOrigin: 'none' as const,
};

test('reuses one Node child for inspection and multiple renders', async () => {
  const bytes = buildPdfPageFixture(['0 0 40 40 re f', '5 5 10 10 re f']);
  const fork = vi.spyOn(processes, 'fork');
  const signal = AbortSignal.timeout(15000);
  const session = pdfTasks.createPdfPageSession(bytes, signal);
  try {
    await expect(
      runPdfPageTask(session, { kind: 'inspect', extracted }, signal)
    ).resolves.toMatchObject({
      pageCount: 2,
    });
    for (const pageNumber of [1, 2]) {
      const width = 120 * pageNumber;
      await expect(
        runPdfPageTask(session, { kind: 'render', pageNumber, width }, signal)
      ).resolves.toMatchObject({
        width,
        dataUrl: expect.stringMatching(/^data:image\/png;base64,/),
      });
    }
    expect(fork).toHaveBeenCalledOnce();
  } finally {
    await session.close();
    fork.mockRestore();
  }
});

test('reaps a timed-out child, then recovers on the next page until the parent aborts', async () => {
  const actual = await vi.importActual<typeof processes>('node:child_process');
  const children: processes.ChildProcess[] = [];
  const fork = vi
    .spyOn(processes, 'fork')
    .mockImplementation((...args: Parameters<typeof processes.fork>) => {
      const child = actual.fork(...args);
      children.push(child);
      return child;
    });
  const parent = new AbortController();
  const session = pdfTasks.createPdfPageSession(
    buildPdfPageFixture(['0 0 40 40 re f', '5 5 10 10 re f']),
    parent.signal
  );
  const firstPage = { kind: 'render', pageNumber: 1, width: 120 } as const;
  const secondPage = { ...firstPage, pageNumber: 2 };
  const reap = (child: processes.ChildProcess) =>
    child.exitCode !== null || child.signalCode !== null;
  try {
    await runPdfPageTask(session, { kind: 'inspect', extracted }, AbortSignal.timeout(15000));
    const deadline = new AbortController();
    const expired = new Error('page deadline');
    const stalled = runPdfPageTask(session, firstPage, deadline.signal);
    deadline.abort(expired);
    await expect(stalled).rejects.toBe(expired);
    expect(reap(children[0])).toBe(true);
    await expect(
      runPdfPageTask(session, secondPage, AbortSignal.timeout(15000))
    ).resolves.toMatchObject({ width: 120 });
    expect(children).toHaveLength(2);
    const cancelled = new Error('document cancelled');
    const pending = runPdfPageTask(session, secondPage, AbortSignal.timeout(15000));
    parent.abort(cancelled);
    await expect(pending).rejects.toBe(cancelled);
    expect(reap(children[1])).toBe(true);
    await expect(runPdfPageTask(session, firstPage, AbortSignal.timeout(15000))).rejects.toBe(
      cancelled
    );
    expect(children).toHaveLength(2);
  } finally {
    await session.close();
    fork.mockRestore();
  }
});

test('returns a safe failure for malformed PDF bytes from the real child', async () => {
  await expect(
    runPdfPageTask(
      Buffer.from('not a PDF'),
      { kind: 'inspect', extracted },
      AbortSignal.timeout(15000)
    )
  ).rejects.toThrow('PDF page processing failed.');
});

test('preserves the original worker error until the child is reaped', async () => {
  const child = Object.assign(new EventEmitter(), { send: vi.fn(), kill: vi.fn() });
  const fork = vi
    .spyOn(processes, 'fork')
    .mockReturnValue(child as unknown as processes.ChildProcess);
  const failure = new Error('Node executable unavailable');
  try {
    const pending = runPdfPageTask(
      Buffer.alloc(0),
      { kind: 'inspect', extracted },
      new AbortController().signal
    );
    child.emit('error', failure);
    child.emit('close', null);
    await expect(pending).rejects.toBe(failure);
  } finally {
    fork.mockRestore();
  }
});

test('kills and reaps a worker when its parent aborts during close', async () => {
  const child = Object.assign(new EventEmitter(), { send: vi.fn(), kill: vi.fn() });
  const fork = vi
    .spyOn(processes, 'fork')
    .mockReturnValue(child as unknown as processes.ChildProcess);
  const parent = new AbortController();
  const session = pdfTasks.createPdfPageSession(Buffer.alloc(0), parent.signal);
  try {
    const pending = runPdfPageTask(session, { kind: 'inspect', extracted }, parent.signal);
    child.emit('message', { result: { pageCount: 0 } });
    await pending;
    const closing = session.close();
    expect(child.send).toHaveBeenLastCalledWith({ close: true }, expect.any(Function));
    parent.abort();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child.emit('close', null);
    await closing;
  } finally {
    child.emit('close', null);
    await session.close();
    fork.mockRestore();
  }
});

test('does not start a child for an already cancelled operation', async () => {
  const reason = new Error('cancelled source');
  const fork = vi.spyOn(processes, 'fork');
  try {
    expect(() =>
      runPdfPageTask(Buffer.alloc(0), { kind: 'inspect', extracted }, AbortSignal.abort(reason))
    ).toThrow(reason);
    expect(fork).not.toHaveBeenCalled();
  } finally {
    fork.mockRestore();
  }
});

test('reaps the actual PDF child before rejecting a cancelled operation', async () => {
  const { fork: original } =
    await vi.importActual<typeof import('node:child_process')>('node:child_process');
  let child: processes.ChildProcess | undefined;
  const fork = vi
    .spyOn(processes, 'fork')
    .mockImplementation((...args: Parameters<typeof processes.fork>) => {
      child = original(...args);
      return child;
    });
  const controller = new AbortController();
  const reason = new Error('source selection cancelled');
  try {
    const bytes = await readFile(new URL('../../fixtures/synthetic-proof.pdf', import.meta.url));
    const pending = runPdfPageTask(bytes, { kind: 'inspect', extracted }, controller.signal);
    const rejected = expect(pending).rejects.toBe(reason);
    expect(child).toBeDefined();
    await once(child as processes.ChildProcess, 'spawn');
    controller.abort(reason);
    await rejected;
    expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true);
  } finally {
    fork.mockRestore();
    child?.kill('SIGKILL');
  }
});

test('inspects text through the actual Bun backend runtime and Node child', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const { stdout } = await promisify(actual.execFile)(
    'bun',
    [fileURLToPath(new URL('../../fixtures/pdfPageTaskBunProof.ts', import.meta.url))],
    { windowsHide: true }
  );
  expect(stdout).toContain('"pageCount":1');
});

test('rejects cancellation with an Error when the caller supplied a string reason', async () => {
  const child = Object.assign(new EventEmitter(), {
    send: vi.fn(),
    kill: vi.fn(() => true),
  });
  const fork = vi
    .spyOn(processes, 'fork')
    .mockReturnValue(child as unknown as processes.ChildProcess);
  const controller = new AbortController();
  try {
    const pending = runPdfPageTask(
      Buffer.alloc(0),
      { kind: 'inspect', extracted },
      controller.signal
    );
    const rejected = expect(pending).rejects.toMatchObject({
      message: 'PDF page processing cancelled.',
      cause: 'selection changed',
    });
    controller.abort('selection changed');
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child.emit('close', null);
    await rejected;
  } finally {
    fork.mockRestore();
  }
});
