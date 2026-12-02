import { type ChildProcess, fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { InspectedPdfPages } from './pdfPageProcessing.mjs';
import type { ExtractedPdfText } from './pdfTextExtractor.js';
import { resolvePdfTextFallbackNodeExecutable } from './pdfTextExtractor.js';

type Inspection = { kind: 'inspect'; extracted: ExtractedPdfText };
type Render = { kind: 'render'; pageNumber: number; width: number };
interface RenderedPdfPage {
  dataUrl: string;
  width: number;
  height: number;
}
type PageResult = InspectedPdfPages | RenderedPdfPage;
type PageResponse = { result?: PageResult; error?: boolean };

interface PdfPageWorker {
  child: ChildProcess;
  readonly failure: Error | undefined;
  closed: Promise<void>;
  send: (message: object) => void;
}

const startWorker = (onClose: () => void): PdfPageWorker => {
  const options = {
    execPath: resolvePdfTextFallbackNodeExecutable(),
    execArgv: [],
    serialization: 'json' as const,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'] as ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
  };
  const child = fork(fileURLToPath(new URL('./pdfPageProcess.mjs', import.meta.url)), [], options);
  const closed = new Promise<void>(resolve => {
    child.once('close', () => {
      onClose();
      resolve();
    });
  });
  let failure: Error | undefined;
  const fail = (error: Error) => {
    if (failure) return;
    failure = error;
    child.kill('SIGKILL');
  };
  child.on('error', fail);
  return {
    child,
    closed,
    get failure() {
      return failure;
    },
    send: message =>
      child.send(message, error => {
        if (error) fail(error);
      }),
  };
};

export interface PdfPageSession {
  readonly spawnCount: number;
  run: (task: Inspection | Render, signal: AbortSignal) => Promise<PageResult>;
  close: () => Promise<void>;
}

/** Starts Node lazily and keeps one parsed document until scheduling ends or a task is interrupted. */
export const createPdfPageSession = (bytes: Buffer, parentSignal?: AbortSignal): PdfPageSession => {
  let worker: PdfPageWorker | undefined;
  let spawnCount = 0;
  let closed = false;
  let inFlight = false;
  const abort = () => worker?.child.kill('SIGKILL');
  parentSignal?.addEventListener('abort', abort, { once: true });

  return {
    get spawnCount() {
      return spawnCount;
    },
    async run(task, taskSignal) {
      const signal = parentSignal ? AbortSignal.any([parentSignal, taskSignal]) : taskSignal;
      signal.throwIfAborted();
      if (closed || inFlight) throw new Error('PDF page session is unavailable.');
      const current =
        worker ??
        startWorker(() => {
          worker = undefined;
        });
      const firstTask = !worker;
      worker = current;
      if (firstTask) spawnCount += 1;
      inFlight = true;
      const kill = () => current.child.kill('SIGKILL');
      signal.addEventListener('abort', kill, { once: true });
      const { promise, resolve } = Promise.withResolvers<PageResponse | undefined>();
      const onMessage = (message: PageResponse) => resolve(message);
      current.child.once('message', onMessage);
      try {
        current.send({ ...(firstTask ? { bytes: bytes.toString('base64') } : {}), task });
        if (signal.aborted) kill();
        const response = await Promise.race([promise, current.closed.then(() => undefined)]);
        if (signal.aborted || current.failure || !response?.result || response.error) {
          if (response || signal.aborted) kill();
          await current.closed;
          if (signal.aborted)
            throw signal.reason instanceof Error
              ? signal.reason
              : new Error('PDF page processing cancelled.', { cause: signal.reason });
          throw current.failure ?? new Error('PDF page processing failed.');
        }
        return response.result;
      } finally {
        current.child.off('message', onMessage);
        signal.removeEventListener('abort', kill);
        inFlight = false;
      }
    },
    async close() {
      try {
        if (!closed) {
          closed = true;
          bytes = Buffer.alloc(0);
          if (inFlight || parentSignal?.aborted) abort();
          else worker?.send({ close: true });
        }
        await worker?.closed;
      } finally {
        parentSignal?.removeEventListener('abort', abort);
      }
    },
  };
};

export function runPdfPageTask(
  input: Buffer | PdfPageSession,
  task: Inspection,
  signal: AbortSignal
): Promise<InspectedPdfPages>;
export function runPdfPageTask(
  input: Buffer | PdfPageSession,
  task: Render,
  signal: AbortSignal
): Promise<RenderedPdfPage>;
/** Keeps PDF.js CPU work and cleanup outside the HTTP process, including on cancellation. */
export function runPdfPageTask(
  input: Buffer | PdfPageSession,
  task: Inspection | Render,
  signal: AbortSignal
): Promise<PageResult> {
  signal.throwIfAborted();
  if (!Buffer.isBuffer(input)) return input.run(task, signal);
  const session = createPdfPageSession(input);
  return session.run(task, signal).finally(() => session.close());
}
