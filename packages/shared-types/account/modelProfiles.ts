import * as z from 'zod';

export const ModelProviderSchema = z.enum(['openrouter', 'codex']);
export const ImageProviderSchema = z.enum([...ModelProviderSchema.options, 'openai']);
export const OPENAI_IMAGE_MODELS = ['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare'] as const;
const ModelReasoningSchema = z.enum(['none', 'minimal', 'low', 'medium', 'high']);
const openRouterModel = z
  .string()
  .trim()
  .regex(/^[\w.-]+\/[\w.:-]+$/);
const unqualifiedModel = z
  .string()
  .trim()
  .regex(/^[\w.-]+$/);

export const TextModelTargetSchema = z.discriminatedUnion('provider', [
  z.strictObject({
    provider: z.literal('openrouter'),
    model: openRouterModel,
    reasoningEffort: ModelReasoningSchema,
  }),
  z.strictObject({
    provider: z.literal('codex'),
    model: unqualifiedModel,
    reasoningEffort: z.enum(['low', 'medium', 'high']),
    serviceTier: z.literal('fast').optional(),
  }),
]);

const LessonNodeModelsSchema = z.strictObject({
  draftLesson: TextModelTargetSchema,
  reviewLesson: TextModelTargetSchema,
  learningAids: TextModelTargetSchema,
});

export const PROFILE_TEXT_SLOTS = [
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
] as const;

export const ImageTargetSchema = z.discriminatedUnion('provider', [
  z.strictObject({ provider: z.literal('openrouter'), model: openRouterModel }),
  z.strictObject({ provider: z.literal('codex'), model: unqualifiedModel }),
  z.strictObject({ provider: z.literal('openai'), model: unqualifiedModel }),
]);

const OpenRouterMediaTargetSchema = z.strictObject({
  provider: z.literal('openrouter'),
  model: openRouterModel,
});

export const MAX_ARTIFACT_REVIEW_ROUNDS = 4;
export const DEFAULT_MODEL_PROFILE_ID = 'default';
export const ModelProfileIdSchema = z.union([z.literal(DEFAULT_MODEL_PROFILE_ID), z.uuid()]);
const ModelProfileSchema = z.strictObject({
  id: ModelProfileIdSchema,
  name: z.string().trim().min(1),
  text: z.record(z.enum(PROFILE_TEXT_SLOTS), TextModelTargetSchema),
  lesson: LessonNodeModelsSchema,
  studioSelection: TextModelTargetSchema,
  image: ImageTargetSchema,
  embedding: OpenRouterMediaTargetSchema,
  tts: OpenRouterMediaTargetSchema,
  voice: z.string().trim().min(1),
  visualReview: z.strictObject({
    enabled: z.boolean(),
    maxRounds: z.int().min(1).max(MAX_ARTIFACT_REVIEW_ROUNDS),
  }),
});

export const ModelProfilesSchema = z
  .strictObject({
    profiles: z.array(ModelProfileSchema).min(1),
    defaultProfileId: ModelProfileIdSchema,
  })
  .superRefine(({ profiles, defaultProfileId }, context) => {
    const ids = new Set(profiles.map(profile => profile.id));
    const names = new Set(profiles.map(profile => profile.name.toLowerCase()));
    if (ids.size !== profiles.length || names.size !== profiles.length) {
      context.addIssue({
        code: 'custom',
        path: ['profiles'],
        message: 'Profile names and IDs must be unique.',
      });
    }
    if (!ids.has(defaultProfileId)) {
      context.addIssue({
        code: 'custom',
        path: ['defaultProfileId'],
        message: 'The default profile must exist.',
      });
    }
  });

export type TextModelTarget = z.infer<typeof TextModelTargetSchema>;
export type LessonNodeModels = z.infer<typeof LessonNodeModelsSchema>;
export type ModelProfile = z.infer<typeof ModelProfileSchema>;
export type ModelProfiles = z.infer<typeof ModelProfilesSchema>;

export interface ModelProfileCatalog {
  openrouter: { id: string; supportsReasoning: boolean }[];
  codex: {
    model: string;
    defaultReasoningEffort?: string;
    supportedReasoningEfforts: string[];
    supportsFast?: boolean;
  }[];
  image: { id: string }[];
  openaiImage: { id: string }[];
  embedding: { id: string }[];
  tts: { id: string }[];
  voices: string[];
}

export const profileProviderSummary = (profile: ModelProfile): 'codex' | 'openrouter' | 'mixed' => {
  const providers = new Set([
    ...Object.values(profile.text).map(target => target.provider),
    ...Object.values(profile.lesson).map(target => target.provider),
    profile.image.provider,
    profile.studioSelection.provider,
  ]);
  if (providers.size > 1) return 'mixed';
  return profile.lesson.draftLesson.provider;
};
