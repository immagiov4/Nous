import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const INVALID_MERMAID_RESPONSE_MESSAGE = 'Mermaid validation process returned an invalid response.';
type ParseResult = boolean | 'parser-error';
interface Caller {
  resolve: (result: ParseResult) => void;
  reject: (error: unknown) => void;
}
type Batch = Map<string, Set<Caller>>;

let queued: Batch = new Map();
let active: Batch | undefined;
let flushScheduled = false;
let spawnCount = 0;
let reuseHits = 0;

const runMermaidValidation = (
  codes: readonly string[],
  controller: AbortController
): Promise<ParseResult[]> =>
  new Promise((resolve, reject) => {
    let inputError: Error | undefined;
    let output: { error: Error | null; stdout: string } | undefined;
    const child = execFile(
      process.execPath,
      [
        fileURLToPath(new URL('./mermaidValidationProcess.mjs', import.meta.url)),
        '--classify-batch',
      ],
      { windowsHide: true },
      (error, stdout) => {
        output = { error, stdout };
      }
    );
    const abort = () => child.kill('SIGKILL');
    controller.signal.addEventListener('abort', abort, { once: true });
    child.once('close', () => {
      controller.signal.removeEventListener('abort', abort);
      if (inputError || output?.error || !output) {
        reject(
          new Error('Mermaid validation process failed.', { cause: inputError ?? output?.error })
        );
        return;
      }
      try {
        const results: unknown = JSON.parse(output.stdout);
        if (
          !Array.isArray(results) ||
          results.length !== codes.length ||
          !results.every(result => typeof result === 'boolean' || result === 'parser-error')
        )
          throw new Error(INVALID_MERMAID_RESPONSE_MESSAGE);
        resolve(results);
      } catch {
        reject(new Error(INVALID_MERMAID_RESPONSE_MESSAGE));
      }
    });
    child.stdin?.on('error', error => {
      inputError = error;
      abort();
    });
    child.stdin?.end(JSON.stringify(codes));
  });

let activeController: AbortController | undefined;

const scheduleBatch = () => {
  if (active || flushScheduled || !queued.size) return;
  flushScheduled = true;
  queueMicrotask(() => {
    flushScheduled = false;
    const batch = queued;
    if (!batch.size) return;
    queued = new Map();
    active = batch;
    const controller = new AbortController();
    activeController = controller;
    const codes = [...batch.keys()];
    const started = performance.now();
    spawnCount += 1;
    const finish = () => {
      active = undefined;
      activeController = undefined;
      console.info('[Nous][Mermaid] Validation batch', {
        spawnCount,
        inputCount: codes.length,
        reuseHits,
        durationMs: Math.round(performance.now() - started),
      });
      scheduleBatch();
    };
    void runMermaidValidation(codes, controller).then(
      results => {
        finish();
        for (const [index, code] of codes.entries()) {
          for (const caller of batch.get(code) ?? []) caller.resolve(results[index]);
        }
      },
      error => {
        finish();
        for (const callers of batch.values()) {
          for (const caller of callers) caller.reject(error);
        }
      }
    );
  });
};

const requestParse = async (code: string, signal: AbortSignal): Promise<ParseResult> => {
  signal.throwIfAborted();
  const running = active?.get(code);
  const batch = running && !activeController?.signal.aborted && active ? active : queued;
  const existing = batch.get(code);
  const callers = existing ?? new Set<Caller>();
  if (existing) reuseHits += 1;
  else batch.set(code, callers);
  return new Promise((resolve, reject) => {
    const removeAbortListener = () => signal.removeEventListener('abort', abort);
    const caller: Caller = {
      resolve(result) {
        removeAbortListener();
        resolve(result);
      },
      reject(error) {
        removeAbortListener();
        reject(error);
      },
    };
    const abort = () => {
      callers.delete(caller);
      caller.reject(signal.reason);
      if (batch === queued && !callers.size) batch.delete(code);
      if (batch === active && [...batch.values()].every(group => !group.size)) {
        activeController?.abort();
      }
    };
    callers.add(caller);
    signal.addEventListener('abort', abort, { once: true });
    scheduleBatch();
  });
};

/** Parses in an isolated DOM process; classification callers may treat unknown types as non-diagrams. */
export const isParseableMermaid = async (
  code: string,
  signal: AbortSignal,
  unknownDiagramIsInvalid = false
): Promise<boolean> => {
  const result = await requestParse(code, signal);
  if (result === 'parser-error' && !unknownDiagramIsInvalid) {
    throw new Error('Mermaid validation process failed.');
  }
  return result === true;
};

/** Classifies inputs in order, sharing work with other validation calls. */
export const classifyMermaidInputs = async (
  codes: readonly string[],
  signal: AbortSignal
): Promise<boolean[]> => {
  signal.throwIfAborted();
  // Each lookup removes its own listener without stacking listeners on the caller's signal.
  const parsed = await Promise.all(
    codes.map(code => requestParse(code, AbortSignal.any([signal])))
  );
  return parsed.map(result => result === true);
};
