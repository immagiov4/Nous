import { readerStudioViewports } from '@shared/lessonStudios/chartDimensions';
import { checkImageAnnotation } from '@shared/lessonStudios/imageAnnotateDraw';
import type { ImageAnnotateSpec } from '@shared/lessonStudios/imageAnnotateSpec';
import { ImageAnnotateSpecSchema } from '@shared/lessonStudios/imageAnnotateSpec';
import { findLessonSceneProblems, type GeometryLessonScene } from '@shared/playback/lessonScene';
import {
  type StudioNarrationCue,
  studioCueOffset,
  studioCueStartsWord,
  studioReaderCues,
} from '@shared/playback/lessonSceneAnimation';
import type { ProjectAssetRef } from '@shared/project/projectAsset';
import * as z from 'zod';
import { toWorkflowErrorDiagnostic } from '../../workflows/diagnostics/workflowErrorDiagnostics.js';
import { runWithWorkflowAiCallAttribution } from '../../workflows/shared/modelExchanges.js';
import type { ApprovedVisual } from '../../workflows/visuals/courseVisualBank/contracts.js';
import {
  generateStructuredOutput,
  type ResolvedStructuredModel,
} from '../providers/structuredGeneration.js';
import {
  COMMONS_USER_AGENT,
  createCommonsImageSearch,
  WikipediaEditionSchema,
} from '../visuals/commonsImageSearch.js';
import { toGeneratedImageDataUrl } from '../visuals/imageClient.js';
import {
  type fetchCommonsThumbnail,
  inspectCommonsRaster,
  loadCommonsThumbnails,
} from './commonsRaster.js';
import {
  bankImageVisionRequest,
  commonsRejectionReasons,
  commonsVisionRequest,
  decodeCommonsChoice,
  decodeImageChoice,
} from './commonsVisionSelection.js';
import {
  addressStudioPhrases,
  segmentStudioPhrases,
  studioCueAtOffset,
} from './lessonStudioSelection.js';

const ImageSubjectSchema = z.strictObject({
  type: z.literal('image-annotate'),
  concept: z.strictObject({ target: z.string().trim().min(1), en: z.string().trim().min(1) }),
  targetWiki: WikipediaEditionSchema.nullable(),
  query: z.string().trim().min(1),
});
const ImageRouteSchema = z.union([
  ImageSubjectSchema,
  z.strictObject({ type: z.literal('catalog') }),
]);
const IMAGE_SUBJECT_OUTPUT = {
  name: 'lesson_image_subject',
  schema: z.toJSONSchema(ImageRouteSchema),
};
const IMAGE_SUBJECT_GUIDE = [
  'Read all the numbered narration to identify what this block chiefly explains. Search for a concrete subject a photo, drawing, or canonical diagram can show: the main subject itself or a part essential to the explanation.',
  'An organ, apparatus, place, artwork, physical action, or phenomenon with a familiar diagram is a candidate when central to the block. When the block explains how a system causes an action, depict the cause or the causal relationship.',
  'Return image-annotate with the specific subject in the declared lesson language (concept.target) and in English (concept.en), and a direct Commons file search phrase in English. Set targetWiki to the Wikipedia edition subdomain for the declared lesson language, or null if that language has no known edition. Prefer subject names over abstract lesson themes. The next step checks what is actually visible.',
  'Examples: inner ear and sound transmission → cochlea; types of hand grasps → precision grip; central perspective of tiled floors → one-point perspective grid; rules for choosing a research method without a depictable example → catalog.',
  'Return catalog if only incidental examples or neighboring topics can be pictured.',
].join(' ');

export async function selectImageSubject(input: {
  numbered: string;
  language: string;
  decisionId: string;
  model: ResolvedStructuredModel;
  signal: AbortSignal;
  propagateFailure?: boolean;
}) {
  const response = await runWithWorkflowAiCallAttribution(
    { decisionId: input.decisionId, role: 'studio-selection' },
    () =>
      generateStructuredOutput<unknown>({
        model: input.model,
        output: IMAGE_SUBJECT_OUTPUT,
        prompt: `LESSON LANGUAGE: ${JSON.stringify(input.language)}\n\nNUMBERED NARRATION:\n${input.numbered}`,
        signal: input.signal,
        system: IMAGE_SUBJECT_GUIDE,
      })
  ).catch(error => {
    input.signal.throwIfAborted();
    console.info('[lesson-studio] image subject request failed', {
      decisionId: input.decisionId,
      cause: toWorkflowErrorDiagnostic(error, { includeContent: false }),
    });
    if (input.propagateFailure) throw error;
    return undefined;
  });
  return input.propagateFailure
    ? ImageRouteSchema.parse(response)
    : ImageRouteSchema.safeParse(response).data;
}

const COMMONS_RETRIEVAL_TIMEOUT_MS = 5000;

export type StageStudioImage = (image: {
  bytes: Uint8Array;
  mediaType: string;
}) => Promise<ProjectAssetRef>;

export async function resolveImageAnnotation(input: {
  subject: z.infer<typeof ImageSubjectSchema>;
  narration: string;
  phrases: readonly string[];
  numbered: string;
  language: string;
  decisionId: string;
  model: ResolvedStructuredModel;
  stage: StageStudioImage;
  signal: AbortSignal;
  propagateFailure?: boolean;
  supportsStaticImageAnnotations?: boolean;
}) {
  const retrievalStartedAt = performance.now();
  let retrievalEndedAt: number | undefined;
  const deadline = new AbortController();
  // Every Wikimedia request, including its body, shares the remaining retrieval budget.
  const retrievalSignal = AbortSignal.any([input.signal, deadline.signal]);
  const timer = setTimeout(
    () => deadline.abort(new DOMException('Commons retrieval deadline exceeded', 'TimeoutError')),
    COMMONS_RETRIEVAL_TIMEOUT_MS
  );
  let phase = 'commons-search';
  try {
    const candidates = await createCommonsImageSearch({
      userAgent: COMMONS_USER_AGENT,
      signal: retrievalSignal,
    }).search({
      concept: input.subject.concept,
      targetWiki: input.subject.targetWiki,
      queries: [input.subject.query, input.subject.concept.target],
    });
    retrievalSignal.throwIfAborted();
    if (!candidates.length) return { reason: 'commons-no-eligible-candidate' };

    phase = 'commons-thumbnail';
    const available = await loadCommonsThumbnails(candidates, retrievalSignal);
    input.signal.throwIfAborted();
    if (!available.length) retrievalSignal.throwIfAborted();
    retrievalEndedAt = performance.now();
    clearTimeout(timer);
    if (!available.length) return { reason: 'commons-thumbnail-failed' };
    phase = 'commons-vision';
    const selected = await runWithWorkflowAiCallAttribution(
      { decisionId: input.decisionId, role: 'studio-selection' },
      () =>
        generateStructuredOutput<unknown>({
          model: input.model,
          ...commonsVisionRequest(
            input.numbered,
            input.language,
            available.map(({ candidate, raster }) => ({
              image: toGeneratedImageDataUrl(raster),
              fileName: candidate.file,
            })),
            input.supportsStaticImageAnnotations
          ),
          signal: input.signal,
        })
    );
    const choice = decodeCommonsChoice(
      selected,
      available.map(({ candidate }) => candidate),
      input.supportsStaticImageAnnotations
    );
    const reasons = commonsRejectionReasons(selected);
    for (const [index, { candidate }] of available.entries()) {
      if (candidate === choice?.candidate) continue;
      console.info('[lesson-studio] Commons candidate rejected', {
        decisionId: input.decisionId,
        source: candidate.image.source,
        reason: reasons.get(index + 1) ?? 'vision-reason-missing',
      });
    }
    if (choice === null) return { reason: 'commons-no-confident-pick' };
    if (!choice) return { reason: 'commons-invalid-pick' };
    const chosen = available.find(({ candidate }) => candidate === choice.candidate);
    if (!chosen) return { reason: 'commons-invalid-pick' };
    return await stageImageAnnotation({
      ...input,
      choice,
      raster: chosen.raster,
      onPhase: next => {
        phase = next;
      },
    });
  } catch (error) {
    input.signal.throwIfAborted();
    console.info('[lesson-studio] Commons phase failed', {
      decisionId: input.decisionId,
      studio: 'image-annotate',
      phase,
      cause: toWorkflowErrorDiagnostic(error, { includeContent: false }),
    });
    if (input.propagateFailure) throw error;
    const retrievalTimedOut = retrievalEndedAt === undefined && deadline.signal.aborted;
    return { reason: retrievalTimedOut ? 'commons-retrieval-timeout' : `${phase}-failed` };
  } finally {
    clearTimeout(timer);
    deadline.abort();
    console.info('[lesson-studio] Commons retrieval', {
      decisionId: input.decisionId,
      studio: 'image-annotate',
      durationMs: (retrievalEndedAt ?? performance.now()) - retrievalStartedAt,
    });
  }
}

async function stageImageAnnotation(input: {
  choice: NonNullable<ReturnType<typeof decodeCommonsChoice>>;
  raster: Awaited<ReturnType<typeof fetchCommonsThumbnail>>;
  narration: string;
  phrases: readonly string[];
  decisionId: string;
  signal: AbortSignal;
  stage: StageStudioImage;
  onPhase: (phase: string) => void;
  supportsStaticImageAnnotations?: boolean;
}) {
  const { candidate, annotation } = input.choice;
  input.onPhase('commons-raster');
  const { width, height, ...raster } = await inspectCommonsRaster(input.raster, input.signal);
  const draft = imageAnnotationScene({
    annotation,
    image: { ...candidate.image, width, height },
    narration: input.narration,
    phrases: input.phrases,
    decisionId: input.decisionId,
    supportsStaticImageAnnotations: input.supportsStaticImageAnnotations,
  });
  if (!draft.scene) return draft;
  input.onPhase('commons-stage');
  const asset = { ...(await input.stage(raster)), mediaType: raster.mediaType };
  const scene: GeometryLessonScene = {
    ...draft.scene,
    geometryStudio: { id: 'image-annotate', asset, spec: draft.spec },
  };
  return findLessonSceneProblems(scene, undefined, input.narration).length
    ? { reason: 'commons-invalid-scene' }
    : { scene, lane: candidate.origins[0] };
}

function imageAnnotationScene(input: {
  annotation: NonNullable<ReturnType<typeof decodeImageChoice>>['annotation'];
  image: ImageAnnotateSpec['image'];
  narration: string;
  phrases: readonly string[];
  decisionId: string;
  supportsStaticImageAnnotations?: boolean;
}) {
  const studioCues: StudioNarrationCue[] = [];
  const phraseCues = addressStudioPhrases(input.narration, input.phrases);
  let previousPhrase = 0;
  const beats = input.annotation.beats.flatMap(({ anchorQuote, ...beat }) => {
    const phraseId = Number(beat.at.slice(1));
    const phrase = phraseCues[phraseId - 1];
    const quoteOffset = phrase?.anchor.indexOf(anchorQuote) ?? -1;
    const offset =
      phrase && quoteOffset >= 0 ? studioCueOffset(input.narration, phrase) + quoteOffset : -1;
    const end = offset + anchorQuote.length;
    const cutsWord =
      /[\p{L}\p{M}\p{N}]$/u.test(anchorQuote) &&
      /^[\p{L}\p{M}\p{N}]/u.test(input.narration.slice(end));
    if (
      phraseId <= previousPhrase ||
      offset < 0 ||
      phrase?.anchor.includes(anchorQuote, quoteOffset + 1) ||
      !studioCueStartsWord(input.narration, offset) ||
      cutsWord ||
      (beat.label !== undefined && beat.label.toLowerCase() !== anchorQuote.toLowerCase())
    ) {
      console.info('[lesson-studio] Image annotation beat omitted', {
        decisionId: input.decisionId,
        at: beat.at,
        reason: 'ungrounded-anchor',
      });
      return [];
    }
    previousPhrase = phraseId;
    studioCues.push(studioCueAtOffset(input.narration, anchorQuote, offset));
    return [beat];
  });
  if (!beats.length && input.supportsStaticImageAnnotations === false)
    return { reason: 'commons-invalid-cues' };
  const spec = ImageAnnotateSpecSchema.safeParse({
    ...input.annotation,
    image: input.image,
    beats,
  });
  if (!spec.success) return { reason: 'commons-invalid-annotation' };
  const draft = {
    type: 'geometry' as const,
    title: spec.data.title,
    body: '',
    groups: [],
    items: [],
    note: '',
    quote: '',
    autoplay: spec.data.beats.length > 0,
    narration: input.narration,
    studioCues,
  };
  const cues = studioReaderCues(draft);
  for (const [reader, viewport] of Object.entries(readerStudioViewports)) {
    const checks = checkImageAnnotation(spec.data, cues, viewport);
    if (checks.length) {
      console.info('[lesson-studio] reader layout rejected', {
        decisionId: input.decisionId,
        studio: 'image-annotate',
        source: input.image.kind === 'generated' ? input.image.atlasId : input.image.source,
        reader,
        ...viewport,
        checks,
      });
      return { reason: 'commons-layout-rejected', checks };
    }
  }
  return { scene: draft, spec: spec.data };
}

export async function annotateCourseBankPanel(input: {
  approved: ApprovedVisual;
  raster: { bytes: Uint8Array; mediaType: string };
  narration: string;
  language: string;
  target?: string;
  decisionId: string;
  model: ResolvedStructuredModel;
  signal: AbortSignal;
  supportsStaticImageAnnotations?: boolean;
}): Promise<{ aligned: boolean; scene?: GeometryLessonScene }> {
  if (!input.narration.trim()) return { aligned: false };
  const segmented = segmentStudioPhrases(input.narration, input.language);
  const phrases = segmented.length ? segmented : [input.narration.trim()];
  const numbered = phrases.map((phrase, index) => `${index + 1}. ${phrase}`).join('\n');
  // Playback has no authored visual plan. Identify its subject before showing the panel.
  let target = input.target;
  if (!target) {
    const subject = await selectImageSubject({ ...input, numbered, propagateFailure: true });
    if (subject?.type !== 'image-annotate') return { aligned: false };
    target = subject.concept.target;
  }
  const image = `data:${input.raster.mediaType};base64,${Buffer.from(input.raster.bytes).toString('base64')}`;
  const request = bankImageVisionRequest(
    numbered,
    input.language,
    image,
    target,
    input.supportsStaticImageAnnotations
  );
  const response = await runWithWorkflowAiCallAttribution(
    { decisionId: input.decisionId, role: 'studio-selection' },
    () =>
      generateStructuredOutput<unknown>({ ...request, model: input.model, signal: input.signal })
  );
  const choice = decodeImageChoice(response, input.supportsStaticImageAnnotations);
  if (choice?.chosen !== 1) return { aligned: false };
  const { asset, width, height, provenance } = input.approved;
  const draft = imageAnnotationScene({
    annotation: choice.annotation,
    image: { ...provenance, width, height },
    narration: input.narration,
    phrases,
    decisionId: input.decisionId,
    supportsStaticImageAnnotations: input.supportsStaticImageAnnotations,
  });
  if (!draft.scene) return { aligned: true };
  const mediaType = z.enum(['image/jpeg', 'image/png', 'image/webp']).safeParse(asset.mediaType);
  if (!mediaType.success) return { aligned: false };
  const scene: GeometryLessonScene = {
    ...draft.scene,
    geometryStudio: {
      id: 'image-annotate',
      asset: { ...asset, mediaType: mediaType.data },
      spec: draft.spec,
    },
  };
  return findLessonSceneProblems(scene, undefined, input.narration).length
    ? { aligned: true }
    : { aligned: true, scene };
}
