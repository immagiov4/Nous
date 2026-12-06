import * as z from 'zod';
import { isValidProjectAssetRef } from '../project/projectAsset';
import { ProjectAssetRefSchema } from '../project/projectAssetRefSchema';
import {
  type LessonPlayback,
  type LessonPlaybackBlock,
  resolvePlaybackNarration,
  validatePlaybackFencedCode,
  validatePlaybackSpokenMath,
} from './lessonPlayback';
import { isGridLessonScene, isLessonScene, LessonSceneSchema } from './lessonScene';
import { alignedWordTimes } from './playbackWordTiming';

export {
  HistoricalLessonSceneSchemas,
  LessonSceneAnimationShape,
  LessonSceneSchema,
} from './lessonScene';

export { ProjectAssetRefSchema };

export const PlaybackRangeSchema = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
});

export const PlaybackSpokenMathSchema = z.array(
  z.object({ formula: z.string().min(1), spoken: z.string().regex(/\S/u) })
);

export const PlaybackFencedCodeSchema = z.array(
  z.object({
    visualIndex: z.number().int().nonnegative(),
    kind: z.enum(['prose', 'code']),
    spoken: z.string(),
  })
);

const createPlaybackPreparedSchema = (
  sceneSchema = LessonSceneSchema,
  spokenMath = false,
  fencedCode = false,
  visualSections = false,
  textOnlyVisuals = false
) => {
  const schema = z.object({
    sections: z
      .array(
        z.object({
          range: PlaybackRangeSchema,
          items: z.array(PlaybackRangeSchema).optional(),
          scene: sceneSchema,
        })
      )
      .optional(),
    fencedCode: PlaybackFencedCodeSchema.optional(),
    spokenMath: PlaybackSpokenMathSchema.optional(),
    scene: sceneSchema.optional(),
    motion: z.array(
      z.object({
        effect: z.enum(['focus', 'reveal']),
        targets: z.array(z.string()),
        quote: z.string().min(1),
      })
    ),
  });
  const withTextOnly = schema.extend({
    textOnlyRanges: z.array(PlaybackRangeSchema).min(1).optional(),
  });
  if (visualSections) return (textOnlyVisuals ? withTextOnly : schema) as typeof withTextOnly;
  // Construct frozen shapes directly: Zod's omit adds fingerprinted checks metadata.
  if (!spokenMath)
    return z.object({
      scene: schema.shape.scene,
      motion: schema.shape.motion,
    }) as typeof withTextOnly;
  return fencedCode
    ? (z.object({
        fencedCode: schema.shape.fencedCode,
        spokenMath: schema.shape.spokenMath,
        scene: schema.shape.scene,
        motion: schema.shape.motion,
      }) as typeof withTextOnly)
    : (z.object({
        spokenMath: schema.shape.spokenMath,
        scene: schema.shape.scene,
        motion: schema.shape.motion,
      }) as typeof withTextOnly);
};

export const PlaybackPreparedSchema = createPlaybackPreparedSchema(
  LessonSceneSchema,
  true,
  true,
  true,
  true
);

const LegacyPlaybackAudioSchema = z.object({
  model: z.string().min(1),
  voice: z.string().min(1),
  asset: ProjectAssetRefSchema,
  durationSeconds: z.number().positive(),
});

const WordOnsetsSchema = z.object({
  status: z.literal('aligned'),
  onsets: z.array(z.number().nonnegative()),
});
const FailedWordAlignmentSchema = z.object({ status: z.literal('failed') });
export const LegacyPlaybackWordAlignmentSchema = z.discriminatedUnion('status', [
  WordOnsetsSchema,
  FailedWordAlignmentSchema,
]);
export const PlaybackWordAlignmentSchema = z.discriminatedUnion('status', [
  WordOnsetsSchema.extend({ ends: z.array(z.number().nonnegative()).optional() }),
  FailedWordAlignmentSchema,
]);
export const PlaybackAudioOnsetsSchema = LegacyPlaybackAudioSchema.extend({
  wordAlignment: LegacyPlaybackWordAlignmentSchema.optional(),
});
const PlaybackAudioSchema = PlaybackAudioOnsetsSchema.extend({
  wordAlignment: PlaybackWordAlignmentSchema.optional(),
});

const evaluatedBankSignature = z
  .string()
  .regex(/^[a-f0-9]{64}$/u)
  .optional();

export const createLessonPlaybackBlockSchema = (
  sceneSchema = LessonSceneSchema,
  spokenMath = false,
  fencedCode = false,
  legacyVisuals = false,
  wordAlignment: boolean | 'word-ends' = false,
  visualSections = false,
  textOnlyVisuals = false,
  bankSignature = false
) => {
  const spanSchema = z.object({
    fencedCode: z
      .object({ visualIndex: z.number().int().nonnegative(), markdown: z.string() })
      .optional(),
    math: z.string().min(1).optional(),
    speech: PlaybackRangeSchema,
    sourceBlockIndex: z.number().int().nonnegative(),
    source: PlaybackRangeSchema,
  });
  const mathSpanSchema = fencedCode
    ? spanSchema
    : (z.object({
        math: spanSchema.shape.math,
        speech: spanSchema.shape.speech,
        sourceBlockIndex: spanSchema.shape.sourceBlockIndex,
        source: spanSchema.shape.source,
      }) as typeof spanSchema);
  const legacyAudioSchema = wordAlignment ? PlaybackAudioOnsetsSchema : LegacyPlaybackAudioSchema;
  const audioSchema = wordAlignment === 'word-ends' ? PlaybackAudioSchema : legacyAudioSchema;
  const prepared = createPlaybackPreparedSchema(
    sceneSchema,
    spokenMath,
    fencedCode,
    visualSections,
    textOnlyVisuals
  );
  const bankPrepared = prepared.extend({ evaluatedBankSignature });
  return z.object({
    id: z.string().min(1),
    heading: z.string(),
    speech: z.string(),
    spans: z.array(
      spokenMath
        ? mathSpanSchema
        : (z.object({
            speech: spanSchema.shape.speech,
            sourceBlockIndex: spanSchema.shape.sourceBlockIndex,
            source: spanSchema.shape.source,
          }) as typeof spanSchema)
    ),
    visuals: z.array(
      z.union([
        z.object({ kind: z.literal('markdown'), markdown: z.string() }),
        z.object({ kind: z.literal('generated-visual'), visualId: z.string().min(1) }),
        z.object({ kind: z.literal('scene'), scene: sceneSchema }),
        ...(legacyVisuals ? [z.object({ kind: z.literal('mermaid'), code: z.string() })] : []),
      ])
    ),
    prepared: (bankSignature ? bankPrepared : (prepared as typeof bankPrepared)).optional(),
    audio: z.array(audioSchema),
  });
};

export const LessonPlaybackBlockSchema = createLessonPlaybackBlockSchema(
  LessonSceneSchema,
  true,
  true,
  true,
  'word-ends',
  true,
  true,
  true
);

const LessonPlaybackSchema = z.object({
  version: z.literal(1),
  lessonKey: z.string().length(64),
  blocks: z.array(LessonPlaybackBlockSchema),
});

const validVisualSections = (block: LessonPlaybackBlock): boolean => {
  const sections = block.prepared?.sections;
  const textOnly = block.prepared?.textOnlyRanges ?? [];
  if (!sections?.length && !textOnly.length) return true;
  const length = resolvePlaybackNarration(block).speech.length;
  const ranges = [...(sections ?? []).map(section => section.range), ...textOnly].sort(
    (left, right) => left.start - right.start
  );
  if (
    textOnly.length &&
    ranges.some(
      (range, i) =>
        range.start >= range.end || range.end > length || (i > 0 && ranges[i - 1].end > range.start)
    )
  )
    return false;
  if (!sections?.length)
    return (
      textOnly.length === 1 &&
      textOnly[0].start === 0 &&
      textOnly[0].end === length &&
      !block.prepared?.scene
    );
  return sections.every(
    ({ range, items, scene }) =>
      isLessonScene(scene) &&
      range.start < range.end &&
      range.end <= length &&
      (!items ||
        (isGridLessonScene(scene) &&
          scene.items.length === items.length &&
          items.every(
            (item, index) =>
              item.start >= range.start &&
              item.end <= range.end &&
              item.start < item.end &&
              (index === 0 || item.start >= items[index - 1].end)
          )))
  );
};

function hasInvalidWordEnds(block: LessonPlaybackBlock): boolean {
  let speech: string | undefined;
  return block.audio.some(({ durationSeconds, wordAlignment }) => {
    if (wordAlignment?.status !== 'aligned' || !wordAlignment.ends) return false;
    speech ??= resolvePlaybackNarration(block).speech;
    return !alignedWordTimes(speech, durationSeconds, wordAlignment);
  });
}

/** Validate imported project data without adding custom checks to durable workflow schemas. */
export const isValidLessonPlayback = (value: unknown): value is LessonPlayback => {
  const parsed = LessonPlaybackSchema.safeParse(value);
  if (!parsed.success) return false;
  try {
    for (const block of parsed.data.blocks) {
      if (block.prepared?.fencedCode) validatePlaybackFencedCode(block, block.prepared.fencedCode);
      if (block.prepared?.spokenMath) validatePlaybackSpokenMath(block, block.prepared.spokenMath);
      if (hasInvalidWordEnds(block)) return false;
    }
  } catch {
    return false;
  }
  return parsed.data.blocks.every(
    block =>
      block.spans.every(
        span => span.speech.end >= span.speech.start && span.source.end >= span.source.start
      ) &&
      block.audio.every(
        audio => isValidProjectAssetRef(audio.asset) && audio.asset.mediaType === 'audio/mpeg'
      ) &&
      (!block.prepared?.scene || isLessonScene(block.prepared.scene)) &&
      validVisualSections(block) &&
      block.visuals.every(visual => visual.kind !== 'scene' || isLessonScene(visual.scene))
  );
};

export const LessonPlaybackResponseSchema = LessonPlaybackSchema.omit({ version: true });
const RecordedPlaybackResultSchema = z.object({
  block: LessonPlaybackBlockSchema,
  voice: z.string().min(1),
  model: z.string().min(1),
});
export const PrepareLessonPlaybackResponseSchema = z.union([
  RecordedPlaybackResultSchema,
  z.object({
    runId: z.string().min(1),
    blockId: z.string().min(1),
    voice: z.string().min(1),
    created: z.boolean().optional(),
    audioCheckpoint: z.literal(true).optional(),
    recorded: RecordedPlaybackResultSchema.optional(),
    visualOnly: z.boolean().optional(),
  }),
]);
