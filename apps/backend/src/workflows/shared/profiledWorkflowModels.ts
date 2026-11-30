import type { TextModelTarget } from '@shared/account/modelProfiles';
import * as z from 'zod';
import { type GlobalModelConfig, getResolvedGlobalModelConfig } from '../../config/modelConfig.js';

// The admin boundary validates provider capabilities. This stable subset is stored with each run.
export const DurableProfileTextTargetSchema = z.union([
  z.object({
    model: z.string(),
    provider: z.literal('openrouter'),
    reasoningEffort: z.enum(['none', 'minimal', 'low', 'medium', 'high']),
  }),
  z.object({
    model: z.string(),
    provider: z.literal('codex'),
    reasoningEffort: z.enum(['low', 'medium', 'high']),
    serviceTier: z.literal('fast').optional(),
  }),
]) satisfies z.ZodType<TextModelTarget>;

export const ProfiledLiveModelsSchema = z.object({
  playbackPreparation: DurableProfileTextTargetSchema,
  scene: DurableProfileTextTargetSchema,
  sceneIcon: DurableProfileTextTargetSchema,
  studioSelection: DurableProfileTextTargetSchema,
  embedding: z.string(),
});

export type ProfiledLiveModels = z.infer<typeof ProfiledLiveModelsSchema>;

export const snapshotProfiledLiveModels = (
  config: GlobalModelConfig
): ProfiledLiveModels | undefined => {
  if (!config.modelProfile) return undefined;
  const { playbackPreparation, scene, sceneIcon } = config.modelProfile.text;
  return {
    playbackPreparation,
    scene,
    sceneIcon,
    studioSelection: config.modelProfile.studioSelection,
    embedding: config.embeddingModel,
  };
};

export const resolveLiveWorkflowModels = async (
  snapshot?: ProfiledLiveModels
): Promise<GlobalModelConfig> => {
  const config = await getResolvedGlobalModelConfig();
  return snapshot
    ? {
        ...config,
        liveModelTargets: snapshot,
        studioSelectionTarget: snapshot.studioSelection,
        embeddingModel: snapshot.embedding,
      }
    : config;
};
