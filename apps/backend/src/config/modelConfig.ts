import {
  DEFAULT_MODEL_PROFILE_ID,
  type ModelProfile,
  type ModelProfiles,
  ModelProfilesSchema,
  PROFILE_TEXT_SLOTS,
  type TextModelTarget,
  TextModelTargetSchema,
} from '@shared/account/modelProfiles';
import { PERSISTED_VALUE_SETS, type PersistedValue } from '@shared/account/persistedValueSets';

export type ReasoningEffort = PersistedValue<'model_config.*_reasoning_effort'>;
export type AiProvider = PersistedValue<'model_config.ai_provider'>;
export type TextModelSlot =
  | 'artifact'
  | 'artifactInteractive'
  | 'assessment'
  | 'context'
  | 'course'
  | 'lesson'
  | 'progress'
  | 'playbackPreparation'
  | 'scene'
  | 'sceneIcon'
  | 'research';
export type ModelProviderSlot = TextModelSlot | 'image';
export type ModelProviderOverrides = Partial<Record<ModelProviderSlot, AiProvider>>;
export type LiveModelSlot = 'playbackPreparation' | 'scene' | 'sceneIcon';
export type LiveModelTargets = Record<LiveModelSlot, TextModelTarget>;

export const DEFAULT_TTS_MODEL = 'google/gemini-3.8-flash-lite-tts';
export const DEFAULT_TTS_VOICE = 'Zephyr';
export const DEFAULT_IMAGE_MODEL = 'google/gemini-3.1-flash-lite-image';
const DEFAULT_EMBEDDING_MODEL = 'google/gemini-embedding-2';

const UNAVAILABLE_TTS_MODELS = new Set([
  'openai/gpt-4o-mini-tts',
  'openai/gpt-4o-mini-tts-2025-12-15',
  'mistralai/voxtral-mini-tts-2603',
]);

export interface GlobalModelConfig {
  modelProfile?: ModelProfile;
  liveModelTargets?: LiveModelTargets;
  studioSelectionTarget?: TextModelTarget;
  aiProvider: AiProvider;
  aiProviderOverrides?: ModelProviderOverrides;
  artifactModel: string;
  artifactInteractiveModel: string;
  artifactInteractiveReasoningEffort: ReasoningEffort;
  artifactReasoningEffort: ReasoningEffort;
  artifactVisualReviewMaxRounds: number;
  artifactVisualReviewEnabled: boolean;
  assessmentModel: string;
  assessmentReasoningEffort: ReasoningEffort;
  codexAssessmentModel: string;
  codexArtifactModel: string;
  codexArtifactInteractiveModel: string;
  codexContextModel: string;
  codexCourseModel: string;
  codexFastModelSlots: TextModelSlot[];
  codexLessonModel: string;
  codexProgressModel: string;
  codexPlaybackPreparationModel: string;
  codexSceneModel: string;
  codexSceneIconModel: string;
  codexResearchModel: string;
  contextModel: string;
  contextReasoningEffort: ReasoningEffort;
  courseModel: string;
  courseReasoningEffort: ReasoningEffort;
  imageModel: string;
  embeddingModel: string;
  lessonModel: string;
  lessonReasoningEffort: ReasoningEffort;
  progressModel: string;
  playbackPreparationModel: string;
  sceneModel: string;
  sceneIconModel: string;
  progressReasoningEffort: ReasoningEffort;
  playbackPreparationReasoningEffort: ReasoningEffort;
  sceneReasoningEffort: ReasoningEffort;
  sceneIconReasoningEffort: ReasoningEffort;
  researchModel: string;
  researchReasoningEffort: ReasoningEffort;
  ttsModel: string;
  ttsVoice: string;
  updatedAt: string;
}

/**
 * Model settings carried by durable workflow config. Scene and playback preparation settings are
 * read live instead, keeping historical workflow definition hashes unchanged.
 */
export type DurableGlobalModelConfig = Omit<
  GlobalModelConfig,
  | 'modelProfile'
  | 'liveModelTargets'
  | 'studioSelectionTarget'
  | 'codexSceneIconModel'
  | 'codexPlaybackPreparationModel'
  | 'codexSceneModel'
  | 'embeddingModel'
  | 'sceneIconModel'
  | 'sceneIconReasoningEffort'
  | 'playbackPreparationModel'
  | 'sceneModel'
  | 'playbackPreparationReasoningEffort'
  | 'sceneReasoningEffort'
>;

export type GlobalModelConfigPatch = Partial<
  Pick<
    GlobalModelConfig,
    | 'aiProvider'
    | 'aiProviderOverrides'
    | 'artifactModel'
    | 'artifactInteractiveModel'
    | 'artifactInteractiveReasoningEffort'
    | 'artifactReasoningEffort'
    | 'artifactVisualReviewMaxRounds'
    | 'artifactVisualReviewEnabled'
    | 'assessmentModel'
    | 'assessmentReasoningEffort'
    | 'codexAssessmentModel'
    | 'codexArtifactModel'
    | 'codexArtifactInteractiveModel'
    | 'codexContextModel'
    | 'codexCourseModel'
    | 'codexFastModelSlots'
    | 'codexLessonModel'
    | 'codexProgressModel'
    | 'codexPlaybackPreparationModel'
    | 'codexSceneModel'
    | 'codexSceneIconModel'
    | 'codexResearchModel'
    | 'contextModel'
    | 'contextReasoningEffort'
    | 'courseModel'
    | 'courseReasoningEffort'
    | 'imageModel'
    | 'embeddingModel'
    | 'lessonModel'
    | 'lessonReasoningEffort'
    | 'progressModel'
    | 'playbackPreparationModel'
    | 'sceneModel'
    | 'sceneIconModel'
    | 'progressReasoningEffort'
    | 'playbackPreparationReasoningEffort'
    | 'sceneReasoningEffort'
    | 'sceneIconReasoningEffort'
    | 'researchModel'
    | 'researchReasoningEffort'
    | 'ttsModel'
    | 'ttsVoice'
  >
>;

const DEFAULT_MODEL_CONFIG: Omit<GlobalModelConfig, 'updatedAt'> = {
  aiProvider: (['codex', 'openrouter'].includes(process.env.AI_PROVIDER || '')
    ? process.env.AI_PROVIDER
    : 'openrouter') as AiProvider,
  aiProviderOverrides: {},
  artifactModel: process.env.MODEL_ARTIFACT || 'deepseek/deepseek-v4-pro',
  artifactInteractiveModel:
    process.env.MODEL_ARTIFACT_INTERACTIVE || process.env.MODEL_ARTIFACT || 'openai/gpt-5.6-terra',
  artifactInteractiveReasoningEffort: 'low',
  artifactReasoningEffort: 'none',
  artifactVisualReviewMaxRounds: 1,
  artifactVisualReviewEnabled: true,
  assessmentModel: process.env.MODEL_ASSESSMENT || 'google/gemini-3.1-flash-lite',
  assessmentReasoningEffort: 'medium',
  codexAssessmentModel: process.env.CODEX_MODEL_ASSESSMENT || 'gpt-5.6-luna',
  codexArtifactModel: process.env.CODEX_MODEL_ARTIFACT || 'gpt-5.6-sol',
  codexArtifactInteractiveModel:
    process.env.CODEX_MODEL_ARTIFACT_INTERACTIVE ||
    process.env.CODEX_MODEL_ARTIFACT ||
    'gpt-5.6-sol',
  codexContextModel: process.env.CODEX_MODEL_CONTEXT || 'gpt-5.6-luna',
  codexCourseModel: process.env.CODEX_MODEL_COURSE || 'gpt-5.6-luna',
  codexFastModelSlots: ['artifact', 'artifactInteractive', 'course', 'lesson'],
  codexLessonModel: process.env.CODEX_MODEL_LESSON || 'gpt-5.6-terra',
  codexProgressModel: process.env.CODEX_MODEL_PROGRESS || 'gpt-5.6-luna',
  codexPlaybackPreparationModel: process.env.CODEX_MODEL_PLAYBACK_PREPARATION || 'gpt-6-luna',
  codexSceneModel: process.env.CODEX_MODEL_SCENE || 'gpt-6-luna',
  codexSceneIconModel: process.env.CODEX_MODEL_SCENE_ICON || 'gpt-6-luna',
  codexResearchModel: process.env.CODEX_MODEL_RESEARCH || 'gpt-5.6-terra',
  contextModel: process.env.MODEL_CONTEXT || 'google/gemini-3.1-flash-lite',
  contextReasoningEffort: 'medium',
  courseModel: process.env.MODEL_COURSE || 'openai/gpt-5.6-luna',
  courseReasoningEffort: 'medium',
  imageModel: process.env.MODEL_IMAGE || DEFAULT_IMAGE_MODEL,
  embeddingModel: process.env.MODEL_EMBEDDING || DEFAULT_EMBEDDING_MODEL,
  lessonModel: process.env.MODEL_LESSON || 'openai/gpt-5.6-luna',
  lessonReasoningEffort: 'high',
  progressModel: process.env.MODEL_PROGRESS || 'google/gemini-3.1-flash-lite',
  playbackPreparationModel: process.env.MODEL_PLAYBACK_PREPARATION || 'anthropic/claude-haiku-5.5',
  sceneModel: process.env.MODEL_SCENE || 'openai/gpt-6-luna',
  sceneIconModel: process.env.MODEL_SCENE_ICON || 'openai/gpt-6-luna',
  progressReasoningEffort: 'low',
  playbackPreparationReasoningEffort: 'low',
  sceneReasoningEffort: 'low',
  sceneIconReasoningEffort: 'none',
  researchModel: process.env.MODEL_RESEARCH_PLANNER || 'perplexity/sonar-pro-search',
  researchReasoningEffort: 'none',
  ttsModel: process.env.MODEL_TTS || DEFAULT_TTS_MODEL,
  ttsVoice: process.env.TTS_VOICE || DEFAULT_TTS_VOICE,
};

let activeModelConfig: GlobalModelConfig = {
  ...DEFAULT_MODEL_CONFIG,
  updatedAt: new Date(0).toISOString(),
};
let persistedModelConfig: GlobalModelConfig | Promise<GlobalModelConfig> | null = null;
let savedModelProfiles: ModelProfiles | undefined;
let modelConfigWriteRevision = 0;

interface PersistedModelConfigRow {
  model_profiles?: unknown;
  id?: 'global';
  ai_provider?: string;
  ai_provider_overrides?: unknown;
  artifact_model?: string;
  artifact_interactive_model?: string;
  artifact_interactive_reasoning_effort?: string;
  artifact_reasoning_effort?: string;
  artifact_visual_review_max_rounds?: number;
  artifact_visual_review_enabled?: boolean;
  assessment_model?: string;
  assessment_reasoning_effort?: string;
  codex_assessment_model?: string;
  codex_artifact_model?: string;
  codex_artifact_interactive_model?: string;
  codex_context_model?: string;
  codex_course_model?: string;
  codex_fast_model_slots?: unknown;
  codex_lesson_model?: string;
  codex_progress_model?: string;
  codex_playback_preparation_model?: string;
  codex_scene_model?: string;
  codex_scene_icon_model?: string;
  codex_research_model?: string;
  context_model?: string;
  context_reasoning_effort?: string;
  course_model?: string;
  course_reasoning_effort?: string;
  image_model?: string;
  embedding_model?: string;
  lesson_model?: string;
  lesson_reasoning_effort?: string;
  progress_model?: string;
  playback_preparation_model?: string;
  scene_model?: string;
  scene_icon_model?: string;
  progress_reasoning_effort?: string;
  playback_preparation_reasoning_effort?: string;
  scene_reasoning_effort?: string;
  scene_icon_reasoning_effort?: string;
  research_model?: string;
  research_reasoning_effort?: string;
  tts_model?: string;
  tts_voice?: string;
  updated_at?: string;
}

const readConfigValue = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

const REASONING_EFFORTS = new Set<string>(PERSISTED_VALUE_SETS['model_config.*_reasoning_effort']);
const AI_PROVIDERS = new Set<string>(PERSISTED_VALUE_SETS['model_config.ai_provider']);
const TEXT_MODEL_SLOTS = new Set<TextModelSlot>([
  'artifact',
  'artifactInteractive',
  'assessment',
  'context',
  'course',
  'lesson',
  'progress',
  'playbackPreparation',
  'scene',
  'sceneIcon',
  'research',
]);
// Durable workflow config validates fast slots and provider overrides against the slots that
// existed before lesson scenes. Live slots follow the global provider and always run fast on Codex,
// so they never enter those lists and stored workflow config stays valid.
const LIVE_TEXT_MODEL_SLOTS: ReadonlySet<string> = new Set([
  'playbackPreparation',
  'scene',
  'sceneIcon',
]);
const isLiveModelSlot = (slot: TextModelSlot): slot is LiveModelSlot =>
  LIVE_TEXT_MODEL_SLOTS.has(slot);
const DURABLE_TEXT_MODEL_SLOTS = new Set(
  [...TEXT_MODEL_SLOTS].filter(slot => !LIVE_TEXT_MODEL_SLOTS.has(slot))
);
const MODEL_PROVIDER_SLOTS = new Set<ModelProviderSlot>([...DURABLE_TEXT_MODEL_SLOTS, 'image']);

export const isReasoningEffort = (value: unknown): value is ReasoningEffort =>
  typeof value === 'string' && REASONING_EFFORTS.has(value);

export const isAiProvider = (value: unknown): value is AiProvider =>
  typeof value === 'string' && AI_PROVIDERS.has(value);

export const isTextModelSlot = (value: unknown): value is TextModelSlot =>
  typeof value === 'string' && TEXT_MODEL_SLOTS.has(value as TextModelSlot);

const isModelProviderSlot = (value: unknown): value is ModelProviderSlot =>
  typeof value === 'string' && MODEL_PROVIDER_SLOTS.has(value as ModelProviderSlot);

export const readModelProviderOverrides = (value: unknown): ModelProviderOverrides => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [ModelProviderSlot, AiProvider] =>
        isModelProviderSlot(entry[0]) && isAiProvider(entry[1])
    )
  );
};

const readReasoningEffort = (value: unknown, fallback: ReasoningEffort): ReasoningEffort =>
  isReasoningEffort(value) ? value : fallback;

const readFastModelSlots = (value: unknown, fallback: TextModelSlot[]): TextModelSlot[] =>
  Array.isArray(value)
    ? value.filter(
        (slot, index): slot is TextModelSlot =>
          isTextModelSlot(slot) &&
          DURABLE_TEXT_MODEL_SLOTS.has(slot) &&
          value.indexOf(slot) === index
      )
    : fallback;

export const getGlobalModelConfig = (): GlobalModelConfig => activeModelConfig;

const resolveProfileTextModel = (config: GlobalModelConfig, slot: TextModelSlot) =>
  config.modelProfile?.text[slot] ??
  (isLiveModelSlot(slot) ? config.liveModelTargets?.[slot] : undefined);

export const resolveAiProviderForSlot = (
  config: GlobalModelConfig,
  slot: ModelProviderSlot
): AiProvider =>
  (slot === 'image' ? undefined : resolveProfileTextModel(config, slot)?.provider) ??
  config.aiProviderOverrides?.[slot] ??
  config.aiProvider;

export const resolveCodexServiceTierForSlot = (
  config: GlobalModelConfig,
  slot: TextModelSlot
): 'fast' | undefined => {
  const target = resolveProfileTextModel(config, slot);
  if (target) return target.provider === 'codex' ? target.serviceTier : undefined;
  return LIVE_TEXT_MODEL_SLOTS.has(slot) || config.codexFastModelSlots.includes(slot)
    ? 'fast'
    : undefined;
};

const PROVIDER_MODEL_FIELDS: Record<
  AiProvider,
  Record<TextModelSlot, keyof GlobalModelConfigPatch>
> = {
  codex: {
    artifact: 'codexArtifactModel',
    artifactInteractive: 'codexArtifactInteractiveModel',
    assessment: 'codexAssessmentModel',
    context: 'codexContextModel',
    course: 'codexCourseModel',
    lesson: 'codexLessonModel',
    progress: 'codexProgressModel',
    playbackPreparation: 'codexPlaybackPreparationModel',
    scene: 'codexSceneModel',
    sceneIcon: 'codexSceneIconModel',
    research: 'codexResearchModel',
  },
  openrouter: {
    artifact: 'artifactModel',
    artifactInteractive: 'artifactInteractiveModel',
    assessment: 'assessmentModel',
    context: 'contextModel',
    course: 'courseModel',
    lesson: 'lessonModel',
    progress: 'progressModel',
    playbackPreparation: 'playbackPreparationModel',
    scene: 'sceneModel',
    sceneIcon: 'sceneIconModel',
    research: 'researchModel',
  },
};

const REASONING_EFFORT_FIELDS: Record<TextModelSlot, keyof GlobalModelConfigPatch> = {
  artifact: 'artifactReasoningEffort',
  artifactInteractive: 'artifactInteractiveReasoningEffort',
  assessment: 'assessmentReasoningEffort',
  context: 'contextReasoningEffort',
  course: 'courseReasoningEffort',
  lesson: 'lessonReasoningEffort',
  progress: 'progressReasoningEffort',
  playbackPreparation: 'playbackPreparationReasoningEffort',
  scene: 'sceneReasoningEffort',
  sceneIcon: 'sceneIconReasoningEffort',
  research: 'researchReasoningEffort',
};

export const resolveTextModelConfig = (
  config: GlobalModelConfig,
  slot: TextModelSlot
): { model: string; reasoningEffort: ReasoningEffort } => {
  const target = resolveProfileTextModel(config, slot);
  if (target) return { model: target.model, reasoningEffort: target.reasoningEffort };
  const provider = resolveAiProviderForSlot(config, slot);
  const model = config[PROVIDER_MODEL_FIELDS[provider][slot]];
  const reasoningEffort =
    slot === 'research'
      ? (config.researchReasoningEffort ?? 'none')
      : config[REASONING_EFFORT_FIELDS[slot]];
  return {
    model: model as string,
    reasoningEffort: reasoningEffort as ReasoningEffort,
  };
};

export const resolveImageModelConfig = (config: GlobalModelConfig) => {
  if (config.modelProfile) return config.modelProfile.image;
  const provider = resolveAiProviderForSlot(config, 'image');
  return { provider, model: provider === 'codex' ? config.codexArtifactModel : config.imageModel };
};

/** Project a target into the existing slot contract so callers and durable schemas can reuse it. */
export const withTextModelTarget = (
  config: GlobalModelConfig,
  slot: TextModelSlot,
  target: TextModelTarget
): GlobalModelConfig => {
  const fastSlots = config.codexFastModelSlots.filter(candidate => candidate !== slot);
  if (target.provider === 'codex' && target.serviceTier === 'fast') fastSlots.push(slot);
  return {
    ...config,
    aiProviderOverrides: { ...config.aiProviderOverrides, [slot]: target.provider },
    [PROVIDER_MODEL_FIELDS[target.provider][slot]]: target.model,
    [REASONING_EFFORT_FIELDS[slot]]: target.reasoningEffort,
    codexFastModelSlots: fastSlots,
    ...(config.modelProfile
      ? {
          modelProfile: {
            ...config.modelProfile,
            text: { ...config.modelProfile.text, [slot]: target },
          },
        }
      : {}),
    ...(isLiveModelSlot(slot) && config.liveModelTargets
      ? {
          liveModelTargets: { ...config.liveModelTargets, [slot]: target },
        }
      : {}),
  };
};

const OPENROUTER_MODEL_ID_PATTERN = /^[\w.-]+\/[\w.:-]+$/;
const CODEX_MODEL_ID_PATTERN = /^[\w.-]+$/;

const FALLBACK_OPENROUTER_MODEL = 'openai/gpt-5.6-luna';
const FALLBACK_CODEX_MODEL = 'gpt-5.6-luna';

const sanitizeLegacyTextTarget = (
  target: TextModelTarget,
  fallback: TextModelTarget,
  slot: string
): TextModelTarget => {
  const parsed = TextModelTargetSchema.safeParse(target);
  if (parsed.success) return parsed.data;
  console.warn('[Model profiles] Falling back from invalid legacy text model.', { slot, target });
  const parsedFallback = TextModelTargetSchema.safeParse(fallback);
  if (parsedFallback.success) return parsedFallback.data;
  return target.provider === 'codex'
    ? {
        provider: 'codex',
        model: FALLBACK_CODEX_MODEL,
        reasoningEffort: target.reasoningEffort,
      }
    : {
        provider: 'openrouter',
        model: FALLBACK_OPENROUTER_MODEL,
        reasoningEffort: target.reasoningEffort,
      };
};

const sanitizeLegacyModelId = (
  provider: AiProvider,
  model: string,
  fallback: string,
  slot: string
): string => {
  const trimmed = model.trim();
  const pattern = provider === 'codex' ? CODEX_MODEL_ID_PATTERN : OPENROUTER_MODEL_ID_PATTERN;
  if (pattern.test(trimmed)) return trimmed;
  console.warn('[Model profiles] Falling back from invalid legacy model id.', { slot, model });
  const trimmedFallback = fallback.trim();
  if (pattern.test(trimmedFallback)) return trimmedFallback;
  return provider === 'codex' ? FALLBACK_CODEX_MODEL : FALLBACK_OPENROUTER_MODEL;
};

const defaultConfigWithTimestamp = (): GlobalModelConfig => ({
  ...DEFAULT_MODEL_CONFIG,
  updatedAt: new Date(0).toISOString(),
});

const legacyTextModelTarget = (config: GlobalModelConfig, slot: TextModelSlot): TextModelTarget => {
  const provider = resolveAiProviderForSlot(config, slot);
  const { model, reasoningEffort } = resolveTextModelConfig(config, slot);
  const candidate: TextModelTarget =
    provider === 'openrouter'
      ? { provider, model, reasoningEffort }
      : {
          provider,
          model,
          reasoningEffort:
            reasoningEffort === 'none' || reasoningEffort === 'minimal' ? 'low' : reasoningEffort,
          ...(resolveCodexServiceTierForSlot(config, slot)
            ? { serviceTier: resolveCodexServiceTierForSlot(config, slot) }
            : {}),
        };
  const parsedCandidate = TextModelTargetSchema.safeParse(candidate);
  if (parsedCandidate.success) return parsedCandidate.data;
  const defaults = defaultConfigWithTimestamp();
  const defaultModel =
    provider === 'codex'
      ? (defaults[PROVIDER_MODEL_FIELDS.codex[slot]] as string)
      : (defaults[PROVIDER_MODEL_FIELDS.openrouter[slot]] as string);
  const fallback: TextModelTarget =
    provider === 'openrouter'
      ? { provider, model: defaultModel, reasoningEffort }
      : {
          provider,
          model: defaultModel,
          reasoningEffort:
            reasoningEffort === 'none' || reasoningEffort === 'minimal' ? 'low' : reasoningEffort,
        };
  return sanitizeLegacyTextTarget(candidate, fallback, slot);
};

export const migrateFlatModelConfig = (config: GlobalModelConfig): ModelProfiles => {
  const reviewLesson = legacyTextModelTarget(config, 'lesson');
  const draftLesson: TextModelTarget =
    reviewLesson.provider === 'openrouter' &&
    reviewLesson.model === 'openai/gpt-5.6-luna' &&
    reviewLesson.reasoningEffort === 'high'
      ? { provider: 'openrouter', model: 'openai/gpt-6.1-terra', reasoningEffort: 'medium' }
      : reviewLesson;
  const rawImage = resolveImageModelConfig(config);
  const image =
    rawImage.provider === 'openai'
      ? rawImage
      : {
          provider: rawImage.provider,
          model: sanitizeLegacyModelId(
            rawImage.provider,
            rawImage.model,
            rawImage.provider === 'codex'
              ? DEFAULT_MODEL_CONFIG.codexArtifactModel
              : DEFAULT_IMAGE_MODEL,
            'image'
          ),
        };
  const studioSelection = sanitizeLegacyTextTarget(
    resolveStudioSelectionModel(config),
    resolveStudioSelectionModel(defaultConfigWithTimestamp()),
    'studioSelection'
  );
  return ModelProfilesSchema.parse({
    defaultProfileId: DEFAULT_MODEL_PROFILE_ID,
    profiles: [
      {
        id: DEFAULT_MODEL_PROFILE_ID,
        name: 'Default',
        text: Object.fromEntries(
          PROFILE_TEXT_SLOTS.map(slot => [slot, legacyTextModelTarget(config, slot)])
        ),
        lesson: { draftLesson, reviewLesson, learningAids: reviewLesson },
        studioSelection,
        image,
        embedding: {
          provider: 'openrouter',
          model: sanitizeLegacyModelId(
            'openrouter',
            config.embeddingModel,
            DEFAULT_EMBEDDING_MODEL,
            'embedding'
          ),
        },
        tts: {
          provider: 'openrouter',
          model: sanitizeLegacyModelId('openrouter', config.ttsModel, DEFAULT_TTS_MODEL, 'tts'),
        },
        voice: config.ttsVoice.trim() || DEFAULT_TTS_VOICE,
        visualReview: {
          enabled: config.artifactVisualReviewEnabled,
          maxRounds: config.artifactVisualReviewMaxRounds,
        },
      },
    ],
  });
};

const applyModelProfile = (config: GlobalModelConfig, profile: ModelProfile): GlobalModelConfig => {
  const resolved = [...DURABLE_TEXT_MODEL_SLOTS].reduce(
    (models, slot) => withTextModelTarget(models, slot, profile.text[slot]),
    config
  );
  return {
    ...resolved,
    ...(profile.image.provider === 'openai'
      ? {}
      : {
          aiProviderOverrides: { ...resolved.aiProviderOverrides, image: profile.image.provider },
        }),
    imageModel: profile.image.provider === 'openrouter' ? profile.image.model : config.imageModel,
    artifactVisualReviewEnabled: profile.visualReview.enabled,
    artifactVisualReviewMaxRounds: profile.visualReview.maxRounds,
    embeddingModel: profile.embedding.model,
    ttsModel: profile.tts.model,
    ttsVoice: profile.voice,
    modelProfile: profile,
  };
};

/** Studio selection runs on the standard tier, independently of the live scene slot's fast tier. */
export const resolveStudioSelectionModel = (config: GlobalModelConfig): TextModelTarget => {
  const target = config.modelProfile?.studioSelection ?? config.studioSelectionTarget;
  if (target) return target;
  const provider = resolveAiProviderForSlot(config, 'scene');
  const model = 'gpt-6.1-terra';
  return {
    provider,
    model: provider === 'codex' ? model : `openai/${model}`,
    reasoningEffort: 'low' as const,
  };
};

export const getResolvedGlobalModelConfig = async (): Promise<GlobalModelConfig> => {
  if (!isPersistentModelConfigEnabled()) {
    return activeModelConfig;
  }

  if (persistedModelConfig === null) {
    const pending = loadPersistedGlobalModelConfig().then(
      config => {
        if (persistedModelConfig === pending) persistedModelConfig = config;
        return config;
      },
      error => {
        if (persistedModelConfig === pending) persistedModelConfig = null;
        throw error;
      }
    );
    persistedModelConfig = pending;
  }
  return persistedModelConfig;
};

/** Start one shared load when the cache is cold, without attaching callers that can retry. */
export const ensureGlobalModelConfigReady = (): boolean => {
  if (!isPersistentModelConfigEnabled()) return true;
  if (persistedModelConfig === null) {
    void getResolvedGlobalModelConfig().catch(error => {
      console.error('[Model config] Failed to load model configuration:', error);
    });
  }
  return persistedModelConfig !== null && !(persistedModelConfig instanceof Promise);
};

export const getResolvedModelConfigForProvider = async (
  requestedProvider: unknown,
  requestedProviderOverrides?: unknown
): Promise<GlobalModelConfig> => {
  const config = await getResolvedGlobalModelConfig();
  const aiProviderOverrides = readModelProviderOverrides(requestedProviderOverrides);
  if (isAiProvider(requestedProvider)) {
    return { ...config, aiProvider: requestedProvider, aiProviderOverrides };
  }
  return {
    ...config,
    aiProviderOverrides: { ...config.aiProviderOverrides, ...aiProviderOverrides },
  };
};

export interface ModelProfileAssignment {
  aiProvider?: unknown;
  aiProviderOverrides?: unknown;
  modelProfileId?: string | null;
}

/** A legacy assignment keeps its original provider routes until an admin selects a named profile. */
export const getResolvedModelConfigForUser = async (
  assignment: ModelProfileAssignment
): Promise<GlobalModelConfig> => {
  const { aiProvider, aiProviderOverrides, modelProfileId } = assignment;
  const config = await getResolvedGlobalModelConfig();
  if (
    !modelProfileId &&
    (isAiProvider(aiProvider) ||
      Object.keys(readModelProviderOverrides(aiProviderOverrides)).length)
  ) {
    const legacy = await getResolvedModelConfigForProvider(aiProvider, aiProviderOverrides);
    const [migrated] = migrateFlatModelConfig(legacy).profiles;
    if (!migrated) throw new Error('Cannot resolve the legacy model profile.');
    const profile: ModelProfile =
      legacy.aiProviderOverrides?.artifact === 'codex'
        ? {
            ...migrated,
            text: {
              ...migrated.text,
              scene: legacyTextModelTarget({ ...legacy, aiProvider: 'codex' }, 'scene'),
              sceneIcon: legacyTextModelTarget({ ...legacy, aiProvider: 'codex' }, 'sceneIcon'),
            },
            studioSelection: resolveStudioSelectionModel({ ...legacy, aiProvider: 'codex' }),
          }
        : migrated;
    return applyModelProfile(legacy, profile);
  }
  const profiles = savedModelProfiles ?? migrateFlatModelConfig(config);
  const assignedProfile = modelProfileId
    ? profiles.profiles.find(candidate => candidate.id === modelProfileId)
    : undefined;
  if (modelProfileId && !assignedProfile) {
    console.warn('[Model profiles] Assigned profile unavailable; falling back to default.', {
      modelProfileId,
    });
  }
  const profile =
    assignedProfile ??
    profiles.profiles.find(candidate => candidate.id === profiles.defaultProfileId);
  if (!profile) throw new Error('The assigned model profile is unavailable.');
  return applyModelProfile(config, profile);
};

export function readEnabledLessonStudios(): 'all' | ReadonlySet<string> {
  const enabled = process.env.LESSON_STUDIOS_ENABLED;
  const legacy = process.env.LESSON_STUDIO_SELECTION_ENABLED;
  if (enabled === undefined && legacy !== undefined) {
    return legacy === 'true' ? 'all' : new Set<string>();
  }
  return new Set(
    (enabled ?? 'images,graph,diagram')
      .split(',')
      .map(entry => {
        const id = entry.trim();
        return id === 'images' ? 'image-annotate' : id;
      })
      .filter(Boolean)
  );
}

export const getResolvedLessonSceneConfig = async (
  requestedProvider: unknown,
  configuredModels?: GlobalModelConfig
) => ({
  config: configuredModels ?? (await getResolvedModelConfigForProvider(requestedProvider)),
  enabledStudios: readEnabledLessonStudios(),
});

const buildPatchedGlobalModelConfig = (
  currentConfig: GlobalModelConfig,
  patch: GlobalModelConfigPatch
): GlobalModelConfig => ({
  ...currentConfig,
  ...(isAiProvider(patch.aiProvider) ? { aiProvider: patch.aiProvider } : {}),
  ...(patch.aiProviderOverrides
    ? { aiProviderOverrides: readModelProviderOverrides(patch.aiProviderOverrides) }
    : {}),
  ...(readConfigValue(patch.artifactModel)
    ? { artifactModel: readConfigValue(patch.artifactModel) }
    : {}),
  ...(readConfigValue(patch.artifactInteractiveModel)
    ? { artifactInteractiveModel: readConfigValue(patch.artifactInteractiveModel) }
    : {}),
  ...(isReasoningEffort(patch.artifactInteractiveReasoningEffort)
    ? { artifactInteractiveReasoningEffort: patch.artifactInteractiveReasoningEffort }
    : {}),
  ...(isReasoningEffort(patch.artifactReasoningEffort)
    ? { artifactReasoningEffort: patch.artifactReasoningEffort }
    : {}),
  ...(typeof patch.artifactVisualReviewEnabled === 'boolean'
    ? { artifactVisualReviewEnabled: patch.artifactVisualReviewEnabled }
    : {}),
  ...(Number.isInteger(patch.artifactVisualReviewMaxRounds) &&
  Number(patch.artifactVisualReviewMaxRounds) >= 1 &&
  Number(patch.artifactVisualReviewMaxRounds) <= 4
    ? { artifactVisualReviewMaxRounds: Number(patch.artifactVisualReviewMaxRounds) }
    : {}),
  ...(readConfigValue(patch.assessmentModel)
    ? { assessmentModel: readConfigValue(patch.assessmentModel) }
    : {}),
  ...(isReasoningEffort(patch.assessmentReasoningEffort)
    ? { assessmentReasoningEffort: patch.assessmentReasoningEffort }
    : {}),
  ...(readConfigValue(patch.codexAssessmentModel)
    ? { codexAssessmentModel: readConfigValue(patch.codexAssessmentModel) }
    : {}),
  ...(readConfigValue(patch.codexArtifactModel)
    ? { codexArtifactModel: readConfigValue(patch.codexArtifactModel) }
    : {}),
  ...(readConfigValue(patch.codexArtifactInteractiveModel)
    ? { codexArtifactInteractiveModel: readConfigValue(patch.codexArtifactInteractiveModel) }
    : {}),
  ...(readConfigValue(patch.codexContextModel)
    ? { codexContextModel: readConfigValue(patch.codexContextModel) }
    : {}),
  ...(readConfigValue(patch.codexCourseModel)
    ? { codexCourseModel: readConfigValue(patch.codexCourseModel) }
    : {}),
  ...(Array.isArray(patch.codexFastModelSlots)
    ? { codexFastModelSlots: readFastModelSlots(patch.codexFastModelSlots, []) }
    : {}),
  ...(readConfigValue(patch.codexLessonModel)
    ? { codexLessonModel: readConfigValue(patch.codexLessonModel) }
    : {}),
  ...(readConfigValue(patch.codexProgressModel)
    ? { codexProgressModel: readConfigValue(patch.codexProgressModel) }
    : {}),
  ...(readConfigValue(patch.codexPlaybackPreparationModel)
    ? { codexPlaybackPreparationModel: readConfigValue(patch.codexPlaybackPreparationModel) }
    : {}),
  ...(readConfigValue(patch.codexSceneModel)
    ? { codexSceneModel: readConfigValue(patch.codexSceneModel) }
    : {}),
  ...(readConfigValue(patch.codexSceneIconModel)
    ? { codexSceneIconModel: readConfigValue(patch.codexSceneIconModel) }
    : {}),
  ...(readConfigValue(patch.codexResearchModel)
    ? { codexResearchModel: readConfigValue(patch.codexResearchModel) }
    : {}),
  ...(readConfigValue(patch.contextModel)
    ? { contextModel: readConfigValue(patch.contextModel) }
    : {}),
  ...(isReasoningEffort(patch.contextReasoningEffort)
    ? { contextReasoningEffort: patch.contextReasoningEffort }
    : {}),
  ...(readConfigValue(patch.courseModel)
    ? { courseModel: readConfigValue(patch.courseModel) }
    : {}),
  ...(isReasoningEffort(patch.courseReasoningEffort)
    ? { courseReasoningEffort: patch.courseReasoningEffort }
    : {}),
  ...(readConfigValue(patch.imageModel) ? { imageModel: readConfigValue(patch.imageModel) } : {}),
  ...(readConfigValue(patch.lessonModel)
    ? { lessonModel: readConfigValue(patch.lessonModel) }
    : {}),
  ...(readConfigValue(patch.embeddingModel)
    ? { embeddingModel: readConfigValue(patch.embeddingModel) }
    : {}),
  ...(isReasoningEffort(patch.lessonReasoningEffort)
    ? { lessonReasoningEffort: patch.lessonReasoningEffort }
    : {}),
  ...(readConfigValue(patch.progressModel)
    ? { progressModel: readConfigValue(patch.progressModel) }
    : {}),
  ...(readConfigValue(patch.playbackPreparationModel)
    ? { playbackPreparationModel: readConfigValue(patch.playbackPreparationModel) }
    : {}),
  ...(readConfigValue(patch.sceneModel) ? { sceneModel: readConfigValue(patch.sceneModel) } : {}),
  ...(readConfigValue(patch.sceneIconModel)
    ? { sceneIconModel: readConfigValue(patch.sceneIconModel) }
    : {}),
  ...(isReasoningEffort(patch.progressReasoningEffort)
    ? { progressReasoningEffort: patch.progressReasoningEffort }
    : {}),
  ...(isReasoningEffort(patch.playbackPreparationReasoningEffort)
    ? { playbackPreparationReasoningEffort: patch.playbackPreparationReasoningEffort }
    : {}),
  ...(isReasoningEffort(patch.sceneReasoningEffort)
    ? { sceneReasoningEffort: patch.sceneReasoningEffort }
    : {}),
  ...(isReasoningEffort(patch.sceneIconReasoningEffort)
    ? { sceneIconReasoningEffort: patch.sceneIconReasoningEffort }
    : {}),
  ...(readConfigValue(patch.researchModel)
    ? { researchModel: readConfigValue(patch.researchModel) }
    : {}),
  ...(isReasoningEffort(patch.researchReasoningEffort)
    ? { researchReasoningEffort: patch.researchReasoningEffort }
    : {}),
  ...(readConfigValue(patch.ttsModel) ? { ttsModel: readConfigValue(patch.ttsModel) } : {}),
  ...(readConfigValue(patch.ttsVoice) ? { ttsVoice: readConfigValue(patch.ttsVoice) } : {}),
  updatedAt: new Date().toISOString(),
});

export const patchGlobalModelConfig = (patch: GlobalModelConfigPatch): GlobalModelConfig => {
  activeModelConfig = buildPatchedGlobalModelConfig(activeModelConfig, patch);
  modelConfigWriteRevision += 1;
  return activeModelConfig;
};

const isPersistentModelConfigEnabled = (): boolean =>
  Boolean(process.env.SUPABASE_URL?.trim()) &&
  Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY?.trim());

const getSupabaseRestConfig = () => ({
  serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || '',
  supabaseUrl: (process.env.SUPABASE_URL?.trim() || '').replace(/\/$/, ''),
});

const buildPersistedModelConfig = (config: GlobalModelConfig): PersistedModelConfigRow => ({
  id: 'global',
  ai_provider: config.aiProvider,
  ai_provider_overrides: config.aiProviderOverrides || {},
  artifact_model: config.artifactModel,
  artifact_interactive_model: config.artifactInteractiveModel,
  artifact_interactive_reasoning_effort: config.artifactInteractiveReasoningEffort,
  artifact_reasoning_effort: config.artifactReasoningEffort,
  artifact_visual_review_max_rounds: config.artifactVisualReviewMaxRounds,
  artifact_visual_review_enabled: config.artifactVisualReviewEnabled,
  assessment_model: config.assessmentModel,
  assessment_reasoning_effort: config.assessmentReasoningEffort,
  codex_assessment_model: config.codexAssessmentModel,
  codex_artifact_model: config.codexArtifactModel,
  codex_artifact_interactive_model: config.codexArtifactInteractiveModel,
  codex_context_model: config.codexContextModel,
  codex_course_model: config.codexCourseModel,
  codex_fast_model_slots: config.codexFastModelSlots,
  codex_lesson_model: config.codexLessonModel,
  codex_progress_model: config.codexProgressModel,
  codex_playback_preparation_model: config.codexPlaybackPreparationModel,
  codex_scene_model: config.codexSceneModel,
  codex_scene_icon_model: config.codexSceneIconModel,
  codex_research_model: config.codexResearchModel,
  context_model: config.contextModel,
  context_reasoning_effort: config.contextReasoningEffort,
  course_model: config.courseModel,
  course_reasoning_effort: config.courseReasoningEffort,
  image_model: config.imageModel,
  embedding_model: config.embeddingModel,
  lesson_model: config.lessonModel,
  lesson_reasoning_effort: config.lessonReasoningEffort,
  progress_model: config.progressModel,
  playback_preparation_model: config.playbackPreparationModel,
  scene_model: config.sceneModel,
  scene_icon_model: config.sceneIconModel,
  progress_reasoning_effort: config.progressReasoningEffort,
  playback_preparation_reasoning_effort: config.playbackPreparationReasoningEffort,
  scene_reasoning_effort: config.sceneReasoningEffort,
  scene_icon_reasoning_effort: config.sceneIconReasoningEffort,
  research_model: config.researchModel,
  research_reasoning_effort: config.researchReasoningEffort,
  tts_model: config.ttsModel,
  tts_voice: config.ttsVoice,
  updated_at: config.updatedAt,
});

const readPersistedModelConfig = (row: PersistedModelConfigRow): GlobalModelConfig => {
  const persistedTtsModel = readConfigValue(row.tts_model);
  const usesUnavailableTtsModel = Boolean(
    persistedTtsModel && UNAVAILABLE_TTS_MODELS.has(persistedTtsModel)
  );

  return {
    aiProvider: isAiProvider(row.ai_provider) ? row.ai_provider : activeModelConfig.aiProvider,
    aiProviderOverrides: readModelProviderOverrides(row.ai_provider_overrides),
    artifactModel: readConfigValue(row.artifact_model) || activeModelConfig.artifactModel,
    artifactInteractiveModel:
      readConfigValue(row.artifact_interactive_model) || activeModelConfig.artifactInteractiveModel,
    artifactInteractiveReasoningEffort: readReasoningEffort(
      row.artifact_interactive_reasoning_effort,
      activeModelConfig.artifactInteractiveReasoningEffort
    ),
    artifactReasoningEffort: readReasoningEffort(
      row.artifact_reasoning_effort,
      activeModelConfig.artifactReasoningEffort
    ),
    artifactVisualReviewEnabled:
      typeof row.artifact_visual_review_enabled === 'boolean'
        ? row.artifact_visual_review_enabled
        : activeModelConfig.artifactVisualReviewEnabled,
    artifactVisualReviewMaxRounds:
      Number.isInteger(row.artifact_visual_review_max_rounds) &&
      Number(row.artifact_visual_review_max_rounds) >= 1 &&
      Number(row.artifact_visual_review_max_rounds) <= 4
        ? Number(row.artifact_visual_review_max_rounds)
        : activeModelConfig.artifactVisualReviewMaxRounds,
    assessmentModel: readConfigValue(row.assessment_model) || activeModelConfig.assessmentModel,
    assessmentReasoningEffort: readReasoningEffort(
      row.assessment_reasoning_effort,
      activeModelConfig.assessmentReasoningEffort
    ),
    codexAssessmentModel:
      readConfigValue(row.codex_assessment_model) || activeModelConfig.codexAssessmentModel,
    codexArtifactModel:
      readConfigValue(row.codex_artifact_model) || activeModelConfig.codexArtifactModel,
    codexArtifactInteractiveModel:
      readConfigValue(row.codex_artifact_interactive_model) ||
      activeModelConfig.codexArtifactInteractiveModel,
    codexContextModel:
      readConfigValue(row.codex_context_model) || activeModelConfig.codexContextModel,
    codexCourseModel: readConfigValue(row.codex_course_model) || activeModelConfig.codexCourseModel,
    codexFastModelSlots: readFastModelSlots(
      row.codex_fast_model_slots,
      activeModelConfig.codexFastModelSlots
    ),
    codexLessonModel: readConfigValue(row.codex_lesson_model) || activeModelConfig.codexLessonModel,
    codexProgressModel:
      readConfigValue(row.codex_progress_model) || activeModelConfig.codexProgressModel,
    codexPlaybackPreparationModel:
      readConfigValue(row.codex_playback_preparation_model) ||
      activeModelConfig.codexPlaybackPreparationModel,
    codexSceneModel: readConfigValue(row.codex_scene_model) || activeModelConfig.codexSceneModel,
    codexSceneIconModel:
      readConfigValue(row.codex_scene_icon_model) || activeModelConfig.codexSceneIconModel,
    codexResearchModel:
      readConfigValue(row.codex_research_model) || activeModelConfig.codexResearchModel,
    contextModel: readConfigValue(row.context_model) || activeModelConfig.contextModel,
    contextReasoningEffort: readReasoningEffort(
      row.context_reasoning_effort,
      activeModelConfig.contextReasoningEffort
    ),
    courseModel: readConfigValue(row.course_model) || activeModelConfig.courseModel,
    courseReasoningEffort: readReasoningEffort(
      row.course_reasoning_effort,
      activeModelConfig.courseReasoningEffort
    ),
    imageModel: readConfigValue(row.image_model) || activeModelConfig.imageModel,
    embeddingModel: readConfigValue(row.embedding_model) || activeModelConfig.embeddingModel,
    lessonModel: readConfigValue(row.lesson_model) || activeModelConfig.lessonModel,
    lessonReasoningEffort: readReasoningEffort(
      row.lesson_reasoning_effort,
      activeModelConfig.lessonReasoningEffort
    ),
    progressModel: readConfigValue(row.progress_model) || activeModelConfig.progressModel,
    playbackPreparationModel:
      readConfigValue(row.playback_preparation_model) || activeModelConfig.playbackPreparationModel,
    sceneModel: readConfigValue(row.scene_model) || activeModelConfig.sceneModel,
    sceneIconModel: readConfigValue(row.scene_icon_model) || activeModelConfig.sceneIconModel,
    progressReasoningEffort: readReasoningEffort(
      row.progress_reasoning_effort,
      activeModelConfig.progressReasoningEffort
    ),
    playbackPreparationReasoningEffort: readReasoningEffort(
      row.playback_preparation_reasoning_effort,
      activeModelConfig.playbackPreparationReasoningEffort
    ),
    sceneReasoningEffort: readReasoningEffort(
      row.scene_reasoning_effort,
      activeModelConfig.sceneReasoningEffort
    ),
    sceneIconReasoningEffort: readReasoningEffort(
      row.scene_icon_reasoning_effort,
      activeModelConfig.sceneIconReasoningEffort
    ),
    researchModel: readConfigValue(row.research_model) || activeModelConfig.researchModel,
    researchReasoningEffort: readReasoningEffort(
      row.research_reasoning_effort,
      activeModelConfig.researchReasoningEffort
    ),
    ttsModel: usesUnavailableTtsModel
      ? DEFAULT_TTS_MODEL
      : persistedTtsModel || activeModelConfig.ttsModel,
    ttsVoice: usesUnavailableTtsModel
      ? DEFAULT_TTS_VOICE
      : readConfigValue(row.tts_voice) || activeModelConfig.ttsVoice,
    updatedAt: readConfigValue(row.updated_at) || activeModelConfig.updatedAt,
  };
};

export const loadPersistedGlobalModelConfig = async (): Promise<GlobalModelConfig> => {
  if (!isPersistentModelConfigEnabled()) {
    return activeModelConfig;
  }

  const { serviceRoleKey, supabaseUrl } = getSupabaseRestConfig();
  const readRevision = modelConfigWriteRevision;
  const response = await fetch(`${supabaseUrl}/rest/v1/model_config?id=eq.global&limit=1`, {
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to load persisted model config: ${response.status}`);
  }

  const rows = (await response.json()) as PersistedModelConfigRow[];
  // A read started before a successful save must not re-activate the older settings.
  if (rows[0] && readRevision === modelConfigWriteRevision) {
    const profiles =
      rows[0].model_profiles == null
        ? undefined
        : ModelProfilesSchema.parse(rows[0].model_profiles);
    activeModelConfig = readPersistedModelConfig(rows[0]);
    savedModelProfiles = profiles;
  }

  return activeModelConfig;
};

export const loadModelProfiles = async () => {
  const config = await loadPersistedGlobalModelConfig();
  return {
    ...(savedModelProfiles ?? migrateFlatModelConfig(config)),
    updatedAt: config.updatedAt,
    legacyRouting: { provider: config.aiProvider, overrides: config.aiProviderOverrides ?? {} },
  };
};

export const saveModelProfiles = async (profiles: ModelProfiles, expectedUpdatedAt: string) => {
  if (activeModelConfig.updatedAt !== expectedUpdatedAt)
    throw new Error('I profili sono cambiati. Ricarica la pagina.');
  let updatedAt = new Date(Math.max(Date.now(), Date.parse(expectedUpdatedAt) + 1)).toISOString();
  if (isPersistentModelConfigEnabled()) {
    const { serviceRoleKey, supabaseUrl } = getSupabaseRestConfig();
    const query = new URLSearchParams({ id: 'eq.global', updated_at: `eq.${expectedUpdatedAt}` });
    const response = await fetch(`${supabaseUrl}/rest/v1/model_config?${query}`, {
      method: 'PATCH',
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      },
      body: JSON.stringify({ model_profiles: profiles, updated_at: updatedAt }),
    });
    if (!response.ok) throw new Error(`Failed to persist model profiles: ${response.status}`);
    const rows: unknown = await response.json();
    if (!Array.isArray(rows) || rows.length !== 1)
      throw new Error('I profili sono cambiati. Ricarica la pagina.');
    // Keep the storage timestamp verbatim. Postgres may use microsecond precision.
    updatedAt = readConfigValue(rows[0]?.updated_at) ?? updatedAt;
  }
  savedModelProfiles = profiles;
  activeModelConfig = { ...activeModelConfig, updatedAt };
  modelConfigWriteRevision += 1;
  persistedModelConfig = activeModelConfig;
  return { ...profiles, updatedAt };
};

const syncDefaultProfileFromFlatPatch = (
  profiles: ModelProfiles | undefined,
  config: GlobalModelConfig,
  patch: GlobalModelConfigPatch
): ModelProfiles | undefined => {
  if (!profiles) return undefined;
  const [migrated] = migrateFlatModelConfig(config).profiles;
  if (!migrated) return profiles;
  const globalProviderChanged =
    patch.aiProvider !== undefined ||
    patch.aiProviderOverrides !== undefined ||
    patch.codexFastModelSlots !== undefined;
  const slotChanged = (slot: TextModelSlot) =>
    globalProviderChanged ||
    patch[PROVIDER_MODEL_FIELDS[migrated.text[slot].provider][slot]] !== undefined ||
    patch[REASONING_EFFORT_FIELDS[slot]] !== undefined;
  const imageModelField = migrated.image.provider === 'codex' ? 'codexArtifactModel' : 'imageModel';
  const imageChanged =
    patch[imageModelField] !== undefined ||
    patch.aiProvider !== undefined ||
    patch.aiProviderOverrides !== undefined;
  return {
    ...profiles,
    profiles: profiles.profiles.map(profile => {
      if (profile.id !== profiles.defaultProfileId) return profile;
      const nextText = Object.fromEntries(
        PROFILE_TEXT_SLOTS.map(slot => [
          slot,
          slotChanged(slot) ? migrated.text[slot] : profile.text[slot],
        ])
      ) as ModelProfile['text'];
      return {
        ...profile,
        text: nextText,
        lesson: slotChanged('lesson') ? migrated.lesson : profile.lesson,
        image: imageChanged ? migrated.image : profile.image,
        embedding: patch.embeddingModel !== undefined ? migrated.embedding : profile.embedding,
        tts: patch.ttsModel !== undefined ? migrated.tts : profile.tts,
        voice: patch.ttsVoice !== undefined ? migrated.voice : profile.voice,
        visualReview: {
          enabled:
            patch.artifactVisualReviewEnabled !== undefined
              ? migrated.visualReview.enabled
              : profile.visualReview.enabled,
          maxRounds:
            patch.artifactVisualReviewMaxRounds !== undefined
              ? migrated.visualReview.maxRounds
              : profile.visualReview.maxRounds,
        },
      };
    }),
  };
};

const readConditionalUpdatedAt = async (response: Response, fallback: string): Promise<string> => {
  let rows: unknown;
  try {
    rows = await response.json();
  } catch {
    return fallback;
  }
  if (!Array.isArray(rows)) return fallback;
  if (rows.length !== 1) throw new Error('I profili sono cambiati. Ricarica la pagina.');
  return readConfigValue(rows[0]?.updated_at) ?? fallback;
};

export const patchAndPersistGlobalModelConfig = async (
  patch: GlobalModelConfigPatch
): Promise<GlobalModelConfig> => {
  if (!isPersistentModelConfigEnabled()) {
    const config = buildPatchedGlobalModelConfig(activeModelConfig, patch);
    activeModelConfig = config;
    savedModelProfiles = syncDefaultProfileFromFlatPatch(savedModelProfiles, config, patch);
    modelConfigWriteRevision += 1;
    persistedModelConfig = null;
    return config;
  }

  const persistedConfig = await loadPersistedGlobalModelConfig();
  const config = buildPatchedGlobalModelConfig(persistedConfig, patch);
  const nextProfiles = syncDefaultProfileFromFlatPatch(savedModelProfiles, config, patch);
  const { serviceRoleKey, supabaseUrl } = getSupabaseRestConfig();
  const url = nextProfiles
    ? `${supabaseUrl}/rest/v1/model_config?id=eq.global&updated_at=eq.${encodeURIComponent(persistedConfig.updatedAt)}`
    : `${supabaseUrl}/rest/v1/model_config?on_conflict=id`;
  const response = await fetch(url, {
    method: nextProfiles ? 'PATCH' : 'POST',
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json',
      Prefer: nextProfiles
        ? 'return=representation'
        : 'resolution=merge-duplicates,return=representation',
    },
    body: JSON.stringify({
      ...buildPersistedModelConfig(config),
      ...(nextProfiles ? { model_profiles: nextProfiles } : {}),
    }),
  });

  if (!response.ok) {
    throw new Error(`Failed to persist model config: ${response.status}`);
  }
  const writeRevision = ++modelConfigWriteRevision;
  if (nextProfiles) {
    config.updatedAt = await readConditionalUpdatedAt(response, config.updatedAt);
  }

  if (writeRevision === modelConfigWriteRevision) {
    activeModelConfig = config;
    if (nextProfiles) savedModelProfiles = nextProfiles;
    persistedModelConfig = config;
  }
  return config;
};

export const resetModelConfigForTesting = (): void => {
  activeModelConfig = {
    ...DEFAULT_MODEL_CONFIG,
    updatedAt: new Date(0).toISOString(),
  };
  persistedModelConfig = null;
  savedModelProfiles = undefined;
  modelConfigWriteRevision += 1;
};
