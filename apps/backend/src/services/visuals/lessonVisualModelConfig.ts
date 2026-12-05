import { ImageProviderSchema, MAX_ARTIFACT_REVIEW_ROUNDS } from '@shared/account/modelProfiles';
import * as z from 'zod';

import {
  type GlobalModelConfig,
  resolveAiProviderForSlot,
  resolveCodexServiceTierForSlot,
  resolveImageModelConfig,
  resolveTextModelConfig,
} from '../../config/modelConfig.js';

export const MAX_LESSON_VISUAL_REVIEW_ROUNDS = MAX_ARTIFACT_REVIEW_ROUNDS;

const ResolvedTextModelConfigSchema = z.object({
  model: z.string().min(1),
  provider: z.enum(['codex', 'openrouter']),
  reasoningEffort: z.enum(['none', 'minimal', 'low', 'medium', 'high']),
  serviceTier: z.literal('fast').optional(),
});

// Older workflow definitions retain this exact schema in their fingerprints.
export const LessonVisualModelConfigSchema = z.object({
  artifact: ResolvedTextModelConfigSchema,
  artifactInteractive: ResolvedTextModelConfigSchema,
  image: z.object({
    model: z.string().min(1),
    provider: z.enum(['codex', 'openrouter']),
  }),
  review: z.object({
    enabled: z.boolean(),
    maxRounds: z.number().int().min(1).max(MAX_LESSON_VISUAL_REVIEW_ROUNDS),
  }),
});

export const DirectImageLessonVisualModelConfigSchema = LessonVisualModelConfigSchema.extend({
  image: LessonVisualModelConfigSchema.shape.image.extend({ provider: ImageProviderSchema }),
});

export type LessonVisualModelConfig = z.infer<typeof DirectImageLessonVisualModelConfigSchema>;

const resolveTextSlot = (
  config: GlobalModelConfig,
  slot: 'artifact' | 'artifactInteractive'
): LessonVisualModelConfig['artifact'] => {
  const provider = resolveAiProviderForSlot(config, slot);
  const resolved = resolveTextModelConfig(config, slot);
  const serviceTier =
    provider === 'codex' ? resolveCodexServiceTierForSlot(config, slot) : undefined;
  return Object.freeze({
    model: resolved.model,
    provider,
    reasoningEffort: resolved.reasoningEffort,
    ...(serviceTier ? { serviceTier } : {}),
  });
};

export const resolveLessonVisualModelConfig = (
  config: GlobalModelConfig
): LessonVisualModelConfig => {
  return Object.freeze({
    artifact: resolveTextSlot(config, 'artifact'),
    artifactInteractive: resolveTextSlot(config, 'artifactInteractive'),
    image: Object.freeze(resolveImageModelConfig(config)),
    review: Object.freeze({
      enabled: config.artifactVisualReviewEnabled,
      maxRounds: config.artifactVisualReviewMaxRounds,
    }),
  });
};
