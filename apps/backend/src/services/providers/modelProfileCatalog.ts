import {
  type ModelProfile,
  type ModelProfileCatalog,
  type ModelProfiles,
  OPENAI_IMAGE_MODELS,
  type TextModelTarget,
} from '@shared/account/modelProfiles';
import { isRecord } from '../../utils/validation.js';
import { ttsClient } from '../speech/ttsClient.js';
import { imageClient, openAIImageAvailability } from '../visuals/imageClient.js';
import {
  CODEX_IMAGE_TURN_SETTINGS,
  getManagedCodexAccountClient,
  isCodexAppServerEnabled,
  listCodexModels,
} from './codexAppServer.js';
import { getOpenRouterJsonHeaders, OPENROUTER_API_BASE_URL } from './openRouterApi.js';

const openRouterModels = async (modality: 'text' | 'embeddings') => {
  const response = await fetch(`${OPENROUTER_API_BASE_URL}/models?output_modalities=${modality}`, {
    headers: getOpenRouterJsonHeaders(),
  });
  const payload: unknown = response.ok ? await response.json() : null;
  if (!isRecord(payload) || !Array.isArray(payload.data))
    throw new Error('Il catalogo OpenRouter non è disponibile.');
  return payload.data.flatMap(model =>
    isRecord(model) && typeof model.id === 'string'
      ? [
          {
            id: model.id,
            supportsReasoning:
              Array.isArray(model.supported_parameters) &&
              model.supported_parameters.includes('reasoning'),
          },
        ]
      : []
  );
};

const codexModels = async () =>
  isCodexAppServerEnabled() ? listCodexModels(await getManagedCodexAccountClient()) : [];

const loadAvailable = async <Entry>(load: () => Promise<Entry[]>): Promise<Entry[]> => {
  try {
    return await load();
  } catch (error) {
    console.warn('[Model profiles] Model catalog unavailable.', { catalog: load.name, error });
    return [];
  }
};

export const loadModelProfileCatalog = async (): Promise<ModelProfileCatalog> => {
  const [openrouter, codex, image, embedding, tts] = await Promise.all([
    loadAvailable(() => openRouterModels('text')),
    loadAvailable(codexModels),
    loadAvailable(() => imageClient.listModels()),
    loadAvailable(() => openRouterModels('embeddings')),
    loadAvailable(() => ttsClient.listModels()),
  ]);
  return {
    openrouter,
    codex,
    image,
    openaiImage: openAIImageCatalog(),
    embedding,
    tts,
    voices: ttsClient.getVoiceProfiles().map(voice => voice.id),
  };
};

type Catalog = Awaited<ReturnType<typeof loadModelProfileCatalog>>;
const openAIImageCatalog = () =>
  openAIImageAvailability() === 'enabled' ? OPENAI_IMAGE_MODELS.map(id => ({ id })) : [];

const matchesImageCapability = (target: ModelProfile['image'], catalog: Catalog): boolean => {
  switch (target.provider) {
    case 'openai':
      return catalog.openaiImage.some(model => model.id === target.model);
    case 'openrouter':
      return catalog.image.some(model => model.id === target.model);
    case 'codex':
      return catalog.codex.some(
        model =>
          model.model === target.model &&
          model.supportedReasoningEfforts.includes(CODEX_IMAGE_TURN_SETTINGS.reasoningEffort) &&
          Boolean(model.supportsFast)
      );
  }
};

const matchesTextCapability = (target: TextModelTarget, catalog: Catalog): boolean => {
  if (target.provider === 'openrouter') {
    const model = catalog.openrouter.find(entry => entry.id === target.model);
    return Boolean(model && (target.reasoningEffort === 'none' || model.supportsReasoning));
  }
  const model = catalog.codex.find(entry => entry.model === target.model);
  return Boolean(
    model?.supportedReasoningEfforts.includes(target.reasoningEffort) &&
      (target.serviceTier !== 'fast' || model.supportsFast)
  );
};

const modelTargets = (profile: ModelProfile) => ({
  ...profile.text,
  ...profile.lesson,
  studioSelection: profile.studioSelection,
});
const unchanged = (previous: unknown, next: unknown) =>
  JSON.stringify(previous) === JSON.stringify(next);
export const modelTargetKey = (
  slot: string,
  {
    provider,
    model,
    reasoningEffort,
    serviceTier,
    voiceId,
  }: {
    provider: string;
    model: string;
    reasoningEffort?: string;
    serviceTier?: string;
    voiceId?: string;
  }
): string =>
  `${slot}:${JSON.stringify({ provider, model, reasoningEffort, serviceTier, voiceId })}`;
const keyedTargets = (profile: ModelProfile) =>
  Object.entries(modelTargets(profile)).map(([slot, target]) => ({
    key: modelTargetKey(slot, target),
    target,
  }));

/** Settings from old catalogs remain editable. Validate each newly selected target against its provider. */
export const validateNewModelTargets = async (current: ModelProfiles, next: ModelProfiles) => {
  const previous = current.profiles;
  const previousTargets = new Set(previous.flatMap(keyedTargets).map(({ key }) => key));
  const changedText = next.profiles.flatMap(profile =>
    keyedTargets(profile)
      .filter(({ key }) => !previousTargets.has(key))
      .map(({ target }) => target)
  );
  const changedImage = next.profiles
    .filter(profile => {
      const { id, image, name } = profile;
      const isNewProfile = !previous.some(candidate => candidate.id === id);
      return !previous.some(candidate => {
        if (image.provider !== 'openai' || candidate.id === id)
          return unchanged(candidate.image, image);
        // The name-only form inherits a saved profile verbatim before model editing is available.
        return isNewProfile && unchanged({ ...candidate, id, name }, profile);
      });
    })
    .map(profile => profile.image);
  const changedEmbedding = next.profiles
    .map(profile => profile.embedding.model)
    .filter(model => !previous.some(profile => profile.embedding.model === model));
  const changedTts = next.profiles
    .map(profile => profile.tts.model)
    .filter(model => !previous.some(profile => profile.tts.model === model));
  const changedVoices = next.profiles
    .map(profile => profile.voice)
    .filter(voice => !previous.some(profile => profile.voice === voice));
  if (
    ![changedText, changedImage, changedEmbedding, changedTts, changedVoices].some(
      changes => changes.length
    )
  )
    return;

  const needsOpenRouterText = changedText.some(target => target.provider === 'openrouter');
  const needsCodex =
    changedText.some(target => target.provider === 'codex') ||
    changedImage.some(target => target.provider === 'codex');
  const needsOpenRouterImage = changedImage.some(target => target.provider === 'openrouter');
  const needsEmbedding = changedEmbedding.length > 0;
  const needsTts = changedTts.length > 0;

  const [openrouter, codex, image, embedding, tts] = await Promise.all([
    needsOpenRouterText ? loadAvailable(() => openRouterModels('text')) : Promise.resolve([]),
    needsCodex ? loadAvailable(codexModels) : Promise.resolve([]),
    needsOpenRouterImage ? loadAvailable(() => imageClient.listModels()) : Promise.resolve([]),
    needsEmbedding ? loadAvailable(() => openRouterModels('embeddings')) : Promise.resolve([]),
    needsTts ? loadAvailable(() => ttsClient.listModels()) : Promise.resolve([]),
  ]);
  const voices =
    changedVoices.length > 0 ? ttsClient.getVoiceProfiles().map(voice => voice.id) : [];
  const catalog: Catalog = {
    openrouter,
    codex,
    image,
    openaiImage: openAIImageCatalog(),
    embedding,
    tts,
    voices,
  };
  const valid =
    changedText.every(target => matchesTextCapability(target, catalog)) &&
    changedImage.every(target => matchesImageCapability(target, catalog)) &&
    changedEmbedding.every(id => catalog.embedding.some(model => model.id === id)) &&
    changedTts.every(id => catalog.tts.some(model => model.id === id)) &&
    changedVoices.every(voice => catalog.voices.includes(voice));
  if (!valid)
    throw new Error(
      'Il provider, il modello o il livello di ragionamento selezionato non è disponibile.'
    );
};
