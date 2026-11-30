import { motionTargets, type PlaybackMotionEvent } from '@shared/playback/lessonPlayback';
import {
  isGridLessonScene,
  type LessonScene,
  type LessonSceneType,
} from '@shared/playback/lessonScene';
import * as z from 'zod';
import type { GlobalModelConfig } from '../../config/modelConfig.js';
import type { LessonSourceProvenance } from '../lesson-generation/lessonPrimarySourceContext.js';
import { generateStructuredOutput } from '../providers/structuredGeneration.js';
import { isInvalidLessonVisualStructuredOutput } from '../visuals/lessonGenerationVisuals.js';
import { PLAYBACK_MOTION_SYSTEM_PROMPT } from './playbackMotionPrompt.js';

// Same attempt count as scene generation in workflowRuntimeComposition and scene icon choice.
export const MAX_PLAYBACK_PREPARATION_ATTEMPTS = 3;
const MAX_MOTION_EVENTS = 24; // Inherited from the lab's validateMotion contract.
const REVEAL_SCENE_TYPES: ReadonlySet<LessonSceneType> = new Set([
  'checklist',
  'steps',
  'hypothesis',
  'timeline',
]);
const LIST_SCENE_TYPES: ReadonlySet<LessonSceneType> = new Set([
  'checklist',
  'steps',
  'hypothesis',
  'timeline',
]);

const canReveal = (scene: LessonScene): boolean =>
  isGridLessonScene(scene) || REVEAL_SCENE_TYPES.has(scene.type);

const MotionEventsSchema = z
  .array(
    z.strictObject({
      effect: z.enum(['focus', 'reveal']),
      targets: z.array(z.string()).min(1),
      quote: z.string().min(1),
    })
  )
  .max(MAX_MOTION_EVENTS);
const MotionResponseSchema = z.strictObject({
  plans: z
    .array(
      z.strictObject({
        chunk: z.literal(0),
        events: MotionEventsSchema,
        reason: z.string(),
      })
    )
    .length(1),
});
const { $schema: _dialect, ...MOTION_OUTPUT_SCHEMA } = z.toJSONSchema(MotionResponseSchema);

const validateEvent = (
  event: PlaybackMotionEvent,
  scene: LessonScene,
  targets: ReadonlySet<string>,
  speech: string
): void => {
  if (!event.quote.trim()) throw new Error('Motion requires a non-whitespace source anchor');
  if (event.targets.some(id => !targets.has(id))) throw new Error('Unknown motion target');
  const offset = speech.indexOf(event.quote);
  if (offset < 0 || speech.includes(event.quote, offset + 1)) {
    throw new Error('Motion requires an exact, unique source anchor');
  }
  if (new Set(event.targets).size !== event.targets.length) {
    throw new Error('Duplicate motion target');
  }
  if (event.effect === 'reveal') {
    if (!canReveal(scene)) {
      throw new Error(
        'Reveal is reserved for lists and articulated parts; compact definitions and comparisons stay visible'
      );
    }
    if (event.targets.length !== 1) throw new Error('Each appearance selects one element');
    return;
  }
  if (targets.size < 2) throw new Error('Focus requires a meaningful selection');
  if (LIST_SCENE_TYPES.has(scene.type)) throw new Error('Lists use progressive appearance');
};

/** Lab validation without simulated timings; quotes are anchored in the original block speech. */
export const validatePlaybackMotion = (
  events: readonly PlaybackMotionEvent[],
  scene: LessonScene,
  speech: string
): readonly PlaybackMotionEvent[] => {
  if (!MotionEventsSchema.safeParse(events).success) throw new Error('Invalid motion plan');
  const targets = new Set(motionTargets(scene).map(target => target.id));
  for (const event of events) validateEvent(event, scene, targets, speech);
  const focused = new Set(
    events.filter(event => event.effect === 'focus').flatMap(event => event.targets)
  );
  if (focused.size && focused.size !== targets.size) {
    throw new Error(
      'Focus must cover every target, individually or together, or be omitted entirely'
    );
  }
  const reveals = events.filter(event => event.effect === 'reveal');
  if (
    reveals.length &&
    (reveals.length !== events.length ||
      new Set(reveals.flatMap(event => event.targets)).size !== targets.size ||
      reveals.length !== targets.size)
  ) {
    throw new Error('Progressive appearance must cover each target once');
  }
  // The lab sorts by anchorTime before validation; the player will derive those times later.
  const ordered = [...events].sort(
    (left, right) => speech.indexOf(left.quote) - speech.indexOf(right.quote)
  );
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    if (
      speech.indexOf(ordered[index].quote) <
      speech.indexOf(previous.quote) + previous.quote.length
    ) {
      throw new Error('Motion source anchors must not overlap');
    }
  }
  return ordered;
};

/** Converts schema and motion-contract failures into feedback for the next model attempt. */
const parseMotionResponse = (
  response: unknown,
  scene: LessonScene,
  speech: string
): { events: readonly PlaybackMotionEvent[] } | { problem: string } => {
  const parsed = MotionResponseSchema.safeParse(response);
  if (!parsed.success) {
    return {
      problem: JSON.stringify(parsed.error.issues.map(({ code, path }) => ({ code, path }))),
    };
  }
  try {
    return { events: validatePlaybackMotion(parsed.data.plans[0].events, scene, speech) };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { problem: error.message };
  }
};

/** Plans one scene's motion, retrying only malformed or invalid model output. */
export const planPlaybackMotion = async ({
  scene,
  speech,
  config,
  signal,
  sourceProvenance,
}: {
  readonly scene: LessonScene;
  readonly speech: string;
  readonly config: GlobalModelConfig;
  readonly signal: AbortSignal;
  readonly sourceProvenance?: LessonSourceProvenance;
}): Promise<readonly PlaybackMotionEvent[]> => {
  signal.throwIfAborted();
  const targets = motionTargets(scene);
  // The lab keeps sequence scenes and scenes without targetable elements static.
  if (scene.type === 'sequence' || targets.length === 0) return [];
  // Focus needs a selection; a single element can still appear progressively in reveal forms.
  if (targets.length === 1 && !canReveal(scene)) return [];
  const request = JSON.stringify([
    {
      chunk: 0,
      type: scene.type,
      conceptLayout: scene.conceptLayout,
      title: scene.title,
      text: speech,
      targets,
      sourceProvenance,
    },
  ]);
  let feedback = '';
  let problem = '';
  for (let attempt = 0; attempt < MAX_PLAYBACK_PREPARATION_ATTEMPTS; attempt += 1) {
    signal.throwIfAborted();
    const response = await generateStructuredOutput<unknown>({
      config,
      output: { name: 'playback_motion', schema: MOTION_OUTPUT_SCHEMA },
      prompt: request + feedback,
      signal,
      slot: 'playbackPreparation',
      system:
        PLAYBACK_MOTION_SYSTEM_PROMPT +
        (targets.length === 1
          ? '\nUn solo bersaglio: focus non ammesso; usa reveal oppure events:[].'
          : ''),
    }).catch(error => {
      signal.throwIfAborted();
      if (!isInvalidLessonVisualStructuredOutput(error)) throw error;
      return null;
    });
    signal.throwIfAborted();
    const outcome = parseMotionResponse(response, scene, speech);
    if ('events' in outcome) return outcome.events;
    problem = outcome.problem;
    console.warn('[lesson-playback] Invalid motion plan.', {
      attempt: attempt + 1,
      sceneType: scene.type,
      problem,
    });
    feedback = `\nRisposta precedente: ${JSON.stringify(response)}\nCorreggi la risposta completa: ${problem}. Le liste checklist/steps/hypothesis/timeline ammettono SOLO reveal di tutte le voci una per volta oppure events:[]; un bersaglio per reveal; focus condiviso ammesso per concetti nominati insieme; quote univoca esatta.`;
  }
  console.warn('[lesson-playback] Motion validation failed; keeping the scene static.', {
    problem,
  });
  return [];
};
