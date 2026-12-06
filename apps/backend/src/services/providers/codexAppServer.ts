import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { createInterface, type Interface as ReadLineInterface } from 'node:readline';
import { Readable } from 'node:stream';
import type { ReasoningEffort } from '../../config/modelConfig.js';
import {
  bindModelCallPhase,
  withModelCallDiagnostics,
} from '../../workflows/diagnostics/modelCallDiagnostics.js';
import {
  currentWorkflowAttempt,
  recordWorkflowAiUsage,
  type WorkflowAiUsage,
} from '../../workflows/diagnostics/workflowAiMetering.js';
import { toWorkflowErrorDiagnostic } from '../../workflows/diagnostics/workflowErrorDiagnostics.js';
import { startModelExchange } from '../../workflows/shared/modelExchanges.js';

const CODEX_REQUEST_TIMEOUT_MS = 30_000;
const CODEX_PARSER_REJECTION = 'Failed to deserialize JSONRPCMessage';
const CODEX_PARSER_DIAGNOSTIC = `ERROR codex_app_server_transport::transport: ${CODEX_PARSER_REJECTION}:`;
export const CODEX_TURN_TIMEOUT_MS = 10 * 60_000;
const CODEX_BASE_INSTRUCTIONS =
  'You are the Nous Reader text engine. Use only capabilities explicitly supplied by Nous. Never inspect the host filesystem, environment, applications, or browser. If a dynamic tool returns status "awaiting_client_result", end the turn immediately without inventing its result.';
const CODEX_OFFLINE_INSTRUCTION = 'Do not access the network.';
const CODEX_SERVER_TOOL_INSTRUCTION =
  'Do not access the network directly. Only the explicitly registered server-side dynamic tools may perform authorized server-side operations. This does not grant shell, browser, native web search, or any other network access.';
const CODEX_WEB_RESEARCH_INSTRUCTION =
  'Web search is available for this research request. Search and open enough relevant sources to support the requested result, and preserve source URLs in the structured output.';
const CODEX_IMAGE_GENERATION_INSTRUCTION =
  'The built-in image generation capability is available for this request. Use it exactly once to generate the requested PNG.';
const CODEX_DELEGATED_TOOL_RESULT = JSON.stringify({ status: 'awaiting_client_result' });
const CODEX_DISABLED_BUILTIN_FEATURES = [
  'apps',
  'auth_elicitation',
  'browser_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'computer_use',
  'code_mode_host',
  'goals',
  'hooks',
  'image_generation',
  'memories',
  'multi_agent',
  'plugins',
  'request_permissions_tool',
  'shell_tool',
  'skill_mcp_dependency_install',
  'tool_call_mcp_elicitation',
  'tool_suggest',
  'unified_exec',
  'workspace_dependencies',
] as const;
const CODEX_SAFE_ENVIRONMENT_VARIABLES = [
  'APPDATA',
  'COMSPEC',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'LANG',
  'LC_ALL',
  'LOCALAPPDATA',
  'LOGNAME',
  'PATH',
  'PATHEXT',
  'SHELL',
  'SYSTEMROOT',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
  'USER',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
  'WINDIR',
] as const;
const CODEX_CLIENT_INFO = {
  name: 'nous_reader',
  title: 'Nous Reader',
  version: '0.0.0',
} as const;

type JsonRpcId = number | string;
type JsonObject = Record<string, unknown>;

interface PendingRequest {
  cleanup: () => void;
  reject: (error: unknown) => void;
  resolve: (result: unknown) => void;
  timeout: ReturnType<typeof setTimeout>;
}

interface JsonRpcRequest {
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

interface CodexProcess {
  kill: () => unknown;
  once: (event: 'error' | 'exit', listener: (...argumentsValue: unknown[]) => void) => unknown;
  stderr: Readable;
  stdin: {
    end: () => unknown;
    write: (chunk: string) => unknown;
  };
  stdout: Readable;
}

export interface CodexAccountSummary {
  email?: string;
  requiresOpenaiAuth: boolean;
  type?: string;
}

export interface CodexModelSummary {
  defaultReasoningEffort?: string;
  model: string;
  supportedReasoningEfforts: string[];
  supportsFast?: boolean;
}

export interface CodexTurnTool {
  description: string;
  execute?: (argumentsValue: unknown, callId: string) => Promise<unknown>;
  inputSchema: JsonObject;
  name: string;
}

export type CodexToolExecution = 'client' | 'server';

export interface CodexTurnInput {
  slot?: string;
  role?: string;
  outputSchemaName?: string;
  allowImageGeneration?: boolean;
  allowWebSearch?: boolean;
  developerInstructions: string;
  input: Array<{ text: string; type: 'text' } | { type: 'image'; url: string }>;
  model: string;
  onImageGenerated?: (result: string) => void;
  onWebSearchCompleted?: () => void;
  onUsage?: (usage: Omit<WorkflowAiUsage, 'model' | 'provider'>) => void;
  onReasoningDelta?: (delta: string) => void;
  onTextDelta?: (delta: string) => void;
  onToolEnd?: (callId: string, output: unknown) => void;
  onToolStart?: (
    callId: string,
    name: string,
    input: unknown,
    execution: CodexToolExecution
  ) => void;
  outputSchema?: JsonObject;
  readOutputDrain?: () => Promise<void> | undefined;
  reasoningEffort: ReasoningEffort;
  serviceTier?: 'fast';
  signal?: AbortSignal;
  tools?: CodexTurnTool[];
}

export const normalizeCodexReasoningEffort = (
  reasoningEffort: ReasoningEffort
): Exclude<ReasoningEffort, 'minimal' | 'none'> =>
  reasoningEffort === 'none' || reasoningEffort === 'minimal' ? 'low' : reasoningEffort;

export class CodexAppServerError extends Error {
  constructor(
    message: string,
    readonly code: 'disabled' | 'not_authenticated' | 'process' | 'protocol' | 'timeout',
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'CodexAppServerError';
  }
}

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null;

const readString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined;

const readText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

const readThreadId = (value: unknown): string | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }

  const directThreadId = readString(value.threadId);
  if (directThreadId) {
    return directThreadId;
  }

  return isRecord(value.thread) ? readString(value.thread.id) : undefined;
};

const makeProtocolError = (message: unknown): CodexAppServerError => {
  if (isRecord(message) && isRecord(message.error)) {
    const details = readString(message.error.message);
    return new CodexAppServerError(details || 'Codex app-server request failed.', 'protocol');
  }
  return new CodexAppServerError('Codex app-server request failed.', 'protocol');
};

const tagRpcFailure = (error: unknown, method: string) => {
  const message = error instanceof Error ? error.message : 'Codex RPC request failed.';
  const failure =
    error instanceof CodexAppServerError
      ? new CodexAppServerError(message, error.code, { cause: error.cause })
      : new CodexAppServerError(message, 'process', { cause: error });
  return Object.assign(failure, { stage: method });
};

export class CodexJsonRpcClient {
  readonly #lineReader: ReadLineInterface;
  readonly #notificationListeners = new Set<(method: string, params: unknown) => void>();
  readonly #failureListeners = new Set<(error: unknown) => void>();
  readonly #pendingRequests = new Map<string, PendingRequest>();
  readonly #pendingLines: string[] = [];
  #nextPendingLine = 0;
  #outputPaused = false;
  #outputDrain?: Promise<void>;
  #readOutputDrain?: () => Promise<void> | undefined;
  #closed = false;
  #closedReason: unknown;
  #nextRequestId = 1;
  #serverRequestHandler?: (request: JsonRpcRequest) => Promise<unknown>;
  #stderrPrefix = '';
  #stderrPhase: 'timestamp' | 'diagnostic' | 'ignore' = 'timestamp';
  readonly #onStderr = (chunk: Buffer | string): void => {
    if (this.#closed) return;
    for (const character of String(chunk)) {
      if (!this.#matchesParserDiagnostic(character)) continue;
      // Project an explicit transport diagnostic; stderr may also contain request contents.
      const cause = Object.assign(new Error(`${CODEX_PARSER_REJECTION}.`), {
        code: 'jsonrpc_deserialization_failed',
      });
      this.close(
        new CodexAppServerError('Codex app-server rejected a JSON-RPC message.', 'protocol', {
          cause,
        })
      );
      return;
    }
  };

  #matchesParserDiagnostic(character: string): boolean {
    if (character === '\n') {
      this.#stderrPrefix = '';
      this.#stderrPhase = 'timestamp';
      return false;
    }
    if (this.#stderrPhase === 'ignore') return false;
    if (this.#stderrPhase === 'timestamp') {
      // Codex's default stderr renderer prefixes each record with an RFC 3339 timestamp.
      if (character === ' ') this.#stderrPhase = 'diagnostic';
      else if (!/[\dT:.+Z-]/u.test(character)) this.#stderrPhase = 'ignore';
      return false;
    }
    if (character !== CODEX_PARSER_DIAGNOSTIC[this.#stderrPrefix.length]) {
      this.#stderrPrefix = '';
      this.#stderrPhase = 'ignore';
      return false;
    }
    this.#stderrPrefix += character;
    return this.#stderrPrefix === CODEX_PARSER_DIAGNOSTIC;
  }

  constructor(
    readonly process: CodexProcess,
    private readonly requestTimeoutMs = CODEX_REQUEST_TIMEOUT_MS
  ) {
    this.#lineReader = createInterface({ input: process.stdout });
    this.#lineReader.on('line', line => {
      if (this.#closed) return;
      // readline can emit the remaining lines of a chunk after pause().
      if (this.#outputPaused) this.#pendingLines.push(line);
      else this.#dispatchLine(line);
    });
    process.stderr.on('data', this.#onStderr);
    process.once('error', error =>
      this.close(error instanceof Error ? error : new Error(String(error)))
    );
    process.once('exit', code => {
      if (!this.#closed) {
        this.close(
          new CodexAppServerError(
            `Codex app-server exited with code ${code ?? 'unknown'}.`,
            'process'
          )
        );
      }
    });
  }

  async request(
    method: string,
    params?: unknown,
    options: { signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<unknown> {
    options.signal?.throwIfAborted();
    if (this.#closed) {
      throw tagRpcFailure(this.#closedReason, method);
    }

    const id = this.#nextRequestId++;
    let abortImmediate: ReturnType<typeof setImmediate> | undefined;
    const onAbort = () => {
      // Drain a response already buffered on stdout so a started turn can be interrupted.
      abortImmediate = setImmediate(() => {
        this.close(options.signal?.reason);
      });
    };
    const cleanup = () => {
      if (abortImmediate) clearImmediate(abortImmediate);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const result = new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pendingRequests.delete(String(id));
        cleanup();
        reject(new CodexAppServerError(`Codex app-server timed out during ${method}.`, 'timeout'));
      }, options.timeoutMs ?? this.requestTimeoutMs);
      timeout.unref?.();
      this.#pendingRequests.set(String(id), { cleanup, reject, resolve, timeout });
      options.signal?.addEventListener('abort', onAbort, { once: true });
    });

    this.#write({ id, method, ...(params === undefined ? {} : { params }) });
    return result.catch(error => {
      // Caller cancellation retains its identity for interruption handling.
      if (options.signal?.aborted && error === options.signal.reason) throw error;
      throw tagRpcFailure(error, method);
    });
  }

  notify(method: string, params?: unknown): void {
    this.#write({ method, ...(params === undefined ? {} : { params }) });
  }

  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.#notificationListeners.add(listener);
    return () => this.#notificationListeners.delete(listener);
  }

  /** Pause the dedicated process once the HTTP writer has queued its current output. */
  pauseOutputWhen(readDrain: () => Promise<void> | undefined): void {
    this.#readOutputDrain = readDrain;
  }

  onFailure(listener: (error: unknown) => void): () => void {
    this.#failureListeners.add(listener);
    return () => this.#failureListeners.delete(listener);
  }

  handleServerRequests(handler: (request: JsonRpcRequest) => Promise<unknown>): void {
    this.#serverRequestHandler = handler;
  }

  close(
    reason: unknown = new CodexAppServerError('Codex app-server connection closed.', 'process')
  ): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#closedReason = reason;
    this.#stderrPrefix = '';
    this.#pendingLines.length = 0;
    this.#outputDrain = undefined;
    this.process.stderr.off('data', this.#onStderr);
    this.#lineReader.close();
    this.process.stdin.end();
    this.process.kill();
    this.#failPending(reason);
  }

  #write(message: JsonObject): void {
    if (this.#closed) {
      throw new CodexAppServerError('Codex app-server connection is closed.', 'process');
    }
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #dispatchLine(line: string): void {
    this.#handleLine(line);
    const drain = this.#readOutputDrain?.();
    if (!drain || drain === this.#outputDrain || this.#closed) return;
    this.#outputDrain = drain;
    this.#outputPaused = true;
    this.#lineReader.pause();
    const resume = () => this.#resumeOutput();
    // Aborting a write also releases the pipe so the interrupt can reach its terminal state.
    void drain.then(resume, resume);
  }

  #resumeOutput(): void {
    if (this.#closed) return;
    this.#outputPaused = false;
    while (
      !this.#closed &&
      !this.#outputPaused &&
      this.#nextPendingLine < this.#pendingLines.length
    ) {
      this.#dispatchLine(this.#pendingLines[this.#nextPendingLine++]);
    }
    if (this.#nextPendingLine >= this.#pendingLines.length) {
      this.#pendingLines.length = 0;
      this.#nextPendingLine = 0;
    }
    if (!this.#closed && !this.#outputPaused) this.#lineReader.resume();
  }

  #handleLine(line: string): void {
    if (!line.trim()) {
      return;
    }

    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch (cause) {
      this.#failPending(
        new CodexAppServerError('Codex app-server returned invalid JSON.', 'protocol', { cause })
      );
      return;
    }

    if (!isRecord(message)) {
      return;
    }

    if (message.id !== undefined && ('result' in message || 'error' in message)) {
      this.#resolveResponse(message);
      return;
    }

    const method = readString(message.method);
    if (!method) {
      return;
    }

    if (message.id !== undefined) {
      void this.#respondToServerRequest({
        id: message.id as JsonRpcId,
        method,
        ...('params' in message ? { params: message.params } : {}),
      });
      return;
    }

    for (const listener of this.#notificationListeners) {
      listener(method, message.params);
    }
  }

  #resolveResponse(message: JsonObject): void {
    const requestId = String(message.id);
    const pending = this.#pendingRequests.get(requestId);
    if (!pending) {
      return;
    }

    this.#pendingRequests.delete(requestId);
    clearTimeout(pending.timeout);
    pending.cleanup();
    if ('error' in message) {
      pending.reject(makeProtocolError(message));
      return;
    }
    pending.resolve(message.result);
  }

  async #respondToServerRequest(request: JsonRpcRequest): Promise<void> {
    try {
      if (!this.#serverRequestHandler) {
        throw new Error(`Unsupported server request: ${request.method}`);
      }
      const result = await this.#serverRequestHandler(request);
      if (this.#closed) return;
      this.#write({ id: request.id, result });
    } catch (error) {
      console.error('[Codex app-server] Client tool request failed.', {
        diagnostic: toWorkflowErrorDiagnostic(error),
        method: request.method,
      });
      if (this.#closed) return;
      this.#write({
        id: request.id,
        error: { code: -32_603, message: 'Operazione non riuscita.' },
      });
    }
  }

  #failPending(error: unknown): void {
    for (const pending of this.#pendingRequests.values()) {
      clearTimeout(pending.timeout);
      pending.cleanup();
      pending.reject(error);
    }
    this.#pendingRequests.clear();
    for (const listener of this.#failureListeners) listener(error);
  }
}

export const isCodexAppServerEnabled = (): boolean =>
  process.env.CODEX_APP_SERVER_ENABLED === 'true';

export const buildCodexAppServerCommand = (
  binary: string,
  options: {
    allowImageGeneration?: boolean;
    allowWebSearch?: boolean;
    hasDynamicTools?: boolean;
  } = {}
): string[] => [
  binary,
  'app-server',
  '--stdio',
  '-c',
  'shell_environment_policy.inherit=none',
  '-c',
  'mcp_servers={}',
  ...CODEX_DISABLED_BUILTIN_FEATURES.filter(
    feature =>
      !(feature === 'image_generation' && options.allowImageGeneration) &&
      !(
        feature === 'code_mode_host' &&
        (options.allowImageGeneration || options.allowWebSearch || options.hasDynamicTools)
      )
  ).flatMap(feature => ['--disable', feature]),
  ...(options.allowImageGeneration ? ['--enable', 'image_generation'] : []),
  ...(options.allowImageGeneration || options.allowWebSearch || options.hasDynamicTools
    ? ['--enable', 'code_mode_host']
    : []),
];

export const buildCodexAppServerEnvironment = (
  sourceEnvironment: NodeJS.ProcessEnv
): Record<string, string> => {
  const environment: Record<string, string> = {};
  for (const name of CODEX_SAFE_ENVIRONMENT_VARIABLES) {
    const value =
      name === 'PATH' ? sourceEnvironment.PATH || sourceEnvironment.Path : sourceEnvironment[name];
    if (value) {
      environment[name] = value;
    }
  }

  const codexHome = sourceEnvironment.CODEX_HOME?.trim();
  if (codexHome) {
    environment.CODEX_HOME = codexHome;
  }
  return environment;
};

declare const Bun: {
  spawn(
    command: string[],
    options: {
      cwd: string;
      env: Record<string, string>;
      stdin: 'pipe';
      stdout: 'pipe';
      stderr: 'pipe';
    }
  ): {
    exited: Promise<number>;
    kill(): void;
    stdin: { end(): void; write(chunk: string): void };
    stdout: ReadableStream<Uint8Array>;
    stderr: ReadableStream<Uint8Array>;
  };
};

const spawnCodexAppServer = (
  options: {
    allowImageGeneration?: boolean;
    allowWebSearch?: boolean;
    hasDynamicTools?: boolean;
  } = {}
): CodexProcess => {
  const binary = process.env.CODEX_BINARY?.trim() || 'codex';
  const subprocess = Bun.spawn(buildCodexAppServerCommand(binary, options), {
    cwd: process.env.CODEX_WORKING_DIRECTORY?.trim() || tmpdir(),
    env: buildCodexAppServerEnvironment(process.env),
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const events = new EventEmitter();
  subprocess.exited.then(
    code => events.emit('exit', code),
    error => events.emit('error', error)
  );

  return {
    kill: () => subprocess.kill(),
    once: (event, listener) => events.once(event, listener),
    stderr: Readable.fromWeb(subprocess.stderr as never),
    stdin: {
      end: () => subprocess.stdin.end(),
      write: chunk => subprocess.stdin.write(chunk),
    },
    stdout: Readable.fromWeb(subprocess.stdout as never),
  };
};

export const startCodexAppServerClient = async (
  spawnProcess: () => CodexProcess = spawnCodexAppServer,
  signal?: AbortSignal
): Promise<CodexJsonRpcClient> => {
  signal?.throwIfAborted();
  if (!isCodexAppServerEnabled()) {
    throw new CodexAppServerError('Codex app-server is disabled.', 'disabled');
  }

  const client = new CodexJsonRpcClient(spawnProcess());
  try {
    await client.request(
      'initialize',
      {
        clientInfo: CODEX_CLIENT_INFO,
        capabilities: { experimentalApi: true },
      },
      { signal }
    );
    signal?.throwIfAborted();
    client.notify('initialized');
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
};

let managedAccountClientPromise: Promise<CodexJsonRpcClient> | null = null;

export const getManagedCodexAccountClient = (): Promise<CodexJsonRpcClient> => {
  managedAccountClientPromise ??= startCodexAppServerClient().catch(error => {
    managedAccountClientPromise = null;
    throw error;
  });
  return managedAccountClientPromise;
};

const resetManagedCodexAccountClient = async (): Promise<void> => {
  const pendingClient = managedAccountClientPromise;
  managedAccountClientPromise = null;
  if (pendingClient) {
    (await pendingClient.catch(() => null))?.close();
  }
};

export const closeManagedCodexAccountClient = resetManagedCodexAccountClient;
export const resetManagedCodexAccountClientForTesting = resetManagedCodexAccountClient;

export const startCodexDeviceLogin = async (): Promise<unknown> => {
  const client = await getManagedCodexAccountClient();
  return client.request('account/login/start', { type: 'chatgptDeviceCode' });
};

export const cancelCodexLogin = async (loginId: string): Promise<void> => {
  const client = await getManagedCodexAccountClient();
  await client.request('account/login/cancel', { loginId });
};

export const logoutCodexAccount = async (): Promise<void> => {
  const client = await getManagedCodexAccountClient();
  await client.request('account/logout');
  await resetManagedCodexAccountClient();
};

const parseAccountSummary = (response: unknown): CodexAccountSummary => {
  if (!isRecord(response)) {
    throw new CodexAppServerError('Codex account response is invalid.', 'protocol');
  }

  const account = isRecord(response.account) ? response.account : undefined;
  return {
    requiresOpenaiAuth: response.requiresOpenaiAuth === true,
    ...(account
      ? {
          email: readString(account.email),
          type: readString(account.type),
        }
      : {}),
  };
};

export const readCodexAccount = async (
  client: CodexJsonRpcClient,
  signal?: AbortSignal
): Promise<CodexAccountSummary> =>
  parseAccountSummary(await client.request('account/read', { refreshToken: false }, { signal }));

const supportsCodexFastTier = (model: JsonObject): boolean => {
  if (
    Array.isArray(model.serviceTiers) &&
    model.serviceTiers.some(
      tier => isRecord(tier) && (tier.id === 'fast' || tier.id === 'priority')
    )
  ) {
    return true;
  }
  return Array.isArray(model.additionalSpeedTiers) && model.additionalSpeedTiers.includes('fast');
};

const readCodexModelSummary = (entry: unknown): CodexModelSummary | undefined => {
  if (!isRecord(entry)) return undefined;
  const model = readString(entry.model);
  if (!model) return undefined;
  return {
    model,
    defaultReasoningEffort: readString(entry.defaultReasoningEffort),
    supportedReasoningEfforts: Array.isArray(entry.supportedReasoningEfforts)
      ? entry.supportedReasoningEfforts
          .map(effort => (isRecord(effort) ? readString(effort.reasoningEffort) : undefined))
          .filter(effort => effort !== undefined)
      : [],
    ...(supportsCodexFastTier(entry) ? { supportsFast: true } : {}),
  };
};

export const listCodexModels = async (client: CodexJsonRpcClient): Promise<CodexModelSummary[]> => {
  const models: CodexModelSummary[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  do {
    const response = await client.request('model/list', cursor ? { cursor } : {});
    if (!isRecord(response) || !Array.isArray(response.data)) {
      throw new CodexAppServerError('Codex model response is invalid.', 'protocol');
    }

    for (const entry of response.data) {
      const model = readCodexModelSummary(entry);
      if (model) models.push(model);
    }

    const nextCursor = readString(response.nextCursor);
    if (!nextCursor || seenCursors.has(nextCursor)) {
      cursor = undefined;
    } else {
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
  } while (cursor);

  return models;
};

const requireAuthenticatedCodexAccount = async (
  client: CodexJsonRpcClient,
  signal?: AbortSignal
): Promise<void> => {
  const account = await readCodexAccount(client, signal);
  if (account.requiresOpenaiAuth && !account.type) {
    throw new CodexAppServerError('Codex is not authenticated.', 'not_authenticated');
  }
};

const readAgentMessageText = (params: unknown): string | undefined => {
  if (!isRecord(params) || !isRecord(params.item) || params.item.type !== 'agentMessage') {
    return undefined;
  }
  return readText(params.item.text);
};

const readCompletedReasoningSummary = (params: unknown): string | undefined => {
  if (!isRecord(params) || !isRecord(params.item) || params.item.type !== 'reasoning') {
    return undefined;
  }

  const summary = Array.isArray(params.item.summary)
    ? params.item.summary
        .map(part => (isRecord(part) ? readText(part.text) : undefined))
        .filter((part): part is string => Boolean(part))
        .join('\n')
    : '';
  return readText(summary);
};

const readCompletedImageResult = (params: unknown): string | undefined => {
  if (
    !isRecord(params) ||
    !isRecord(params.item) ||
    params.item.type !== 'imageGeneration' ||
    params.item.status !== 'completed'
  ) {
    return undefined;
  }
  return readText(params.item.result);
};

const readTurnStatus = (params: unknown): string | undefined => {
  if (!isRecord(params) || !isRecord(params.turn)) {
    return undefined;
  }
  return readString(params.turn.status);
};

const readNonNegativeNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

const readTurnTokenUsage = (
  params: unknown
): {
  readonly turnId: string;
  readonly usage: Omit<WorkflowAiUsage, 'model' | 'provider'>;
} | null => {
  if (!isRecord(params) || !isRecord(params.tokenUsage) || !isRecord(params.tokenUsage.last)) {
    return null;
  }
  const turnId = readString(params.turnId);
  const inputTokens = readNonNegativeNumber(params.tokenUsage.last.inputTokens);
  const outputTokens = readNonNegativeNumber(params.tokenUsage.last.outputTokens);
  const reasoningTokens = readNonNegativeNumber(params.tokenUsage.last.reasoningOutputTokens);
  const cacheReadTokens = readNonNegativeNumber(params.tokenUsage.last.cachedInputTokens);
  if (
    !turnId ||
    inputTokens === undefined ||
    outputTokens === undefined ||
    reasoningTokens === undefined ||
    cacheReadTokens === undefined
  ) {
    return null;
  }
  return {
    turnId,
    usage: { cacheReadTokens, inputTokens, outputTokens, reasoningTokens },
  };
};

const readStartedTurnId = (response: unknown): string | undefined =>
  isRecord(response) && isRecord(response.turn) ? readString(response.turn.id) : undefined;

const readTurnFailure = (params: unknown): string | undefined => {
  if (!isRecord(params) || !isRecord(params.turn)) {
    return undefined;
  }

  const error = params.turn.error;
  if (typeof error === 'string') {
    return readString(error);
  }
  if (!isRecord(error)) {
    return undefined;
  }

  return [error.code, error.codexErrorInfo, error.message, error.additionalDetails]
    .map(readString)
    .filter((value): value is string => Boolean(value))
    .join(': ');
};

const pendingCodexUsage = new AsyncLocalStorage<Set<Promise<void>>>();

/** Await this scope's metered turns before persisting evidence, including after interruption. */
export const withSettledCodexUsage = async <Result>(
  operation: () => Promise<Result>
): Promise<Result> => {
  const pending = new Set<Promise<void>>();
  return pendingCodexUsage.run(pending, async () => {
    try {
      return await operation();
    } finally {
      await Promise.all(pending);
    }
  });
};

interface CodexTurnExecution {
  readonly result: Promise<string>;
  readonly settled: Promise<void>;
}

const codexBaseInstructions = (turn: CodexTurnInput): string => {
  let networkInstruction = CODEX_OFFLINE_INSTRUCTION;
  if (turn.allowWebSearch) networkInstruction = CODEX_WEB_RESEARCH_INSTRUCTION;
  else if (turn.tools?.some(tool => tool.execute))
    networkInstruction = CODEX_SERVER_TOOL_INSTRUCTION;
  return [
    CODEX_BASE_INSTRUCTIONS,
    networkInstruction,
    ...(turn.allowImageGeneration ? [CODEX_IMAGE_GENERATION_INSTRUCTION] : []),
  ].join('\n');
};

type ExchangeCapture = ReturnType<typeof startModelExchange>;

const captureCodexToolItem = (capture: NonNullable<ExchangeCapture>, item: JsonObject): void => {
  const { type, id, action, result, status } = item;
  const previous = capture.exchange.toolCalls.find(call => isRecord(call) && id && call.id === id);
  const contents = { type, id, action, result, status };
  if (isRecord(previous)) Object.assign(previous, contents);
  else capture.exchange.toolCalls.push(contents);
};

const captureCodexNotification = (
  capture: ExchangeCapture,
  captured: { summaries: Map<string, string>; messages: Map<string, string> },
  method: string,
  params: unknown
): void => {
  if (!capture || !isRecord(params)) return;
  const { exchange } = capture;
  const { summaries, messages } = captured;
  if (method === 'item/agentMessage/delta') {
    const id = readString(params.itemId) ?? '';
    messages.set(id, (messages.get(id) ?? '') + (readText(params.delta) ?? ''));
    exchange.response = [...messages.values()].join('\n\n');
  }
  if (method === 'item/reasoning/textDelta') {
    exchange.reasoningText = (exchange.reasoningText ?? '') + (readText(params.delta) ?? '');
  }
  if (method === 'item/reasoning/summaryTextDelta') {
    const id = readString(params.itemId) ?? '';
    summaries.set(id, (summaries.get(id) ?? '') + (readText(params.delta) ?? ''));
    exchange.reasoningSummary = [...summaries.values()].join('\n');
  }
  if ((method === 'item/started' || method === 'item/completed') && isRecord(params.item)) {
    const item = params.item;
    if (method === 'item/completed' && item.type === 'agentMessage') {
      messages.set(readString(item.id) ?? '', readAgentMessageText(params) ?? '');
      exchange.response = [...messages.values()].join('\n\n');
    } else if (item.type === 'reasoning') {
      // Completed summaries cover providers that omit summary deltas.
      const summary = readCompletedReasoningSummary(params);
      if (summary) {
        summaries.set(readString(item.id) ?? '', summary);
        exchange.reasoningSummary = [...summaries.values()].join('\n');
      }
    } else if (item.type === 'webSearch' || item.type === 'imageGeneration') {
      captureCodexToolItem(capture, item);
    }
  }
};

const failedCodexTurnStartup = (turn: CodexTurnInput, error: unknown): CodexTurnExecution => ({
  result: Promise.reject(error),
  settled: turn.signal?.aborted
    ? recordWorkflowAiUsage({ model: turn.model, provider: 'codex' }).then(
        () => undefined,
        () => undefined
      )
    : Promise.resolve(),
});

const startCodexAppServerTurnWithClient = async (
  turn: CodexTurnInput,
  client: CodexJsonRpcClient
): Promise<CodexTurnExecution> => {
  const capture = startModelExchange(() => ({
    provider: 'codex',
    model: turn.model,
    slot: turn.slot,
    role: turn.role,
    reasoningEffort: normalizeCodexReasoningEffort(turn.reasoningEffort),
    serviceTier: turn.serviceTier ?? 'normal',
    workflow: currentWorkflowAttempt(),
    request: {
      system: codexBaseInstructions(turn),
      developer: turn.developerInstructions,
      input: turn.input,
      outputSchemaName: turn.outputSchemaName,
      outputSchema: turn.outputSchema,
      tools: turn.tools?.map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      })),
    },
  }));
  try {
    return await executeCodexAppServerTurn(turn, client, capture);
  } catch (error) {
    if (turn.signal?.aborted) client.close();
    capture?.finish('error', error);
    return failedCodexTurnStartup(turn, error);
  }
};

const executeCodexAppServerTurn = async (
  turn: CodexTurnInput,
  client: CodexJsonRpcClient,
  capture: ExchangeCapture
): Promise<CodexTurnExecution> => {
  const markPhase = bindModelCallPhase();
  turn.signal?.throwIfAborted();
  let completedText = '';
  let streamedText = '';
  let hasStreamedReasoningText = false;
  let streamedReasoningSummary = '';
  const captured = capture && {
    summaries: new Map<string, string>(),
    messages: new Map<string, string>(),
  };
  const usageByTurnId = new Map<string, Omit<WorkflowAiUsage, 'model' | 'provider'>>();

  await requireAuthenticatedCodexAccount(client, turn.signal);
  const toolsByName = new Map((turn.tools || []).map(tool => [tool.name, tool]));
  client.handleServerRequests(async request => {
    if (request.method !== 'item/tool/call' || !isRecord(request.params)) {
      throw new Error(`Unsupported Codex server request: ${request.method}`);
    }

    const name = readString(request.params.tool);
    const callId = readString(request.params.callId);
    const tool = name ? toolsByName.get(name) : undefined;
    if (!tool || !callId) {
      throw new Error('Unknown Codex dynamic tool call.');
    }

    const argumentsValue = request.params.arguments;
    const capturedTool = capture
      ? { callId, name, input: argumentsValue, output: undefined as unknown }
      : undefined;
    if (capturedTool) capture?.exchange.toolCalls.push(capturedTool);
    const execution: CodexToolExecution = tool.execute ? 'server' : 'client';
    turn.onToolStart?.(callId, tool.name, argumentsValue, execution);
    if (!tool.execute) {
      if (capturedTool) capturedTool.output = CODEX_DELEGATED_TOOL_RESULT;
      return {
        contentItems: [{ type: 'inputText', text: CODEX_DELEGATED_TOOL_RESULT }],
        success: true,
      };
    }

    const output = await tool.execute(argumentsValue, callId);
    if (capturedTool) capturedTool.output = output;
    turn.onToolEnd?.(callId, output);
    return {
      contentItems: [{ type: 'inputText', text: JSON.stringify(output ?? null) }],
      success: true,
    };
  });

  const webSearchMode = turn.allowWebSearch ? 'live' : 'disabled';
  const threadResponse = await client.request(
    'thread/start',
    {
      approvalPolicy: 'never',
      baseInstructions: codexBaseInstructions(turn),
      config: { web_search: webSearchMode },
      cwd: process.env.CODEX_WORKING_DIRECTORY?.trim() || tmpdir(),
      developerInstructions: turn.developerInstructions,
      dynamicTools: (turn.tools || []).map(tool => ({
        type: 'function',
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })),
      ephemeral: true,
      environments: [],
      model: turn.model,
      serviceTier: turn.serviceTier,
      runtimeWorkspaceRoots: [],
      sandbox: 'read-only',
      selectedCapabilityRoots: [],
    },
    { signal: turn.signal }
  );
  const threadId = readThreadId(threadResponse);
  if (!threadId) {
    throw new CodexAppServerError('Codex did not return a thread id.', 'protocol');
  }

  let cleanupCancellation = () => undefined;
  let cleanupTurnListener = () => undefined;
  let rejectTurnCompleted: (error: unknown) => void = () => undefined;
  let resolveTurnCompleted: (result: string) => void = () => undefined;
  let turnCompletedSettled = false;
  const turnCompleted = new Promise<string>((resolve, reject) => {
    rejectTurnCompleted = error => {
      if (turnCompletedSettled) return;
      turnCompletedSettled = true;
      cleanupTurnListener();
      reject(error);
    };
    resolveTurnCompleted = result => {
      if (turnCompletedSettled) return;
      turnCompletedSettled = true;
      cleanupTurnListener();
      resolve(result);
    };

    const unsubscribe = client.onNotification((method, params) => {
      if (readThreadId(params) !== threadId) {
        return;
      }
      if (captured) captureCodexNotification(capture, captured, method, params);

      if (method === 'turn/started') markPhase('awaiting-output');

      if (method === 'thread/tokenUsage/updated') {
        const metering = readTurnTokenUsage(params);
        if (metering) usageByTurnId.set(metering.turnId, metering.usage);
        return;
      }

      if (method === 'item/agentMessage/delta' && isRecord(params)) {
        const delta = readText(params.delta);
        if (delta) {
          markPhase('receiving-output');
          streamedText += delta;
          turn.onTextDelta?.(delta);
        }
        return;
      }

      if (method === 'item/reasoning/textDelta' && isRecord(params)) {
        const delta = readText(params.delta);
        if (delta) {
          markPhase('receiving-output');
          hasStreamedReasoningText = true;
          turn.onReasoningDelta?.(delta);
        }
        return;
      }

      if (
        method === 'item/reasoning/summaryTextDelta' &&
        isRecord(params) &&
        !hasStreamedReasoningText
      ) {
        const delta = readText(params.delta);
        if (delta) {
          markPhase('receiving-output');
          streamedReasoningSummary += delta;
          turn.onReasoningDelta?.(delta);
        }
        return;
      }

      if (method === 'item/completed') {
        if (readAgentMessageText(params) || readCompletedReasoningSummary(params))
          markPhase('receiving-output');
        if (isRecord(params) && isRecord(params.item) && params.item.type === 'webSearch') {
          turn.onWebSearchCompleted?.();
        }
        const imageResult = readCompletedImageResult(params);
        if (imageResult) {
          turn.onImageGenerated?.(imageResult);
        }
        if (!hasStreamedReasoningText) {
          const completedSummary = readCompletedReasoningSummary(params);
          if (completedSummary && completedSummary !== streamedReasoningSummary) {
            const missingSummary = completedSummary.startsWith(streamedReasoningSummary)
              ? completedSummary.slice(streamedReasoningSummary.length)
              : `\n${completedSummary}`;
            streamedReasoningSummary = completedSummary;
            turn.onReasoningDelta?.(missingSummary);
          }
        }
        completedText = readAgentMessageText(params) || completedText;
        return;
      }

      if (method !== 'turn/completed') {
        return;
      }

      const status = readTurnStatus(params);
      if (capture) capture.exchange.status = status ?? 'completed';
      if (status && status !== 'completed') {
        const failure = readTurnFailure(params);
        rejectTurnCompleted(
          new CodexAppServerError(
            `Codex turn ${status}${failure ? `: ${failure}` : '.'}`,
            'protocol'
          )
        );
        return;
      }
      markPhase('completed');
      resolveTurnCompleted(completedText || streamedText);
    });
    const unsubscribeFailure = client.onFailure(rejectTurnCompleted);
    cleanupTurnListener = () => {
      unsubscribe();
      unsubscribeFailure();
      cleanupCancellation();
    };
  });

  try {
    markPhase('awaiting-ack');
    const turnResponse = await client.request(
      'turn/start',
      {
        threadId,
        input: turn.input,
        model: turn.model,
        effort: normalizeCodexReasoningEffort(turn.reasoningEffort),
        summary:
          turn.reasoningEffort === 'none' || turn.reasoningEffort === 'minimal'
            ? 'none'
            : 'detailed',
        sandboxPolicy: { type: 'readOnly' },
        ...(turn.outputSchema ? { outputSchema: turn.outputSchema } : {}),
      },
      { signal: turn.signal }
    );
    markPhase('awaiting-output');
    const turnId = readStartedTurnId(turnResponse);
    if (!turnId) {
      throw new CodexAppServerError('Codex did not return a turn id.', 'protocol');
    }

    let rejectCallerCancellation: (error: unknown) => void = () => undefined;
    const callerCancellation = new Promise<never>((_resolve, reject) => {
      rejectCallerCancellation = reject;
    });
    let cancellationStarted = false;
    const meteredCompletion = (async () => {
      const outcome = await turnCompleted.then(
        result => ({ result }),
        error => ({ error })
      );
      const usage = usageByTurnId.get(turnId);
      if (usage) turn.onUsage?.(usage);
      if (capture) {
        capture.exchange.response ??= completedText || streamedText;
        capture.exchange.usage = usage;
        capture.finish(
          capture.exchange.status === 'running' ? 'error' : capture.exchange.status,
          'error' in outcome ? outcome.error : undefined
        );
      }
      if (usage || cancellationStarted) {
        await recordWorkflowAiUsage({ ...usage, model: turn.model, provider: 'codex' });
      }
      if ('error' in outcome) throw outcome.error;
      return outcome.result;
    })();
    const result = Promise.race([meteredCompletion, callerCancellation]);
    const settled = meteredCompletion.then(
      () => undefined,
      () => undefined
    );

    let protocolCloseTimeout: ReturnType<typeof setTimeout> | undefined;
    let turnTimeout: ReturnType<typeof setTimeout> | undefined;
    const interruptTurn = (callerError: unknown) => {
      if (cancellationStarted) return;
      cancellationStarted = true;
      rejectCallerCancellation(callerError);
      if (turnCompletedSettled) return;

      void client.request('turn/interrupt', { threadId, turnId }).catch(error => {
        console.warn('[Codex app-server] Turn interrupt failed.', { error, threadId, turnId });
      });
      protocolCloseTimeout = setTimeout(() => {
        console.warn('[Codex app-server] Turn did not reach a terminal state after interruption.', {
          threadId,
          turnId,
        });
        rejectTurnCompleted(
          new CodexAppServerError('Codex turn did not stop after interruption.', 'timeout')
        );
      }, CODEX_REQUEST_TIMEOUT_MS);
      protocolCloseTimeout.unref?.();
    };
    const onAbort = () =>
      interruptTurn(turn.signal?.reason ?? new DOMException('Codex turn aborted.', 'AbortError'));
    cleanupCancellation = () => {
      if (protocolCloseTimeout) clearTimeout(protocolCloseTimeout);
      if (turnTimeout) clearTimeout(turnTimeout);
      turn.signal?.removeEventListener('abort', onAbort);
    };
    if (!turnCompletedSettled) {
      turnTimeout = setTimeout(
        () => interruptTurn(new CodexAppServerError('Codex turn timed out.', 'timeout')),
        CODEX_TURN_TIMEOUT_MS
      );
      turnTimeout.unref?.();
      if (turn.signal?.aborted) {
        onAbort();
      } else {
        turn.signal?.addEventListener('abort', onAbort, { once: true });
      }
    }

    return { result, settled };
  } catch (error) {
    cleanupTurnListener();
    rejectTurnCompleted(error);
    await turnCompleted.catch(() => undefined);
    throw error;
  }
};

const trackCodexTurnUsage = async (execution: Promise<CodexTurnExecution>): Promise<string> => {
  const pending = pendingCodexUsage.getStore();
  if (pending) {
    const settled = execution.then(
      turnExecution => turnExecution.settled,
      () => undefined
    );
    pending.add(settled);
    void settled.then(() => pending.delete(settled));
  }
  return (await execution).result;
};

export const runCodexAppServerTurnWithClient = (
  turn: CodexTurnInput,
  client: CodexJsonRpcClient
): Promise<string> =>
  withModelCallDiagnostics(turn.signal, () =>
    trackCodexTurnUsage(startCodexAppServerTurnWithClient(turn, client))
  );

const startCodexAppServerTurn = async (turn: CodexTurnInput): Promise<CodexTurnExecution> => {
  let client: CodexJsonRpcClient;
  try {
    client = await startCodexAppServerClient(
      () =>
        spawnCodexAppServer({
          allowImageGeneration: turn.allowImageGeneration,
          allowWebSearch: turn.allowWebSearch,
          hasDynamicTools: Boolean(turn.tools?.length),
        }),
      turn.signal
    );
  } catch (error) {
    return failedCodexTurnStartup(turn, error);
  }
  if (turn.readOutputDrain) client.pauseOutputWhen(turn.readOutputDrain);
  const execution = await startCodexAppServerTurnWithClient(turn, client);
  void execution.settled.then(() => client.close());
  return execution;
};

export const runCodexAppServerTurn = (turn: CodexTurnInput): Promise<string> =>
  withModelCallDiagnostics(turn.signal, () => trackCodexTurnUsage(startCodexAppServerTurn(turn)));

export const CODEX_IMAGE_TURN_SETTINGS = { reasoningEffort: 'low', serviceTier: 'fast' } as const;

export const generateCodexAppServerImage = async ({
  model,
  prompt,
  signal,
}: {
  model: string;
  prompt: string;
  signal?: AbortSignal;
}): Promise<string> => {
  let imageResult = '';
  await runCodexAppServerTurn({
    slot: 'image',
    role: 'imageGeneration',
    allowImageGeneration: true,
    developerInstructions:
      'Generate the requested educational image with the built-in image generation capability. Do not use tools other than image generation and do not substitute SVG, HTML, Mermaid, or text art.',
    input: [{ type: 'text', text: prompt }],
    model,
    onImageGenerated: result => {
      imageResult = result;
    },
    ...CODEX_IMAGE_TURN_SETTINGS,
    signal,
  });
  if (!imageResult) {
    throw new CodexAppServerError('Codex did not return a generated image.', 'protocol');
  }
  return imageResult;
};
