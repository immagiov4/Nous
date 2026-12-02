import { execFile } from 'node:child_process';
import { beforeEach, expect, test, vi } from 'vitest';
import {
  classifyMermaidInputs,
  isParseableMermaid,
} from '../../../src/services/visuals/mermaidValidation.js';
import { mermaidClassificationCases } from '../../fixtures/mermaidClassification.js';
import { mermaidParseCases } from '../../fixtures/mermaidParseCases.js';

vi.mock('node:child_process', { spy: true });

const classDiagram = 'classDiagram\nclass Animal';

test('shares one child across concurrent requests while an aborted caller gets its own reason', async () => {
  const controller = new AbortController();
  const { signal } = new AbortController();
  const strict = isParseableMermaid(classDiagram, signal);
  const classified = classifyMermaidInputs(['unknownDiagram', classDiagram, classDiagram], signal);
  const cancelled = isParseableMermaid(classDiagram, controller.signal);
  const reason = new Error('cancelled diagram');
  controller.abort(reason);
  await expect(cancelled).rejects.toBe(reason);
  await expect(Promise.all([strict, classified])).resolves.toEqual([true, [false, true, true]]);
  expect(execFile).toHaveBeenCalledOnce();
});

test('joins identical active work and drains distinct queued inputs together after close', async () => {
  const { signal } = new AbortController();
  const first = isParseableMermaid(classDiagram, signal);
  await Promise.resolve();
  expect(execFile).toHaveBeenCalledOnce();

  const same = classifyMermaidInputs([classDiagram, classDiagram], signal);
  const queued = classifyMermaidInputs(['sequenceDiagram\nA->>B: Ping', 'unknownDiagram'], signal);
  const controller = new AbortController();
  const cancelled = isParseableMermaid('graph TD\nA --> B', controller.signal);
  const reason = new Error('left queued validation');
  controller.abort(reason);
  await expect(cancelled).rejects.toBe(reason);
  expect(execFile).toHaveBeenCalledOnce();

  await expect(Promise.all([first, same, queued])).resolves.toEqual([
    true,
    [true, true],
    [true, false],
  ]);
  expect(execFile).toHaveBeenCalledTimes(2);
});

beforeEach(() => {
  vi.mocked(execFile).mockClear();
});

test('drops queued work for a failed classification while still running shared work', async () => {
  const { signal } = new AbortController();
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  const sharedCode = 'flowchart TD\nA-->B';
  try {
    const active = isParseableMermaid(classDiagram, signal);
    const rejectedActive = expect(active).rejects.toThrow('Mermaid validation process failed.');
    await Promise.resolve();
    const worker = vi.mocked(execFile).mock.results[0].value;
    const failed = classifyMermaidInputs([classDiagram, 'graph TD\nB-->C', sharedCode], signal);
    const rejected = expect(failed).rejects.toThrow('Mermaid validation process failed.');
    const sibling = isParseableMermaid(sharedCode, signal);
    worker.kill('SIGKILL');
    await Promise.all([rejectedActive, rejected]);
    await expect(sibling).resolves.toBe(true);
    expect(execFile).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenLastCalledWith(
      '[Nous][Mermaid] Validation batch',
      expect.objectContaining({ inputCount: 1 })
    );
  } finally {
    log.mockRestore();
  }
});

test('keeps the parser DOM out of the server process', async () => {
  const serverWindow = globalThis.window;
  await expect(isParseableMermaid(classDiagram, new AbortController().signal)).resolves.toBe(true);
  expect(globalThis.window).toBe(serverWindow);
  expect(execFile).toHaveBeenCalledOnce();
});

test('classifies several inputs in order with one isolated process', async () => {
  const serverWindow = globalThis.window;
  await expect(
    classifyMermaidInputs(
      ['graph = buildGraph()', 'sequenceDiagram\nA->>B: Message', 'packet = {}', classDiagram],
      new AbortController().signal
    )
  ).resolves.toEqual([false, true, false, true]);
  expect(execFile).toHaveBeenCalledOnce();
  expect(globalThis.window).toBe(serverWindow);
});

test('starts no parser process for an empty classification batch', async () => {
  await expect(classifyMermaidInputs([], new AbortController().signal)).resolves.toEqual([]);
  expect(execFile).not.toHaveBeenCalled();
});

test('checks the lesson review classification fixtures against the real parser in one batch', async () => {
  await expect(
    classifyMermaidInputs(
      mermaidClassificationCases.map(([code]) => code),
      new AbortController().signal
    )
  ).resolves.toEqual(mermaidClassificationCases.map(([, isDiagram]) => isDiagram));
  expect(execFile).toHaveBeenCalledOnce();
});

test.each(
  mermaidParseCases
)('checks the visual generation parse fixture against the real parser: %s', async (code, valid) => {
  await expect(isParseableMermaid(code, new AbortController().signal)).resolves.toBe(valid);
});

test('reports parser execution failures separately from syntax rejection', async () => {
  await expect(isParseableMermaid('unknownDiagram', new AbortController().signal)).rejects.toThrow(
    'Mermaid validation process failed.'
  );
});

test('cancels the isolated parser with its caller', async () => {
  const controller = new AbortController();
  const reason = new Error('Artifact generation cancelled.');
  const parsing = isParseableMermaid(classDiagram, controller.signal);
  controller.abort(reason);
  await expect(parsing).rejects.toBe(reason);
});

test.each([
  'unknownDiagram',
  'graph = buildGraph()',
  'sequenceDiagram()',
  'packet = {}',
  'architecture = {}',
  'gitGraph = {}',
  'pie = {}',
])('classifies non-diagram input without changing artifact validation: %s', async code => {
  await expect(isParseableMermaid(code, new AbortController().signal, true)).resolves.toBe(false);
});
