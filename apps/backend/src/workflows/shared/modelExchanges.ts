import { AsyncLocalStorage } from 'node:async_hooks';

export const WORKFLOW_AI_CALL_ATTRIBUTION_ROLES = [
  'catalog-fallback',
  'catalog-repair',
  'studio-repair',
  'studio-selection',
] as const;

export interface WorkflowAiCallAttribution {
  readonly decisionId: string;
  readonly role: (typeof WORKFLOW_AI_CALL_ATTRIBUTION_ROLES)[number];
}

const callAttribution = new AsyncLocalStorage<WorkflowAiCallAttribution>();

/** Shares a decision across provider diagnostics and metering within one call. */
export const runWithWorkflowAiCallAttribution = <Result>(
  { decisionId, role }: WorkflowAiCallAttribution,
  operation: () => Result
): Result => callAttribution.run(Object.freeze({ decisionId, role }), operation);

export const currentWorkflowAiCallAttribution = (): WorkflowAiCallAttribution | undefined =>
  callAttribution.getStore();

export const MODEL_EXCHANGE_PROVIDERS = ['codex', 'openai', 'openrouter'] as const;

export interface ModelExchange {
  provider: (typeof MODEL_EXCHANGE_PROVIDERS)[number];
  model: string;
  slot?: string;
  role?: string;
  reasoningEffort?: string;
  serviceTier: string;
  workflow?: { runId: string; nodeInstanceId: string; attemptNumber: number };
  attribution?: WorkflowAiCallAttribution;
  request: unknown;
  response?: string;
  responseContent?: unknown[];
  reasoningText?: string;
  reasoningSummary?: string;
  toolCalls: unknown[];
  usage?: unknown;
  status: string;
  error?: string;
  startedAt: string;
  endedAt?: string;
  latencyMs?: number;
}

const exchanges = new AsyncLocalStorage<{
  records: ModelExchange[];
  pending: Set<Promise<void>>;
}>();

/** Only synthetic real-provider harnesses enable capture; there is no environment switch. */
export const withModelExchanges = async <Result>(
  records: ModelExchange[],
  operation: () => Promise<Result>
): Promise<Result> => {
  const context = { records, pending: new Set<Promise<void>>() };
  return exchanges.run(context, async () => {
    try {
      return await operation();
    } finally {
      await Promise.all(context.pending);
    }
  });
};

export const isModelExchangeCaptureActive = (): boolean => exchanges.getStore() !== undefined;

/** SQL notifications can originate outside the harness's async descendants. */
export const bindModelExchangeCapture = <Argument>(
  callback: (argument: Argument) => void
): ((argument: Argument) => void) => {
  const context = exchanges.getStore();
  return context ? argument => exchanges.run(context, () => callback(argument)) : callback;
};

/** Lazily select model content, never transport objects, credentials or raw errors. */
export const startModelExchange = (
  describe: () => Omit<ModelExchange, 'attribution' | 'startedAt' | 'status' | 'toolCalls'>
): { exchange: ModelExchange; finish: (status: string, error?: unknown) => void } | undefined => {
  const context = exchanges.getStore();
  if (!context) return undefined;
  const started = performance.now();
  const attribution = currentWorkflowAiCallAttribution();
  const exchange: ModelExchange = {
    ...describe(),
    ...(attribution ? { attribution } : {}),
    startedAt: new Date().toISOString(),
    status: 'running',
    toolCalls: [],
  };
  context.records.push(exchange);
  let complete!: () => void;
  const pending = new Promise<void>(resolve => {
    complete = resolve;
  });
  context.pending.add(pending);
  return {
    exchange,
    finish: (status, error) => {
      exchange.status = status;
      exchange.endedAt = new Date().toISOString();
      exchange.latencyMs = performance.now() - started;
      if (error !== undefined)
        exchange.error = error instanceof Error ? error.constructor.name : 'UnknownError';
      context.pending.delete(pending);
      complete();
    },
  };
};
