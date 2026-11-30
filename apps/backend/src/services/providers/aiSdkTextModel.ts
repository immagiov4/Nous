import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import type { JSONValue, LanguageModel, ToolSet } from 'ai';

import { requireOpenRouterApiKey } from '../../config/chatConfig.js';
import {
  type AiProvider,
  type GlobalModelConfig,
  type ReasoningEffort,
  resolveAiProviderForSlot,
  resolveTextModelConfig,
  type TextModelSlot,
} from '../../config/modelConfig.js';
import {
  isWorkflowAiMeteringActive,
  meterWorkflowLanguageModel,
} from '../../workflows/diagnostics/workflowAiMetering.js';

interface ConfiguredTextModel {
  model: LanguageModel;
  modelName: string;
  providerOptions: Record<string, Record<string, JSONValue>>;
  tools?: ToolSet;
}

export interface ResolvedTextModelRequest {
  readonly slot?: TextModelSlot;
  readonly role?: string;
  readonly model: string;
  readonly provider: Exclude<AiProvider, 'codex'>;
  readonly reasoningEffort: ReasoningEffort | 'xhigh';
}

export const resolveOpenRouterProviderOptions = (
  reasoningEffort: ResolvedTextModelRequest['reasoningEffort']
): Record<string, Record<string, JSONValue>> =>
  reasoningEffort === 'none'
    ? {}
    : {
        openrouter: { reasoning: { enabled: true, effort: reasoningEffort } },
      };

export const createConfiguredTextModelFromResolution = (
  resolved: ResolvedTextModelRequest,
  { webSearch = false }: { webSearch?: boolean } = {}
): ConfiguredTextModel => {
  const openRouter = createOpenRouter({ apiKey: requireOpenRouterApiKey() });
  const meterUsage = isWorkflowAiMeteringActive();
  const model =
    webSearch || meterUsage
      ? openRouter.chat(resolved.model, {
          ...(webSearch ? { web_search_options: {} } : {}),
          ...(meterUsage ? { usage: { include: true } } : {}),
        })
      : openRouter.chat(resolved.model);
  return {
    model: meterWorkflowLanguageModel(model, resolved),
    modelName: resolved.model,
    providerOptions: resolveOpenRouterProviderOptions(resolved.reasoningEffort),
  };
};

export const createConfiguredTextModel = (
  config: GlobalModelConfig,
  slot: TextModelSlot,
  {
    model: modelOverride,
    role,
    reasoningEffort: reasoningEffortOverride,
    webSearch = false,
  }: {
    model?: string;
    role?: string;
    reasoningEffort?: ResolvedTextModelRequest['reasoningEffort'];
    webSearch?: boolean;
  } = {}
): ConfiguredTextModel => {
  const provider = resolveAiProviderForSlot(config, slot);
  const resolved = resolveTextModelConfig(config, slot);
  if (provider === 'codex') {
    throw new Error('Codex app-server requires its dedicated streaming adapter.');
  }
  return createConfiguredTextModelFromResolution(
    {
      slot,
      role,
      model: modelOverride || resolved.model,
      provider,
      reasoningEffort: reasoningEffortOverride ?? resolved.reasoningEffort,
    },
    { webSearch }
  );
};
