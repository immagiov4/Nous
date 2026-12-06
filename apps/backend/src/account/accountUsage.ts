import type { AccountUsageSummary } from '@shared/account/accountUsage.js';
import * as z from 'zod';

export interface AccountUsageGroup {
  provider: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reportedCostUsd: number | null;
  totalReportedCostUsd?: number | null;
  estimatedCostUsd?: number | null;
  totalEstimatedCostUsd?: number | null;
  calls: number;
}

const PriceSchema = z
  .string()
  .refine(value => value.trim() !== '' && Number.isFinite(Number(value)) && Number(value) >= 0)
  .transform(Number);
const TokenRatesSchema = z.object({
  prompt: PriceSchema,
  completion: PriceSchema,
  input_cache_read: PriceSchema.optional(),
  input_cache_write: PriceSchema.optional(),
});
const ModelPriceSchema = z.object({
  id: z.string(),
  architecture: z.object({ output_modalities: z.array(z.string()) }),
  pricing: TokenRatesSchema.extend({
    overrides: z
      .array(
        TokenRatesSchema.partial().extend({ min_prompt_tokens: z.number().nonnegative() }).strict()
      )
      .optional(),
  }),
});
export type ModelPrice = z.infer<typeof ModelPriceSchema>;

/** Prices are read for the current estimate, never used to reconstruct a historical invoice. */
export const loadCurrentModelPrices = async (signal?: AbortSignal): Promise<ModelPrice[]> => {
  const response = await fetch('https://openrouter.ai/api/v1/models', { signal });
  if (!response.ok) throw new Error('Model pricing unavailable.');
  const body = z.object({ data: z.array(z.unknown()) }).parse(await response.json());
  return body.data.flatMap(value => {
    const parsed = ModelPriceSchema.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
};

export const estimateRecordedTokenCost = (
  group: AccountUsageGroup,
  model: ModelPrice | undefined
): number | null => {
  if (
    !model ||
    group.provider !== 'openrouter' ||
    model.architecture.output_modalities.length !== 1 ||
    model.architecture.output_modalities[0] !== 'text' ||
    group.inputTokens === null ||
    group.outputTokens === null
  )
    return null;
  // OpenRouter applies matching entries in order, with a strict token threshold.
  const rates = { ...model.pricing };
  for (const override of model.pricing.overrides ?? []) {
    if (group.inputTokens > override.min_prompt_tokens) Object.assign(rates, override);
  }
  // A missing cache counter is unknown, not evidence of zero discounted/premium tokens.
  if (
    (rates.input_cache_read !== undefined && group.cacheReadTokens === null) ||
    (rates.input_cache_write !== undefined && group.cacheWriteTokens === null)
  )
    return null;
  const cacheRead = group.cacheReadTokens ?? 0;
  const cacheWrite = group.cacheWriteTokens ?? 0;
  if (
    (cacheRead > 0 && rates.input_cache_read === undefined) ||
    (cacheWrite > 0 && rates.input_cache_write === undefined) ||
    cacheRead + cacheWrite > group.inputTokens
  )
    return null;
  return (
    group.calls *
    ((group.inputTokens - cacheRead - cacheWrite) * rates.prompt +
      cacheRead * (rates.input_cache_read ?? 0) +
      cacheWrite * (rates.input_cache_write ?? 0) +
      group.outputTokens * rates.completion)
  );
};

export const hasCostEstimateCandidates = (groups: readonly AccountUsageGroup[]): boolean =>
  groups.some(
    group =>
      group.provider === 'openrouter' &&
      group.reportedCostUsd === null &&
      group.estimatedCostUsd == null &&
      group.inputTokens !== null &&
      group.outputTokens !== null
  );

export const summarizeAccountUsage = (
  groups: readonly AccountUsageGroup[],
  prices: readonly ModelPrice[],
  ratesCheckedAt: string | null
): AccountUsageSummary => {
  const modelPrices = new Map(prices.map(model => [model.id, model]));
  const result: AccountUsageSummary = {
    recordedCalls: 0,
    tokens: null,
    missingTokenCalls: 0,
    reportedCostUsd: null,
    estimatedCostUsd: null,
    missingCostCalls: 0,
    hasCostEstimateCandidates: hasCostEstimateCandidates(groups),
    ratesCheckedAt,
  };
  let currentEstimateUsd: number | null = null;
  for (const group of groups) {
    result.recordedCalls += group.calls;
    if (group.inputTokens !== null || group.outputTokens !== null) {
      result.tokens =
        (result.tokens ?? 0) + ((group.inputTokens ?? 0) + (group.outputTokens ?? 0)) * group.calls;
    }
    if (group.inputTokens === null || group.outputTokens === null)
      result.missingTokenCalls += group.calls;
    if (group.reportedCostUsd !== null) {
      result.reportedCostUsd = (result.reportedCostUsd ?? 0) + group.reportedCostUsd;
    } else if (group.estimatedCostUsd != null) {
      result.estimatedCostUsd = (result.estimatedCostUsd ?? 0) + group.estimatedCostUsd;
    } else {
      const estimated = estimateRecordedTokenCost(group, modelPrices.get(group.model));
      if (estimated === null) result.missingCostCalls += group.calls;
      else currentEstimateUsd = (currentEstimateUsd ?? 0) + estimated;
    }
  }
  result.reportedCostUsd = groups[0]?.totalReportedCostUsd ?? result.reportedCostUsd;
  result.estimatedCostUsd = groups[0]?.totalEstimatedCostUsd ?? result.estimatedCostUsd;
  if (currentEstimateUsd !== null)
    result.estimatedCostUsd = (result.estimatedCostUsd ?? 0) + currentEstimateUsd;
  return result;
};
