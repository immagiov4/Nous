import { TRANSCRIBED_SOURCE_RULE } from '@shared/pdf/pdfTranscription';
import { generateText, jsonSchema, Output } from 'ai';
import {
  type AiProvider,
  type GlobalModelConfig,
  type ReasoningEffort,
  resolveAiProviderForSlot,
  resolveCodexServiceTierForSlot,
  resolveTextModelConfig,
  type TextModelSlot,
} from '../../config/modelConfig.js';
import {
  markModelCallPhase,
  withModelCallDiagnostics,
} from '../../workflows/diagnostics/modelCallDiagnostics.js';
import { createConfiguredTextModelFromResolution } from './aiSdkTextModel.js';
import { runCodexAppServerTurn } from './codexAppServer.js';
import { prepareStrictStructuredOutput } from './strictStructuredOutput.js';

/** JSON Schema of a structured model response, named for providers that require it. */
export interface StructuredOutputSchema {
  readonly name: string;
  readonly schema: Record<string, unknown>;
}

/** A provider and model fixed ahead of the call, for example in durable workflow state. */
export interface ResolvedStructuredModel {
  readonly model: string;
  readonly provider: AiProvider;
  readonly reasoningEffort: ReasoningEffort;
  readonly serviceTier?: 'fast';
}

/** Selects the model by slot from the current configuration, or uses a resolved one. */
export type StructuredModelTarget =
  | { readonly config: GlobalModelConfig; readonly slot: TextModelSlot }
  | { readonly model: ResolvedStructuredModel };

export type StructuredGenerationRequest = StructuredModelTarget & {
  /** Data URL of one image shown to the model before the prompt. */
  readonly image?: string;
  /** Ordered data URLs shown to the model before the prompt. */
  readonly images?: readonly string[];
  /** AI SDK transport retries; 0 by default because callers own correction retries. */
  readonly maxRetries?: number;
  /** Records the transport shape without retaining model content. */
  readonly onOutputPath?: (path: 'direct' | 'json-envelope') => void;
  readonly output: StructuredOutputSchema;
  readonly prompt: string;
  /** Overrides the slot's configured reasoning effort. */
  readonly reasoningEffort?: ReasoningEffort;
  readonly signal: AbortSignal;
  readonly system: string;
  /** Enables interpretation of source transcription errors; exact-copy tasks leave it disabled. */
  readonly sourceAware?: boolean;
  /** Lets the model search the web; local tools and files stay forbidden. */
  readonly webSearch?: boolean;
};

// The Codex app-server runs an agent with tools and a workspace; structured
// generation needs a single schema-bound answer, so the turn forbids local
// access and every tool except an explicitly requested web search.
const CODEX_TOOL_FREE_INSTRUCTION = 'Do not use tools or access local files.';
const CODEX_WEB_ONLY_INSTRUCTION = 'Do not access local files.';

const resolveTarget = (request: StructuredGenerationRequest): ResolvedStructuredModel => {
  if ('model' in request) return request.model;
  const { config, reasoningEffort, slot } = request;
  const provider = resolveAiProviderForSlot(config, slot);
  const resolved = resolveTextModelConfig(config, slot);
  const serviceTier =
    provider === 'codex' ? resolveCodexServiceTierForSlot(config, slot) : undefined;
  return {
    model: resolved.model,
    provider,
    reasoningEffort: reasoningEffort ?? resolved.reasoningEffort,
    ...(serviceTier ? { serviceTier } : {}),
  };
};

/**
 * Generates one schema-bound response with the configured or resolved provider.
 *
 * The result is not validated against the schema; callers validate it. Malformed
 * output surfaces as `SyntaxError` (Codex) or `NoObjectGeneratedError` (AI SDK),
 * both recognized by the lesson correction retry.
 */
export const generateStructuredOutput = async <T>(
  request: StructuredGenerationRequest
): Promise<T> =>
  withModelCallDiagnostics(request.signal, async () => {
    const { image, maxRetries = 0, output, prompt, signal, system, webSearch = false } = request;
    const images = image ? [image] : (request.images ?? []);
    const target = resolveTarget(request);
    const sourceAwareSystem =
      request.sourceAware && !system.includes(TRANSCRIBED_SOURCE_RULE)
        ? `${system}\n${TRANSCRIBED_SOURCE_RULE}`
        : system;
    request.onOutputPath?.('direct');
    const strictOutput = prepareStrictStructuredOutput(output.schema);
    if (target.provider === 'codex') {
      const response = await runCodexAppServerTurn({
        allowWebSearch: webSearch,
        developerInstructions: `${sourceAwareSystem} ${webSearch ? CODEX_WEB_ONLY_INSTRUCTION : CODEX_TOOL_FREE_INSTRUCTION}`,
        input: [
          ...images.map(url => ({ type: 'image' as const, url })),
          { text: prompt, type: 'text' },
        ],
        model: target.model,
        slot: 'slot' in request ? request.slot : undefined,
        role: output.name,
        outputSchemaName: output.name,
        outputSchema: strictOutput.schema,
        reasoningEffort: target.reasoningEffort,
        serviceTier: target.serviceTier,
        signal,
      });
      markModelCallPhase('post-processing');
      return strictOutput.normalize(JSON.parse(response)) as T;
    }

    const configured = createConfiguredTextModelFromResolution(
      {
        model: target.model,
        provider: target.provider,
        reasoningEffort: target.reasoningEffort,
        slot: 'slot' in request ? request.slot : undefined,
        role: output.name,
      },
      { webSearch }
    );
    const generate = async <Result>(schema: StructuredOutputSchema, generationPrompt: string) => {
      markModelCallPhase('awaiting-output');
      return generateText({
        abortSignal: signal,
        maxRetries,
        model: configured.model,
        output: Output.object({
          name: schema.name,
          schema: jsonSchema<Result>(schema.schema as Parameters<typeof jsonSchema>[0]),
        }),
        ...(images.length
          ? {
              messages: [
                {
                  content: [
                    ...images.map(image => ({ image: image, type: 'image' as const })),
                    { text: generationPrompt, type: 'text' as const },
                  ],
                  role: 'user' as const,
                },
              ],
            }
          : { prompt: generationPrompt }),
        providerOptions: configured.providerOptions,
        system: sourceAwareSystem,
        ...(configured.tools ? { tools: configured.tools } : {}),
      });
    };

    try {
      const response = await generate<unknown>({ ...output, schema: strictOutput.schema }, prompt);
      markModelCallPhase('completed');
      markModelCallPhase('post-processing');
      return strictOutput.normalize(response.output) as T;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        !/schema is too complex|schemas contains too many (?:optional parameters|parameters with union types)|invalid schema for response_format|additionalProperties.*required/iu.test(
          message
        )
      ) {
        throw error;
      }
      const envelope = {
        name: `${output.name}_json_envelope`,
        schema: {
          additionalProperties: false,
          properties: { payload: { type: 'string' } },
          required: ['payload'],
          type: 'object',
        },
      } as const;
      const fallbackPrompt = `${prompt}\n\nThe provider cannot compile the requested schema. Return the complete requested JSON object as a JSON-encoded string in payload. Do not omit, summarize, or alter fields. The JSON object inside payload must conform to the original requested output schema below:\n\n${JSON.stringify(output.schema)}`;
      request.onOutputPath?.('json-envelope');
      return withModelCallDiagnostics(
        signal,
        async () => {
          const fallback = await generate<{ payload: string }>(envelope, fallbackPrompt);
          markModelCallPhase('completed');
          markModelCallPhase('post-processing');
          return strictOutput.normalizePayload(JSON.parse(fallback.output.payload)) as T;
        },
        { newCall: true }
      );
    }
  });
