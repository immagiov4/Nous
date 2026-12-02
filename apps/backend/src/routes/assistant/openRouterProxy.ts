// Streams provider responses through the backend-owned AI proxy.
import { once } from 'node:events';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

import { type Request, type Response, Router } from 'express';

import { getCurrentUser } from '../../auth/currentUser.js';
import { requireOpenRouterApiKey } from '../../config/chatConfig.js';
import {
  type AiProvider,
  getResolvedModelConfigForUser,
  resolveAiProviderForSlot,
  resolveCodexServiceTierForSlot,
  resolveTextModelConfig,
} from '../../config/modelConfig.js';
import {
  assertUserCodexRequestAccess,
  CODEX_ACCESS_DENIED_MESSAGE,
  CodexAccessError,
} from '../../services/providers/codexAccess.js';
import {
  CodexAppServerError,
  type CodexTurnTool,
  runCodexAppServerTurn,
} from '../../services/providers/codexAppServer.js';
import { openRouterModelSupportsImages } from '../../services/providers/openRouterModelCapabilities.js';
import { getCorrelationId } from '../../utils/requestObservability.js';
import { readDiagnosticResponseText } from '../../utils/sanitizeDiagnosticText.js';
import { isRecord } from '../../utils/validation.js';
import {
  toWorkflowErrorDiagnostic,
  type WorkflowErrorDiagnostic,
} from '../../workflows/diagnostics/workflowErrorDiagnostics.js';
import {
  consoleWorkflowLogger,
  emitWorkflowLog,
} from '../../workflows/diagnostics/workflowObservability.js';

const OPENROUTER_CHAT_COMPLETIONS_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_ECONOMY_SERVICE_TIER = 'flex';
const AI_RESPONSE_HEADERS = ['content-type', 'cache-control'] as const;
const RESOLVED_AI_ROUTE_HEADERS = {
  model: 'X-Nous-Resolved-AI-Model',
  provider: 'X-Nous-Resolved-AI-Provider',
  reasoningEffort: 'X-Nous-Resolved-AI-Reasoning-Effort',
  serviceTier: 'X-Nous-Resolved-AI-Service-Tier',
} as const;
const CODEX_PRODUCT_INSTRUCTIONS =
  'Act only as the Nous Reader teaching engine. Do not inspect local files, run commands, or modify the computer. Follow the instructions and respect the data supplied in the request.';

const getRequestOrigin = (req: Request): string => {
  const origin = req.get('origin')?.trim();
  if (origin) {
    return origin;
  }

  return `${req.protocol}://${req.get('host') || 'localhost'}`;
};

const forwardOpenRouterHeaders = (req: Request): HeadersInit => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${requireOpenRouterApiKey()}`,
  'HTTP-Referer': getRequestOrigin(req),
  'X-Title': 'Nous Reader',
});

type ModelSlot =
  | 'artifact'
  | 'artifactInteractive'
  | 'assessment'
  | 'context'
  | 'course'
  | 'lesson'
  | 'progress'
  | 'research';

class InvalidModelSlotError extends Error {}

const readTrustedProxyErrorMessage = (error: unknown): string | undefined =>
  error instanceof CodexAppServerError ||
  error instanceof CodexAccessError ||
  error instanceof InvalidModelSlotError
    ? error.message
    : undefined;

const readModelSlot = (req: Request): ModelSlot => {
  const slot = req.get('x-nous-model-slot')?.trim();
  if (
    slot === 'artifact' ||
    slot === 'artifactInteractive' ||
    slot === 'assessment' ||
    slot === 'context' ||
    slot === 'course' ||
    slot === 'lesson' ||
    slot === 'progress' ||
    slot === 'research'
  ) {
    return slot;
  }
  throw new InvalidModelSlotError('Missing or unknown X-Nous-Model-Slot header.');
};

const resolveProxyConfig = async (req: Request) => {
  const modelSlot = readModelSlot(req);
  const currentUser = getCurrentUser(req);
  const modelConfig = await getResolvedModelConfigForUser(currentUser);
  const provider = resolveAiProviderForSlot(modelConfig, modelSlot);
  return {
    codexServiceTier: resolveCodexServiceTierForSlot(modelConfig, modelSlot),
    modelSlot,
    provider,
    ...resolveTextModelConfig(modelConfig, modelSlot),
  };
};

const removeImageInput = (requestBody: Record<string, unknown>): Record<string, unknown> => ({
  ...requestBody,
  messages: Array.isArray(requestBody.messages)
    ? requestBody.messages.map(message => {
        if (!isRecord(message) || !Array.isArray(message.content)) {
          return message;
        }

        return {
          ...message,
          content: message.content.filter(part => !isRecord(part) || part.type !== 'image_url'),
        };
      })
    : requestBody.messages,
});

const hasImageInput = (requestBody: Record<string, unknown>): boolean =>
  Array.isArray(requestBody.messages) &&
  requestBody.messages.some(
    message =>
      isRecord(message) &&
      Array.isArray(message.content) &&
      message.content.some(part => isRecord(part) && part.type === 'image_url')
  );

const buildProxyRequest = async (
  req: Request
): Promise<{ body: Record<string, unknown>; provider: AiProvider }> => {
  const requestBody = isRecord(req.body) ? req.body : {};
  const { codexServiceTier, model, modelSlot, provider, reasoningEffort } =
    await resolveProxyConfig(req);

  if (provider === 'codex') {
    const { reasoning: _ignoredReasoning, ...portableBody } = requestBody;
    return {
      provider,
      body: {
        ...portableBody,
        nous_model_slot: modelSlot,
        nous_service_tier: codexServiceTier,
        model,
        reasoning_effort: reasoningEffort,
      },
    };
  }

  const openRouterRequestBody =
    req.get('x-nous-allow-text-only-image-fallback') === 'true' &&
    hasImageInput(requestBody) &&
    !(await openRouterModelSupportsImages(model))
      ? removeImageInput(requestBody)
      : requestBody;

  if (modelSlot === 'research') {
    const { reasoning: _ignoredReasoning, ...bodyWithoutReasoning } = openRouterRequestBody;
    return {
      provider,
      body: {
        ...bodyWithoutReasoning,
        model,
        ...(model.startsWith('openai/') ? { service_tier: OPENROUTER_ECONOMY_SERVICE_TIER } : {}),
      },
    };
  }

  const reasoning = isRecord(openRouterRequestBody.reasoning)
    ? openRouterRequestBody.reasoning
    : {};
  return {
    provider,
    body: {
      ...openRouterRequestBody,
      model,
      ...(model.startsWith('openai/') ? { service_tier: OPENROUTER_ECONOMY_SERVICE_TIER } : {}),
      reasoning: {
        ...reasoning,
        enabled: true,
        effort: reasoningEffort,
      },
    },
  };
};

const exposeResolvedAiRoute = (
  resolvedRequest: Awaited<ReturnType<typeof buildProxyRequest>>,
  res: Response
): void => {
  const reasoning = isRecord(resolvedRequest.body.reasoning)
    ? resolvedRequest.body.reasoning.effort
    : resolvedRequest.body.reasoning_effort;
  const serviceTier = resolvedRequest.body.nous_service_tier || resolvedRequest.body.service_tier;

  res.setHeader(RESOLVED_AI_ROUTE_HEADERS.provider, resolvedRequest.provider);
  res.setHeader(RESOLVED_AI_ROUTE_HEADERS.model, String(resolvedRequest.body.model || ''));
  if (typeof reasoning === 'string') {
    res.setHeader(RESOLVED_AI_ROUTE_HEADERS.reasoningEffort, reasoning);
  }
  if (typeof serviceTier === 'string') {
    res.setHeader(RESOLVED_AI_ROUTE_HEADERS.serviceTier, serviceTier);
  }
  res.setHeader(
    'Access-Control-Expose-Headers',
    Object.values(RESOLVED_AI_ROUTE_HEADERS).join(', ')
  );
};

const readChatContent = (content: unknown): { images: string[]; text: string } => {
  if (typeof content === 'string') {
    return { images: [], text: content };
  }
  if (!Array.isArray(content)) {
    return { images: [], text: '' };
  }

  const images: string[] = [];
  const text = content
    .flatMap(part => {
      if (!isRecord(part)) {
        return [];
      }
      if (part.type === 'text' && typeof part.text === 'string') {
        return [part.text];
      }
      if (part.type === 'image_url' && isRecord(part.image_url)) {
        const url = typeof part.image_url.url === 'string' ? part.image_url.url : '';
        if (url) {
          images.push(url);
        }
      }
      return [];
    })
    .join('\n');
  return { images, text };
};

const buildCodexTurnInput = (body: Record<string, unknown>) => {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const developerInstructions: string[] = [CODEX_PRODUCT_INSTRUCTIONS];
  const conversation: string[] = [];
  const images: string[] = [];

  for (const message of messages) {
    if (!isRecord(message)) {
      continue;
    }
    const role = typeof message.role === 'string' ? message.role : 'user';
    const content = readChatContent(message.content);
    images.push(...content.images);
    if (role === 'system' || role === 'developer') {
      if (content.text) {
        developerInstructions.push(content.text);
      }
    } else if (content.text) {
      conversation.push(`${role.toUpperCase()}:\n${content.text}`);
    }
  }

  const responseFormat = isRecord(body.response_format) ? body.response_format : null;
  const schemaFormat =
    responseFormat && isRecord(responseFormat.json_schema) ? responseFormat.json_schema : undefined;
  const jsonSchema = schemaFormat?.schema;
  const outputSchemaName = typeof schemaFormat?.name === 'string' ? schemaFormat.name : undefined;
  return {
    slot: typeof body.nous_model_slot === 'string' ? body.nous_model_slot : undefined,
    role: outputSchemaName ?? 'chatCompletion',
    outputSchemaName,
    developerInstructions: developerInstructions.join('\n\n'),
    input: [
      { type: 'text' as const, text: conversation.join('\n\n') },
      ...images.map(url => ({ type: 'image' as const, url })),
    ],
    outputSchema: isRecord(jsonSchema) ? jsonSchema : undefined,
  };
};

interface CodexChatToolCall {
  function: { arguments: string; name: string };
  id: string;
  type: 'function';
}

const readCodexChatTools = (value: unknown): CodexTurnTool[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap(toolValue => {
    if (!isRecord(toolValue) || toolValue.type !== 'function' || !isRecord(toolValue.function)) {
      return [];
    }
    const name = typeof toolValue.function.name === 'string' ? toolValue.function.name.trim() : '';
    if (!name || !isRecord(toolValue.function.parameters)) {
      return [];
    }
    const description =
      typeof toolValue.function.description === 'string' && toolValue.function.description.trim()
        ? toolValue.function.description
        : name;
    return [
      {
        description,
        inputSchema: toolValue.function.parameters,
        name,
      },
    ];
  });
};

const formatCodexSseChunk = (delta: Record<string, unknown>, finishReason: string | null): string =>
  `data: ${JSON.stringify({
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;

const writeProxyChunk = (
  res: Response,
  chunk: string | Uint8Array,
  signal: AbortSignal
): Promise<void> | undefined => {
  signal.throwIfAborted();
  if (!res.write(chunk)) return once(res, 'drain', { signal }).then(() => undefined);
};

const sendCodexCompletion = async (
  body: Record<string, unknown>,
  res: Response,
  signal: AbortSignal
): Promise<void> => {
  const turnInput = buildCodexTurnInput(body);
  const tools = readCodexChatTools(body.tools);
  const toolCalls: CodexChatToolCall[] = [];
  const model = typeof body.model === 'string' ? body.model : '';
  const allowWebSearch = body.nous_model_slot === 'research';
  const serviceTier = body.nous_service_tier === 'fast' ? 'fast' : undefined;
  const reasoningEffort =
    body.reasoning_effort === 'none' ||
    body.reasoning_effort === 'minimal' ||
    body.reasoning_effort === 'low' ||
    body.reasoning_effort === 'medium' ||
    body.reasoning_effort === 'high'
      ? body.reasoning_effort
      : 'medium';

  if (body.stream === true) {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    const bufferStructuredOutput = turnInput.outputSchema !== undefined;
    let streamed = false;
    let pendingWrite: Promise<void> | undefined;
    const enqueue = (frame: string): void => {
      if (signal.aborted || res.writableEnded) return;
      const nextWrite = pendingWrite
        ? pendingWrite.then(() => writeProxyChunk(res, frame, signal))
        : writeProxyChunk(res, frame, signal);
      if (!nextWrite) return;
      pendingWrite = nextWrite;
      void nextWrite.then(
        () => {
          if (pendingWrite === nextWrite) pendingWrite = undefined;
        },
        () => undefined // The route awaits the final write and handles the failure.
      );
    };
    const result = await runCodexAppServerTurn({
      ...turnInput,
      allowWebSearch,
      model,
      readOutputDrain: () => pendingWrite,
      reasoningEffort,
      serviceTier,
      signal,
      tools,
      onReasoningDelta: delta => {
        enqueue(formatCodexSseChunk({ reasoning: delta }, null));
      },
      onTextDelta: delta => {
        if (bufferStructuredOutput) {
          return;
        }
        streamed = true;
        enqueue(formatCodexSseChunk({ content: delta }, null));
      },
      onToolStart: (callId, name, input, execution) => {
        if (execution !== 'client') {
          return;
        }
        const toolCall: CodexChatToolCall = {
          id: callId,
          type: 'function',
          function: { name, arguments: JSON.stringify(input ?? {}) },
        };
        toolCalls.push(toolCall);
        enqueue(
          formatCodexSseChunk(
            {
              tool_calls: [{ index: toolCalls.length - 1, ...toolCall }],
            },
            null
          )
        );
      },
    });
    await pendingWrite;
    signal.throwIfAborted();
    if ((bufferStructuredOutput || !streamed) && result) {
      await writeProxyChunk(res, formatCodexSseChunk({ content: result }, null), signal);
    }
    await writeProxyChunk(
      res,
      formatCodexSseChunk({}, toolCalls.length > 0 ? 'tool_calls' : 'stop'),
      signal
    );
    res.end('data: [DONE]\n\n');
    return;
  }

  const result = await runCodexAppServerTurn({
    ...turnInput,
    allowWebSearch,
    model,
    reasoningEffort,
    serviceTier,
    signal,
    tools,
    onToolStart: (callId, name, input, execution) => {
      if (execution === 'client') {
        toolCalls.push({
          id: callId,
          type: 'function',
          function: { name, arguments: JSON.stringify(input ?? {}) },
        });
      }
    },
  });
  signal.throwIfAborted();
  res.status(200).json({
    id: 'codex-app-server',
    object: 'chat.completion',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: result || null,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      },
    ],
  });
};

const pipeAiResponse = async (
  upstreamResponse: globalThis.Response,
  res: Response,
  signal: AbortSignal
): Promise<void> => {
  signal.throwIfAborted();
  res.status(upstreamResponse.status);

  for (const headerName of AI_RESPONSE_HEADERS) {
    const headerValue = upstreamResponse.headers.get(headerName);
    if (headerValue) {
      res.setHeader(headerName, headerValue);
    }
  }

  if (upstreamResponse.body) {
    const upstream = Readable.fromWeb(
      upstreamResponse.body as unknown as NodeReadableStream<Uint8Array>,
      { signal }
    );
    for await (const chunk of upstream) {
      await writeProxyChunk(res, chunk, signal);
    }
  }
  res.end();
};

const emitAiGenerationFailure = (input: {
  code: string;
  diagnostic?: WorkflowErrorDiagnostic;
  message: string;
  provider?: AiProvider;
  statusCode?: number;
}): void => {
  emitWorkflowLog(consoleWorkflowLogger, {
    action: 'failed',
    entity: 'lifecycle',
    failure: {
      code: input.code,
      ...(input.diagnostic ? { details: { diagnostic: input.diagnostic } } : {}),
      kind: 'operational',
      message: input.message,
    },
    operation: 'ai_generation',
    provider: input.provider,
    statusCode: input.statusCode,
  });
};

const router = Router();

router.post('/chat/completions', async (req: Request, res: Response) => {
  let resolvedRequest: Awaited<ReturnType<typeof buildProxyRequest>> | null = null;
  const correlationId = getCorrelationId();
  const controller = new AbortController();
  const { signal } = controller;
  const onClose = () => {
    if (res.writableFinished || signal.aborted) return;
    controller.abort();
    emitWorkflowLog(consoleWorkflowLogger, {
      action: 'cancelled',
      correlationId,
      entity: 'lifecycle',
      operation: 'ai_generation',
      provider: resolvedRequest?.provider,
    });
  };
  res.once('close', onClose);
  try {
    if (res.destroyed) onClose();
    signal.throwIfAborted();
    resolvedRequest = await buildProxyRequest(req);
    signal.throwIfAborted();
    exposeResolvedAiRoute(resolvedRequest, res);
    if (resolvedRequest.provider === 'codex') {
      await assertUserCodexRequestAccess(req);
      signal.throwIfAborted();
      await sendCodexCompletion(resolvedRequest.body, res, signal);
      return;
    }
    const upstreamResponse = await fetch(OPENROUTER_CHAT_COMPLETIONS_URL, {
      method: 'POST',
      headers: forwardOpenRouterHeaders(req),
      body: JSON.stringify(resolvedRequest.body),
      signal,
    });

    if (!upstreamResponse.ok) {
      const detail = await readDiagnosticResponseText(upstreamResponse);
      signal.throwIfAborted();
      emitAiGenerationFailure({
        code: `ai_provider_http_${upstreamResponse.status}`,
        ...(detail ? { diagnostic: toWorkflowErrorDiagnostic(new Error(detail)) } : {}),
        message: 'The AI provider returned a non-success status.',
        provider: resolvedRequest.provider,
        statusCode: upstreamResponse.status,
      });
      res.status(upstreamResponse.status).json({
        error: 'Il servizio AI non ha completato la richiesta. Riprova tra poco.',
        success: false,
      });
      return;
    }
    await pipeAiResponse(upstreamResponse, res, signal);
  } catch (error) {
    if (signal.aborted) return;
    controller.abort();
    const diagnostic = toWorkflowErrorDiagnostic(error, {
      trustedMessage: readTrustedProxyErrorMessage(error),
    });
    if (!(error instanceof CodexAccessError || error instanceof InvalidModelSlotError)) {
      emitAiGenerationFailure({
        code: error instanceof CodexAppServerError ? error.code : 'ai_proxy_request_failed',
        diagnostic,
        message: error instanceof Error ? error.message : 'AI proxy request failed.',
        provider: resolvedRequest?.provider,
      });
    }
    console.error('[AI Proxy] Request failed.', {
      diagnostic,
      headersSent: res.headersSent,
      model: resolvedRequest?.body.model,
      modelSlot: resolvedRequest?.body.nous_model_slot,
      serviceTier: resolvedRequest?.body.nous_service_tier,
      stream: resolvedRequest?.body.stream === true,
    });
    if (error instanceof CodexAccessError && !res.headersSent) {
      res.status(403).json({ success: false, error: CODEX_ACCESS_DENIED_MESSAGE });
      return;
    }
    if (error instanceof InvalidModelSlotError && !res.headersSent) {
      res
        .status(400)
        .json({ success: false, error: 'La tipologia di modello richiesta non è valida.' });
      return;
    }
    if (res.headersSent) {
      if (resolvedRequest?.provider === 'openrouter' || res.writableNeedDrain) {
        res.destroy();
        return;
      }
      res.end(
        `data: ${JSON.stringify({ error: { message: 'Il servizio AI non ha completato la richiesta.' } })}\n\ndata: [DONE]\n\n`
      );
      return;
    }
    res.status(502).json({
      success: false,
      error: 'Il servizio AI non ha completato la richiesta. Riprova tra poco.',
    });
  } finally {
    res.off('close', onClose);
  }
});

export default router;
