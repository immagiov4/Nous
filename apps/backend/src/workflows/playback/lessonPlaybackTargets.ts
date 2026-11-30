import {
  type GlobalModelConfig,
  getResolvedLessonSceneConfig,
  resolveAiProviderForSlot,
  resolveCodexServiceTierForSlot,
  resolveStudioSelectionModel,
  resolveTextModelConfig,
} from '../../config/modelConfig.js';
import { modelTargetKey } from '../../services/providers/modelProfileCatalog.js';
import { opaqueTtsVoiceId, ttsClient } from '../../services/speech/ttsClient.js';

export async function lessonPlaybackTargetKeys(
  config: GlobalModelConfig,
  tts: { model: string; voice: string }
): Promise<Record<string, string>> {
  const { config: sceneConfig } = await getResolvedLessonSceneConfig(
    resolveAiProviderForSlot(config, 'artifact'),
    config.liveModelTargets || config.modelProfile ? config : undefined
  );
  const targets: Record<string, string> = {};
  for (const slot of ['playbackPreparation', 'scene', 'sceneIcon'] as const) {
    const slotConfig = slot === 'playbackPreparation' ? config : sceneConfig;
    const provider = resolveAiProviderForSlot(slotConfig, slot);
    const serviceTier =
      provider === 'codex' ? resolveCodexServiceTierForSlot(slotConfig, slot) : undefined;
    targets[slot] = modelTargetKey(slot, {
      provider,
      ...resolveTextModelConfig(slotConfig, slot),
      ...(serviceTier ? { serviceTier } : {}),
    });
  }
  return {
    ...targets,
    studioSelection: modelTargetKey('studioSelection', resolveStudioSelectionModel(sceneConfig)),
    embedding: modelTargetKey('embedding', {
      provider: 'openrouter',
      model: config.embeddingModel,
    }),
    tts: modelTargetKey('tts', {
      provider: 'openrouter',
      model: tts.model,
      voiceId: opaqueTtsVoiceId(ttsClient.resolveVoice(tts.model, tts.voice)),
    }),
  };
}
