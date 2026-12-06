import { createHash } from 'node:crypto';
import { MAX_VISUAL_LESSON_CHARS } from '@shared/lesson/lessonGenerationPolicy';
import { usesBankGraphSpec } from '@shared/lessonStudios/graphSpec';
import {
  getPlaybackFormulaMarkdown,
  getPlaybackFormulaSources,
  getPlaybackPassageContext,
  type LessonPlaybackBlock,
  motionTargets,
  type PlaybackAudio,
  type PlaybackContentBlock,
  type PlaybackMotionEvent,
  resolvePlaybackNarration,
} from '@shared/playback/lessonPlayback';
import {
  LessonSceneSchema,
  PlaybackAudioOnsetsSchema,
  PlaybackPreparedSchema,
} from '@shared/playback/lessonPlaybackSchema';
import {
  isAnimatedLessonScene,
  isGridLessonScene,
  isRetiredLessonScene,
  LESSON_SCENE_TYPES,
  type LessonScene,
  type LessonSceneRelationKind,
  type LessonSceneType,
} from '@shared/playback/lessonScene';
import {
  hasPreparedVisualSections,
  type PlaybackVisualSection,
  playbackVisualSections,
} from '@shared/playback/playbackVisualSections';
import type { ProjectAssetRef, ProjectLessonVisual } from '@shared/project/projectAsset';
import { type FormulaSpotlightData, formulaSpotlightCovers } from '@shared/text/formulaSpotlight';
import * as z from 'zod';
import type { GlobalModelConfig } from '../../config/modelConfig.js';
import {
  toWorkflowErrorDiagnostic,
  type WorkflowErrorDiagnostic,
} from '../../workflows/diagnostics/workflowErrorDiagnostics.js';
import type { WorkflowSubstageDiagnostics } from '../../workflows/diagnostics/workflowSubstageDiagnostics.js';
import { failPermanently } from '../../workflows/runtime/retryPolicy.js';
import type { WorkflowProviderEffectExecutor } from '../../workflows/shared/types.js';
import type { LessonSourceProvenance } from '../lesson-generation/lessonPrimarySourceContext.js';
import {
  type GenerateLessonSceneInput,
  generateLessonScene,
} from '../lessonScenes/lessonSceneGeneration.js';
import { normalizeSpeechText, prepareSpeech } from '../speech/speechPreparation.js';
import { resolveLessonVisualModelConfig } from '../visuals/lessonVisualModelConfig.js';
import { resolvePlaybackAnimationCues } from './playbackAnimationCues.js';
import {
  type PreparedPlaybackAudio,
  preparePlaybackAudio,
  validatePlaybackText,
} from './playbackAudio.js';
import { MAX_PLAYBACK_PREPARATION_ATTEMPTS, planPlaybackMotion } from './playbackMotion.js';

interface PrepareLessonPlaybackBlockInput {
  readonly diagnostics?: WorkflowSubstageDiagnostics;
  readonly userId: string;
  readonly synchronizeAnimations?: boolean;
  readonly supportsVisualSections?: boolean;
  readonly supportsSpokenMath?: boolean;
  readonly supportsFencedCode?: boolean;
  readonly supportsUnlinkedFormulaSymbols?: boolean;
  readonly supportsTextOnlyVisuals?: boolean;
  readonly allowedSceneRelationKinds?: readonly LessonSceneRelationKind[];
  readonly supportsConceptLayout?: boolean;
  readonly allowedGeometryStudios?: GenerateLessonSceneInput['allowedGeometryStudios'];
  readonly supportsBankGraphForms?: boolean;
  readonly studioLanguage?: string;
  readonly stageStudioImage?: GenerateLessonSceneInput['stageStudioImage'];
  readonly supportsStaticImageAnnotations?: boolean;
  readonly stageAudio?: (
    audio: Pick<PreparedPlaybackAudio, 'bytes' | 'mediaType'>
  ) => Promise<ProjectAssetRef>;
  readonly useOrderedSceneSelection?: boolean;
  readonly useClosedLoopSelection?: boolean;
  readonly stackStageLimit?: number;
  readonly requireWhiteboardValue?: boolean;
  readonly simpleDiagramsOnly?: boolean;
  readonly bankFallbackForPassage?: (speech: string) => 'none' | 'simple_diagram' | undefined;
  readonly resolveBankScene?: (narration: string) => Promise<LessonScene | undefined>;
  readonly isBankUnavailable?: () => boolean;
  readonly onBankUnavailable?: () => void;
  readonly allowedSceneTypes?: readonly LessonSceneType[];
  readonly providerEffect?: WorkflowProviderEffectExecutor;
  readonly ttsModel?: string;
  readonly block: LessonPlaybackBlock;
  readonly lesson: {
    readonly title: string;
    readonly description?: string;
    readonly sourceProvenance?: LessonSourceProvenance;
    readonly sources?: readonly PlaybackContentBlock[];
    readonly generatedVisuals?: readonly ProjectLessonVisual[];
  };
  readonly voice: string;
  readonly config: GlobalModelConfig;
  readonly signal: AbortSignal;
}

export interface PreparedLessonPlaybackBlock {
  readonly prepared: NonNullable<LessonPlaybackBlock['prepared']>;
  readonly audio: PreparedPlaybackAudio | PlaybackAudio;
}

// A generated annotation already has its own cues and project asset in the saved lesson.
const isAttachedImageAnnotation = (scene: LessonScene): boolean =>
  scene.type === 'geometry' &&
  scene.geometryStudio?.id === 'image-annotate' &&
  scene.geometryStudio.spec.image.kind === 'generated';

const existingScenes = ({
  block,
  lesson,
}: Pick<PrepareLessonPlaybackBlockInput, 'block' | 'lesson'>): LessonScene[] =>
  block.visuals.flatMap(visual => {
    if (visual.kind === 'scene') return isRetiredLessonScene(visual.scene) ? [] : [visual.scene];
    if (visual.kind !== 'generated-visual') return [];
    const render = lesson.generatedVisuals?.find(stored => stored.id === visual.visualId)?.render;
    return render?.kind === 'scene' && !isRetiredLessonScene(render.scene) ? [render.scene] : [];
  });

/** Check persisted scenes against the resumed catalog before starting provider or asset work. */
export const validatePlaybackSceneTypes = (
  input: Pick<
    PrepareLessonPlaybackBlockInput,
    | 'block'
    | 'lesson'
    | 'allowedSceneRelationKinds'
    | 'allowedSceneTypes'
    | 'supportsUnlinkedFormulaSymbols'
    | 'supportsConceptLayout'
    | 'allowedGeometryStudios'
    | 'supportsBankGraphForms'
  >
): void => {
  const { allowedSceneRelationKinds, allowedSceneTypes } = input;
  const scenes = existingScenes(input);
  if (input.block.prepared?.scene) scenes.push(input.block.prepared.scene);
  for (const section of input.block.prepared?.sections ?? []) scenes.push(section.scene);
  const unsupported = scenes.some(
    scene =>
      !isRetiredLessonScene(scene) &&
      ((allowedSceneTypes && !allowedSceneTypes.includes(scene.type)) ||
        (scene.relation &&
          allowedSceneRelationKinds &&
          !allowedSceneRelationKinds.includes(scene.relation.kind)) ||
        (input.allowedGeometryStudios &&
          scene.type === 'geometry' &&
          scene.geometryStudio &&
          !input.allowedGeometryStudios.includes(scene.geometryStudio.id)) ||
        (input.supportsConceptLayout === false && scene.conceptLayout !== undefined) ||
        (input.supportsBankGraphForms === false &&
          scene.type === 'geometry' &&
          scene.geometryStudio?.id === 'graph' &&
          usesBankGraphSpec(scene.geometryStudio.spec)) ||
        (input.supportsUnlinkedFormulaSymbols === false &&
          scene.type === 'formula-spotlight' &&
          (scene as FormulaSpotlightData).symbols.some(symbol => !symbol.anchor)))
  );
  if (unsupported) {
    throw failPermanently({
      code: 'lesson_playback_scene_invalid',
      message: 'A stored playback scene is outside the resumed visual contract.',
    });
  }
};

/** A structured spotlight may replace source equations only when their mathematics is complete. */
const sceneRetainsSourceMath = (scene: LessonScene, formulas: readonly string[]): boolean =>
  scene.type !== 'formula-spotlight' ||
  formulaSpotlightCovers(scene as FormulaSpotlightData, formulas);

/** Historical frozen contracts require an anchor for every symbol; choose another visual form. */
const compatibleSceneTypes = (input: PrepareLessonPlaybackBlockInput) => {
  const types = input.allowedSceneTypes ?? (input.studioLanguage ? LESSON_SCENE_TYPES : undefined);
  return input.supportsUnlinkedFormulaSymbols === false
    ? (types ?? LESSON_SCENE_TYPES).filter(type => type !== 'formula-spotlight')
    : types;
};

/** Scene service failures retain narration and the source presentation; cancellation still propagates. */
const generatePlaybackScene = async (
  input: GenerateLessonSceneInput & { allowTextFallback: boolean }
) => {
  try {
    return await generateLessonScene(input);
  } catch (error) {
    input.signal.throwIfAborted();
    console.warn('Playback scene generation unavailable.', {
      diagnostic: toWorkflowErrorDiagnostic(error),
    });
    return { kind: 'unavailable' as const };
  }
};

/** Select source at authored heading boundaries while keeping the heard passage the visual's target. */
const playbackSceneMarkdown = (
  input: PrepareLessonPlaybackBlockInput,
  formulas?: string
): string => {
  const { block } = input;
  if (formulas) return formulas.concat('\n\n', block.speech);
  const context = getPlaybackPassageContext(block, input.lesson.sources);
  return context && context !== block.speech
    ? `${block.speech}\n\nAUTHORING CONTEXT:\n${context}`
    : block.speech;
};

type PlaybackVisualSource = Pick<PrepareLessonPlaybackBlockInput, 'block' | 'lesson'>;

const hasNonSceneSourceVisual = ({ block, lesson }: PlaybackVisualSource) =>
  block.visuals.some(visual => {
    if (visual.kind === 'scene') return false;
    if (visual.kind !== 'generated-visual') return true;
    const render = lesson.generatedVisuals?.find(stored => stored.id === visual.visualId)?.render;
    return render && render.kind !== 'scene';
  });

export const usesAttachedPlaybackVisual = (input: PlaybackVisualSource): boolean => {
  const scenes = existingScenes(input);
  return (
    (scenes.some(isAttachedImageAnnotation) ||
      (scenes.length === 0 && hasNonSceneSourceVisual(input))) &&
    !getPlaybackFormulaMarkdown(input.block, input.lesson.sources) &&
    playbackVisualSections(input.block, input.lesson.sources ?? []).length === 0
  );
};

const playbackStudioContext = (input: PrepareLessonPlaybackBlockInput, speech: string) =>
  input.studioLanguage
    ? {
        studioNarration: speech,
        studioLanguage: input.studioLanguage,
        stageStudioImage: input.stageStudioImage,
        supportsStaticImageAnnotations: input.supportsStaticImageAnnotations,
        // Playback already has its narration and may already have a recording of it.
        studioBeatPolicy: 'authored' as const,
      }
    : {};

const formulaRetryFeedback = (allowTextFallback: boolean) =>
  'The spotlight must retain every complete authored expression, including scripts, conditions and operators. Return the complete equations.' +
  (allowTextFallback ? ' You may choose text for the sourced-formula presentation.' : '');

const generateNarratedScene = async (
  input: PrepareLessonPlaybackBlockInput,
  lessonMarkdown: string,
  onValidatedScene?: (scene: LessonScene) => void
): Promise<{ scene?: LessonScene; textOnly?: true }> => {
  const { block, config, signal } = input;
  const allowedSceneTypes = compatibleSceneTypes(input);
  const supportsTextOnly = input.supportsTextOnlyVisuals !== false;
  const sourceFormulas = getPlaybackFormulaSources(block, input.lesson.sources);
  const simpleFallback = input.bankFallbackForPassage?.(block.speech) === 'simple_diagram';
  const authoredFormulaFallback = !supportsTextOnly && sourceFormulas.length > 0;
  let allowTextFallback = supportsTextOnly || authoredFormulaFallback;
  const textFallback = supportsTextOnly ? { textOnly: true as const } : {};
  let retryFeedback: string | undefined;
  let diagnostic: WorkflowErrorDiagnostic | undefined;
  for (let attempt = 0; attempt < MAX_PLAYBACK_PREPARATION_ATTEMPTS; attempt += 1) {
    signal.throwIfAborted();
    input.diagnostics?.countPlaybackSceneAttempt?.();
    const outcome = await generatePlaybackScene({
      onValidatedScene,
      allowedSceneRelationKinds: input.allowedSceneRelationKinds,
      allowedSceneTypes,
      supportsConceptLayout: input.supportsConceptLayout,
      allowedGeometryStudios: input.allowedGeometryStudios,
      supportsBankGraphForms: input.supportsBankGraphForms,
      useOrderedSceneSelection: input.useOrderedSceneSelection,
      useClosedLoopSelection: input.useClosedLoopSelection,
      stackStageLimit: input.stackStageLimit,
      requireWhiteboardValue: input.requireWhiteboardValue,
      simpleDiagramsOnly: input.simpleDiagramsOnly || simpleFallback,
      skipCommons: simpleFallback,
      config: resolveLessonVisualModelConfig(config),
      ...(config.liveModelTargets || config.modelProfile ? { models: config } : {}),
      lessonMarkdown,
      narration: block.speech,
      ...playbackStudioContext(input, block.speech),
      allowTextFallback,
      authoredFormulaFallback,
      retryFeedback,
      // Authored heading boundaries provide context; general lesson metadata is not source evidence.
      sectionDescription: '',
      sourceProvenance: input.lesson.sourceProvenance,
      sectionTitle: '',
      signal,
    });
    signal.throwIfAborted();
    allowTextFallback &&= !('preserveVisualOnRetry' in outcome);
    if (outcome.kind === 'scene') {
      if (sceneRetainsSourceMath(outcome.scene, sourceFormulas)) return { scene: outcome.scene };
      diagnostic = {
        type: 'Error',
        originalMessage: 'Generated scene did not retain authored mathematics.',
      };
      retryFeedback = formulaRetryFeedback(allowTextFallback);
      continue;
    }
    if (outcome.kind === 'text') return textFallback;
    if (outcome.kind === 'unavailable') return {};
    retryFeedback = outcome.problems.join('\n');
    diagnostic = outcome.diagnostic ?? diagnostic;
  }
  console.warn('[lesson-playback] Scene did not validate; retaining source visuals.', {
    diagnostic,
  });
  return {};
};

function keepsTextOnly(
  input: PrepareLessonPlaybackBlockInput,
  speech: string,
  range: { start: number; end: number }
) {
  const bankFallback = input.bankFallbackForPassage?.(speech);
  return (
    bankFallback === 'none' ||
    (input.resolveBankScene &&
      !bankFallback &&
      input.block.prepared?.textOnlyRanges?.some(
        saved => saved.start === range.start && saved.end === range.end
      ))
  );
}

const prepareScene = async (
  input: PrepareLessonPlaybackBlockInput,
  onValidatedScene?: (scene: LessonScene) => void
): Promise<{ scene?: LessonScene; textOnly?: true; bankUnavailable?: true }> => {
  const { block } = input;
  const bankScene = input.bankFallbackForPassage?.(block.speech)
    ? undefined
    : await input.resolveBankScene?.(block.speech);
  if (bankScene) return { scene: bankScene };
  const withBankUnavailable = <T extends { scene?: LessonScene; textOnly?: true }>(result: T) =>
    input.isBankUnavailable?.() ? { ...result, bankUnavailable: true as const } : result;
  if (keepsTextOnly(input, block.speech, { start: 0, end: block.speech.length }))
    return withBankUnavailable({ textOnly: true });
  const formulas = getPlaybackFormulaMarkdown(block, input.lesson.sources);
  const scenes = existingScenes(input);
  if (!formulas && (scenes.length || hasNonSceneSourceVisual(input))) {
    // Motion events carry no scene id, so a block with several scenes shows them without motion.
    const [scene] = scenes;
    return withBankUnavailable(
      scene && scenes.length === 1 && !isAttachedImageAnnotation(scene) ? { scene } : {}
    );
  }
  const lessonMarkdown = playbackSceneMarkdown(input, formulas);
  // A prepared block must cover its complete speech, not silently inherit the lesson excerpt cut.
  const targetLength = formulas
    ? formulas.length + '\n\n'.length + block.speech.length
    : block.speech.length;
  if (targetLength > MAX_VISUAL_LESSON_CHARS) {
    throw new Error('Playback block speech exceeds the scene generation text limit.');
  }
  return withBankUnavailable(await generateNarratedScene(input, lessonMarkdown, onValidatedScene));
};

/** Prepares one block's visual cues and audio; the caller owns its eventual asset reference. */
export const prepareLessonPlaybackBlock = async (
  input: PrepareLessonPlaybackBlockInput,
  audioOnly = false
): Promise<PreparedLessonPlaybackBlock> => {
  const { signal } = input;
  signal.throwIfAborted();
  validatePlaybackText(input.block.speech);
  if (!audioOnly) validatePlaybackSceneTypes(input);
  const { block } = input;
  const needsNarration =
    audioOnly &&
    !block.audio.length &&
    block.spans.some(
      span =>
        (span.math && !block.prepared?.spokenMath?.length) ||
        (span.fencedCode && !block.prepared?.fencedCode?.length)
    );
  const speechRequest = {
    ...input,
    block: needsNarration ? { ...block, prepared: undefined } : block,
    sourceProvenance: input.lesson.sourceProvenance,
  };
  const speech = await (input.diagnostics?.run('playback-speech', () =>
    prepareSpeech(speechRequest)
  ) ?? prepareSpeech(speechRequest));
  const { narration } = speech;
  signal.throwIfAborted();
  const request = {
    ...input,
    block: speech.block,
  };
  validatePlaybackText(request.block.speech);
  const prepareRecording = () =>
    input.diagnostics?.run('playback-audio', () => prepareAudio(request)) ?? prepareAudio(request);
  if (audioOnly) {
    const audio = await prepareRecording();
    signal.throwIfAborted();
    const saved = input.block.prepared;
    const keepsVisualTiming = resolvePlaybackNarration(input.block).speech === speech.block.speech;
    const prepared = keepsVisualTiming ? saved : undefined;
    return { prepared: { motion: [], ...prepared, ...narration }, audio };
  }
  // Audio does not depend on the scene, so both are prepared at the same time. Both settle
  // before a failure propagates, so a retry never overlaps paid work still in flight.
  const [visuals, audio] = await Promise.allSettled([
    input.diagnostics?.run('playback-visuals', () => prepareLessonPlaybackVisuals(request)) ??
      prepareLessonPlaybackVisuals(request),
    prepareRecording(),
  ]);
  if (visuals.status === 'rejected') throw visuals.reason;
  if (audio.status === 'rejected') throw audio.reason;
  signal.throwIfAborted();
  return {
    prepared: !input.block.prepared ? { ...visuals.value, ...narration } : visuals.value,
    audio: audio.value,
  };
};

const prepareAnimationCues = async (
  input: PrepareLessonPlaybackBlockInput,
  scene: LessonScene | undefined,
  effectKey = 'animation-cues'
) => {
  if (!scene || !input.synchronizeAnimations) return scene;
  const operation = async () => ({
    scene: await resolvePlaybackAnimationCues({
      scene,
      speech: input.block.speech,
      config: input.config,
      signal: input.signal,
    }),
  });
  const resolved = input.providerEffect
    ? await input.providerEffect.run({
        key: effectKey,
        outputSchema: z.object({ scene: LessonSceneSchema }),
        operation,
      })
    : await operation();
  return resolved.scene;
};

const prepareVisuals = async (
  input: PrepareLessonPlaybackBlockInput,
  force = false
): Promise<PreparedLessonPlaybackBlock['prepared']> => {
  const { block, config, signal } = input;
  let prepared = block.prepared;
  if (force || !prepared || (prepared.scene && isRetiredLessonScene(prepared.scene))) {
    const motions = new Map<string, Promise<readonly PlaybackMotionEvent[]>>();
    const prepareMotion = (scene?: LessonScene) => {
      // Icons do not affect motion targets. A failed icon request can regenerate a different scene.
      const sceneKey = createHash('sha256')
        .update(
          JSON.stringify(
            scene
              ? {
                  type: scene.type,
                  conceptLayout: scene.conceptLayout,
                  title: scene.title,
                  targets: motionTargets(scene),
                }
              : null
          )
        )
        .digest('hex');
      const planMotion = async () =>
        scene &&
        scene.type !== 'formula-spotlight' &&
        !isAnimatedLessonScene(scene) &&
        motionTargets(scene).length > 0
          ? await planPlaybackMotion({
              scene,
              speech: block.speech,
              config,
              signal,
              sourceProvenance: input.lesson.sourceProvenance,
            })
          : [];
      let motion = motions.get(sceneKey);
      if (!motion) {
        motion = input.providerEffect
          ? input.providerEffect.run({
              key: `motion:${sceneKey}`,
              outputSchema: PlaybackPreparedSchema.shape.motion,
              operation: planMotion,
            })
          : planMotion();
        motions.set(sceneKey, motion);
      }
      return motion;
    };
    // The owner awaits this promise after icons, retaining its failure until both settle.
    const onValidatedScene = (scene: LessonScene) => {
      void prepareMotion(scene).catch(() => {});
    };
    try {
      const { scene, textOnly, bankUnavailable } = input.providerEffect
        ? await input.providerEffect.run({
            key: 'scene',
            outputSchema: z.object({
              scene: LessonSceneSchema.optional(),
              ...(input.supportsTextOnlyVisuals === false
                ? {}
                : { textOnly: z.literal(true).optional() }),
              bankUnavailable: z.literal(true).optional(),
            }),
            operation: () => prepareScene(input, onValidatedScene),
          })
        : await prepareScene(input, onValidatedScene);
      if (bankUnavailable) input.onBankUnavailable?.();
      const savedMotion = input.providerEffect
        ? await input.providerEffect.run({
            key: 'motion',
            outputSchema: PlaybackPreparedSchema.shape.motion,
            operation: () => prepareMotion(scene),
          })
        : await prepareMotion(scene);
      const synchronizedScene = await prepareAnimationCues(input, scene);
      const { textOnlyRanges: _previousTextOnly, ...previous } = block.prepared ?? { motion: [] };
      prepared = {
        ...previous,
        scene: undefined,
        ...(synchronizedScene ? { scene: synchronizedScene } : {}),
        motion: savedMotion,
        ...(textOnly ? { textOnlyRanges: [{ start: 0, end: block.speech.length }] } : {}),
      };
    } finally {
      // A competing workflow attempt can commit a different authoritative scene.
      await Promise.allSettled(motions.values());
    }
  }
  return prepared;
};

const sceneCoversSection = (
  scene: LessonScene,
  section: PlaybackVisualSection,
  listType: 'parts' | 'concepts'
): boolean =>
  !section.items ||
  (scene.type === listType &&
    isGridLessonScene(scene) &&
    scene.items.length === section.items.length);

const sectionSceneRequest = (
  input: PrepareLessonPlaybackBlockInput,
  section: PlaybackVisualSection
) => {
  const speech = input.block.speech.slice(section.range.start, section.range.end);
  const listType = input.supportsConceptLayout === false ? 'parts' : 'concepts';
  const types: readonly LessonSceneType[] = section.items
    ? [listType]
    : (input.allowedSceneTypes ?? LESSON_SCENE_TYPES).filter(type => type !== 'definition');
  const listForm = listType === 'concepts' ? 'concepts with conceptLayout grid' : 'parts';
  const listRule = section.items
    ? `Use ${listForm}, one item per authored list item, in source order. Include every one of the ${section.items.length} items. Summarize each item faithfully; do not reduce the list to an earlier summary.`
    : '';
  return { speech, listType, types, listRule } as const;
};

const prepareSectionVisual = async (
  input: PrepareLessonPlaybackBlockInput,
  section: PlaybackVisualSection
): Promise<{ scene?: LessonScene; bankUnavailable?: true }> => {
  if (section.items) return generateSectionScene(input, section);
  const speech = input.block.speech.slice(section.range.start, section.range.end);
  const fallback = input.bankFallbackForPassage?.(speech);
  const scene = fallback ? undefined : await input.resolveBankScene?.(speech);
  if (scene) return { scene };
  const withBankUnavailable = (result: { scene?: LessonScene }) =>
    input.isBankUnavailable?.() ? { ...result, bankUnavailable: true as const } : result;
  if (keepsTextOnly(input, speech, section.range)) return withBankUnavailable({});
  return withBankUnavailable(
    await generateSectionScene(input, section, fallback === 'simple_diagram')
  );
};

const generateSectionScene = async (
  input: PrepareLessonPlaybackBlockInput,
  section: PlaybackVisualSection,
  simpleFallback = false
): Promise<{ scene?: LessonScene }> => {
  const { speech, listType, types, listRule } = sectionSceneRequest(input, section);
  let feedback = listRule;
  let allowTextFallback = !section.items && input.supportsTextOnlyVisuals !== false;
  let diagnostic: WorkflowErrorDiagnostic | undefined;
  for (let attempt = 0; attempt < MAX_PLAYBACK_PREPARATION_ATTEMPTS; attempt++) {
    input.diagnostics?.countPlaybackSceneAttempt?.();
    const outcome = await generateLessonScene({
      config: resolveLessonVisualModelConfig(input.config),
      ...(input.config.liveModelTargets || input.config.modelProfile
        ? { models: input.config }
        : {}),
      allowedSceneRelationKinds: input.allowedSceneRelationKinds,
      allowedSceneTypes: types,
      supportsConceptLayout: input.supportsConceptLayout,
      allowedGeometryStudios: input.allowedGeometryStudios,
      supportsBankGraphForms: input.supportsBankGraphForms,
      useOrderedSceneSelection: input.useOrderedSceneSelection,
      useClosedLoopSelection: input.useClosedLoopSelection,
      stackStageLimit: input.stackStageLimit,
      requireWhiteboardValue: input.requireWhiteboardValue,
      simpleDiagramsOnly: input.simpleDiagramsOnly || simpleFallback,
      skipCommons: simpleFallback,
      lessonMarkdown: speech,
      narration: speech,
      ...playbackStudioContext(input, speech),
      allowTextFallback,
      sectionTitle: '',
      sectionDescription: '',
      retryFeedback: feedback,
      sourceProvenance: input.lesson.sourceProvenance,
      signal: input.signal,
    });
    allowTextFallback &&= !('preserveVisualOnRetry' in outcome);
    if (outcome.kind === 'scene' && sceneCoversSection(outcome.scene, section, listType))
      return { scene: outcome.scene };
    if (allowTextFallback && outcome.kind === 'text') return {};
    if (outcome.kind === 'invalid') {
      feedback = listRule + outcome.problems.join('\n');
      diagnostic = outcome.diagnostic ?? diagnostic;
    } else {
      feedback = `${listRule}The previous scene omitted authored list items.`;
    }
  }
  throw new Error(
    section.items
      ? 'The list visual did not cover every authored item.'
      : 'The prose section did not produce a valid visual or text-only result.',
    {
      cause: diagnostic ? new Error(JSON.stringify(diagnostic)) : undefined,
    }
  );
};

const runSectionVisual = async (
  input: PrepareLessonPlaybackBlockInput,
  section: PlaybackVisualSection,
  index: number
) => {
  const result = input.providerEffect
    ? await input.providerEffect.run({
        key: `visual-section:${index}`,
        outputSchema: z.object({
          scene: LessonSceneSchema.optional(),
          bankUnavailable: z.literal(true).optional(),
        }),
        operation: () => prepareSectionVisual(input, section),
      })
    : await prepareSectionVisual(input, section);
  if (result.bankUnavailable) input.onBankUnavailable?.();
  return result;
};

/** Prepare and cache structural visuals separately from paid narration. */
export const prepareLessonPlaybackVisuals = async (
  input: PrepareLessonPlaybackBlockInput,
  force = false
): Promise<PreparedLessonPlaybackBlock['prepared']> => {
  const sources = input.lesson.sources ?? [];
  const sections =
    input.supportsVisualSections === false ? [] : playbackVisualSections(input.block, sources);
  input.diagnostics?.observePlayback?.({ sectionCount: sections.length });
  if (!sections.length || (!force && hasPreparedVisualSections(input.block, sources)))
    return prepareVisuals(input, force);
  const preparedSections: NonNullable<
    NonNullable<LessonPlaybackBlock['prepared']>['sections']
  >[number][] = [];
  const textOnlyRanges = [];
  for (const [index, section] of sections.entries()) {
    input.signal.throwIfAborted();
    const result = await runSectionVisual(input, section, index);
    if (!result.scene) {
      if (section.items || input.supportsTextOnlyVisuals === false)
        throw new Error('A required visual section has no scene.');
      textOnlyRanges.push(section.range);
      continue;
    }
    const scene = isAnimatedLessonScene(result.scene)
      ? ((await prepareAnimationCues(
          input,
          result.scene,
          `visual-section:${index}:animation-cues`
        )) as LessonScene)
      : result.scene;
    preparedSections.push({ ...section, scene });
  }
  const { textOnlyRanges: _previousTextOnly, ...previous } = input.block.prepared ?? { motion: [] };
  return {
    ...previous,
    scene: preparedSections[0]?.scene,
    motion: [],
    sections: preparedSections,
    ...(textOnlyRanges.length ? { textOnlyRanges } : {}),
  };
};

const storedAudioEffectSchema = z.union([
  PlaybackAudioOnsetsSchema,
  PlaybackAudioOnsetsSchema.omit({ asset: true }).extend({
    data: z.string(),
    mediaType: z.literal('audio/mpeg'),
  }),
]);

const prepareAudio = async (
  input: PrepareLessonPlaybackBlockInput
): Promise<PreparedLessonPlaybackBlock['audio']> => {
  const { block, voice, signal } = input;
  const generateAudio = () =>
    preparePlaybackAudio({
      text: block.speech,
      voice,
      signal,
      diagnostics: input.diagnostics,
      ...(input.ttsModel ? { model: input.ttsModel } : {}),
    });
  let audio: PreparedLessonPlaybackBlock['audio'];
  if (input.providerEffect) {
    const stored = await input.providerEffect.run({
      key: 'audio',
      outputSchema: storedAudioEffectSchema,
      operation: async () => {
        const { bytes, mediaType, ...metadata } = await generateAudio();
        return input.stageAudio
          ? { ...metadata, asset: await input.stageAudio({ bytes, mediaType }) }
          : { ...metadata, mediaType, data: Buffer.from(bytes).toString('base64') };
      },
    });
    if ('data' in stored) {
      const { data, ...metadata } = stored;
      audio = { ...metadata, bytes: Buffer.from(data, 'base64') };
    } else {
      audio = stored;
    }
  } else {
    audio = await generateAudio();
  }
  input.diagnostics?.observePlayback?.({
    spokenCharacters: normalizeSpeechText(block.speech).length,
    spokenSeconds: audio.durationSeconds,
  });
  return audio;
};
