import { createHash } from 'node:crypto';

import {
  appendStudioSpeech,
  getPlaybackFormulaSources,
  type LessonPlayback,
  type LessonPlaybackBlock,
  type PlaybackContentBlock,
  type PlaybackRange,
  type PlaybackTextSpan,
  playbackSpeechKey,
  projectLessonPlayback,
  resolvePlaybackNarration,
} from '@shared/playback/lessonPlayback';
import {
  hasPreparedVisualSections,
  playbackVisualSections,
} from '@shared/playback/playbackVisualSections';
import {
  buildProjectAssetPlaceholder,
  isValidProjectLessonVisual,
  lessonSceneImageAsset,
  type PlaybackPanelSourceRange,
  type ProjectLessonVisual,
} from '@shared/project/projectAsset';

import { canonicalJson } from '../../workflows/shared/schemaFingerprint.js';
import type { LearningPlanNodeSnapshot, ProjectSnapshot } from '../persistence/types.js';

export const lessonPlaybackContent = (
  section: LearningPlanNodeSnapshot
): readonly PlaybackContentBlock[] => {
  if (Array.isArray(section.contentBlocks)) return section.contentBlocks;
  if (typeof section.content === 'string') return [{ type: 'markdown', markdown: section.content }];
  return [];
};

/** Asset content, rather than its project-local ID, keeps imported playback reusable. */
const visualContent = (visual: ProjectLessonVisual) => {
  // Historical lessons preserve visuals whose kind and code have no render wrapper.
  if (!Object.hasOwn(visual, 'render')) return visual;
  const render = visual.render;
  if (render.kind === 'image')
    return { ...visual, render: { ...render, asset: { ...render.asset, id: render.asset.hash } } };
  if (render.kind !== 'html') return visual;
  let code = render.code;
  for (const asset of render.embeddedAssets) {
    code = code.replaceAll(
      buildProjectAssetPlaceholder(asset.id),
      buildProjectAssetPlaceholder(asset.hash)
    );
  }
  return {
    ...visual,
    render: {
      ...render,
      code,
      embeddedAssets: render.embeddedAssets.map(asset => ({ ...asset, id: asset.hash })),
    },
  };
};

export const lessonPlaybackVisuals = (
  section: LearningPlanNodeSnapshot,
  referenced = projectLessonPlayback(lessonPlaybackContent(section)).referencedVisualIds
): ProjectLessonVisual[] => {
  return (
    Array.isArray(section.generatedVisuals)
      ? (section.generatedVisuals as ProjectLessonVisual[])
      : []
  )
    .filter(visual => referenced.has(visual.id))
    .sort((a, b) => a.id.localeCompare(b.id));
};

const lessonPlaybackKey = (
  section: LearningPlanNodeSnapshot,
  projection: ReturnType<typeof projectLessonPlayback>,
  visuals = lessonPlaybackVisuals(section, projection.referencedVisualIds)
): string => {
  return createHash('sha256')
    .update(
      canonicalJson({
        contentBlocks: projection.contentBlocks,
        ...(projection.hasLegacyVisuals
          ? { visualProjection: projection.blocks.map(block => block.visuals) }
          : {}),
        ...(projection.hasAnnotations
          ? {
              speechProjection: projection.blocks.map(block => block.speech),
            }
          : {}),
        generatedVisuals: visuals.map(visualContent),
        lastGenerationRunId: section.lastGenerationRunId ?? null,
        title: typeof section.title === 'string' ? section.title : '',
        description: typeof section.description === 'string' ? section.description : '',
      })
    )
    .digest('hex');
};

export const buildLessonPlaybackKey = (section: LearningPlanNodeSnapshot): string =>
  lessonPlaybackKey(section, projectLessonPlayback(lessonPlaybackContent(section)));

// A portable panel belongs to this occurrence of the passage and its source narration.
export const playbackPassageKey = ({ id, speech }: LessonPlaybackBlock): string =>
  createHash('sha256')
    .update(canonicalJson([id, speech]))
    .digest('hex');

type RangeEdge = keyof PlaybackRange;

const isAtomicPlaybackSpan = (span: PlaybackTextSpan): boolean =>
  Boolean(span.math || span.fencedCode || span.source.start === span.source.end);

/** Keep portable section edges on authored text, including whole formulas and fenced spans. */
export function anchorPlaybackPanelRange(
  narration: LessonPlaybackBlock,
  range: PlaybackRange
): PlaybackPanelSourceRange | undefined {
  const { spans } = narration;
  const first = spans.find(
    span => span.speech.start <= range.start && range.start < span.speech.end
  );
  const last = spans.find(span => span.speech.start < range.end && range.end <= span.speech.end);
  if (!first || !last) return undefined;
  const anchor = (span: PlaybackTextSpan, edge: RangeEdge) => ({
    sourceBlockIndex: span.sourceBlockIndex,
    offset: span.source[edge] + (isAtomicPlaybackSpan(span) ? 0 : range[edge] - span.speech[edge]),
  });
  return { start: anchor(first, 'start'), end: anchor(last, 'end') };
}

function projectPlaybackPanelRange(
  narration: LessonPlaybackBlock,
  sourceRange: PlaybackPanelSourceRange
): PlaybackRange | undefined {
  const { spans } = narration;
  const project = (edge: RangeEdge) => {
    const { sourceBlockIndex, offset } = sourceRange[edge];
    const matches = ({ sourceBlockIndex: index, source }: PlaybackTextSpan) => {
      if (index !== sourceBlockIndex) return false;
      if (source.start === source.end) return offset === source.start;
      return edge === 'start'
        ? source.start <= offset && offset < source.end
        : source.start < offset && offset <= source.end;
    };
    const span = spans.filter(matches).at(edge === 'start' ? 0 : -1);
    if (span)
      return span.speech[edge] + (isAtomicPlaybackSpan(span) ? 0 : offset - span.source[edge]);
  };
  const start = project('start');
  const end = project('end');
  if (start !== undefined && end !== undefined && start < end) return { start, end };
}

function savedBankPanelRange(
  { range, sourceRange }: NonNullable<ProjectLessonVisual['playbackPassage']>,
  narration: LessonPlaybackBlock,
  sources: readonly PlaybackContentBlock[]
): PlaybackRange | undefined {
  if (sourceRange) return projectPlaybackPanelRange(narration, sourceRange);
  if (!range || range.end > narration.speech.length) return undefined;
  // Legacy offsets are reusable when they still agree with the current section boundaries.
  const expected = playbackVisualSections(narration, sources);
  if (
    !expected.length ||
    expected.some(section => section.range.start === range.start && section.range.end === range.end)
  )
    return range;
}

function restoreBankPanelPreparation(
  block: LessonPlaybackBlock,
  panels: readonly ProjectLessonVisual[],
  sources: readonly PlaybackContentBlock[]
): LessonPlaybackBlock {
  if (!panels.length || block.prepared?.scene || block.prepared?.textOnlyRanges?.length)
    return block;
  const key = playbackPassageKey(block);
  const passagePanels = panels.filter(panel => panel.playbackPassage?.key === key);
  if (!passagePanels.length) return block;
  const narration = resolvePlaybackNarration(block);
  const sections = [];
  for (const { playbackPassage, render } of passagePanels) {
    if (!playbackPassage || render.kind !== 'scene') continue;
    if (!playbackPassage.range && !playbackPassage.sourceRange)
      return { ...block, prepared: { ...block.prepared, motion: [], scene: render.scene } };
    const range = savedBankPanelRange(playbackPassage, narration, sources);
    if (range) sections.push({ range, scene: render.scene });
  }
  if (!sections.length) return block;
  sections.sort((a, b) => a.range.start - b.range.start);
  const restored = {
    ...block,
    prepared: { ...block.prepared, motion: [], sections },
  };
  if (hasPreparedVisualSections(restored, sources)) restored.prepared.scene = sections[0].scene;
  return restored;
}

/** Index passages before applying the recorded pronunciations and fence decisions. */
function passageSourceKey(block: LessonPlaybackBlock) {
  // Historical recordings could have silent formulas in authored Markdown but no speech marker.
  const markdownFormulas = getPlaybackFormulaSources({ ...block, spans: [] });
  return JSON.stringify([
    playbackSpeechKey(block.speech),
    markdownFormulas.length ? markdownFormulas : getPlaybackFormulaSources(block),
    block.spans.flatMap(span => (span.fencedCode ? [span.fencedCode.markdown] : [])),
  ]);
}

function spansForRecording(
  block: LessonPlaybackBlock,
  spokenMath: NonNullable<LessonPlaybackBlock['prepared']>['spokenMath']
) {
  if (!spokenMath) return block.spans;
  const formulas = new Set(spokenMath.map(entry => entry.formula));
  return block.spans.filter(span => !span.math || formulas.has(span.math));
}

function carryRecording(block: LessonPlaybackBlock, saved: LessonPlaybackBlock) {
  const { spokenMath, fencedCode } = saved.prepared ?? {};
  const fences = block.spans.flatMap(span => (span.fencedCode ? [span.fencedCode] : []));
  if (fences.length && !fencedCode) return block;
  const prepared = {
    motion: [],
    ...(spokenMath && { spokenMath }),
    ...(fencedCode && {
      fencedCode: fencedCode.map((decision, index) => ({
        ...decision,
        visualIndex: fences[index].visualIndex,
      })),
    }),
  };
  const candidate = { ...block, prepared, spans: spansForRecording(block, spokenMath) };
  try {
    if (
      playbackSpeechKey(resolvePlaybackNarration(saved).speech) ===
      playbackSpeechKey(resolvePlaybackNarration(candidate).speech)
    )
      return { ...candidate, audio: saved.audio };
  } catch {
    // A recording's pronunciations may no longer cover the current narration occurrences.
    return block;
  }
  return block;
}

function reusePassageRecordings(
  blocks: readonly LessonPlaybackBlock[],
  saved: LessonPlayback,
  sectionId: LearningPlanNodeSnapshot['id']
) {
  const bySource = new Map<string, LessonPlaybackBlock[]>();
  // Match repeated passages in order, even when a preceding edit shifts their block IDs.
  for (let index = saved.blocks.length - 1; index >= 0; index--) {
    const block = saved.blocks[index];
    const key = passageSourceKey(block);
    const matches = bySource.get(key);
    if (matches) matches.push(block);
    else bySource.set(key, [block]);
  }
  const updated = blocks.map(block => {
    const savedBlock = bySource.get(passageSourceKey(block))?.pop();
    return savedBlock?.audio.length ? carryRecording(block, savedBlock) : block;
  });
  const reusedPassages = updated.filter(block => block.audio.length).length;
  console.info('[lesson-playback] Reconciled recordings across lesson revisions.', {
    sectionId,
    reusedPassages,
    passagesWithoutRecording: blocks.length - reusedPassages,
    passagesWithWordEnds: updated.filter(block =>
      block.audio.some(
        audio => audio.wordAlignment?.status === 'aligned' && audio.wordAlignment.ends
      )
    ).length,
  });
  return updated;
}

export const readLessonPlayback = (section: LearningPlanNodeSnapshot): LessonPlayback => {
  const sources = lessonPlaybackContent(section);
  const projection = projectLessonPlayback(sources);
  const visuals = lessonPlaybackVisuals(section, projection.referencedVisualIds);
  const byId = new Map(visuals.map(visual => [visual.id, visual]));
  const lessonKey = lessonPlaybackKey(section, projection, visuals);
  const blocks = projection.blocks.map(block =>
    appendStudioSpeech(block, id => {
      const render = byId.get(id)?.render;
      return render?.kind === 'scene' ? render.scene : undefined;
    })
  );
  const panels = (Array.isArray(section.generatedVisuals) ? section.generatedVisuals : []).filter(
    (visual): visual is ProjectLessonVisual =>
      Boolean(
        visual?.playbackPassage &&
          isValidProjectLessonVisual(visual) &&
          visual.render.kind === 'scene' &&
          lessonSceneImageAsset(visual.render.scene)
      )
  );
  const playback = section.playback;
  let restored = blocks;
  if (playback && playback.lessonKey !== lessonKey) {
    restored = reusePassageRecordings(blocks, playback, section.id);
  } else if (playback) {
    const saved = new Map(playback.blocks.map(block => [block.id, block]));
    restored = blocks.map(block => {
      const prepared = saved.get(block.id);
      const needsFenceClassification =
        block.spans.some(span => span.fencedCode) && !prepared?.prepared?.fencedCode;
      return prepared?.speech === block.speech && !needsFenceClassification
        ? {
            ...block,
            spans: spansForRecording(block, prepared.prepared?.spokenMath),
            prepared: prepared.prepared,
            audio: prepared.audio,
          }
        : block;
    });
  }
  return {
    version: 1,
    lessonKey,
    blocks: restored.map(block => restoreBankPanelPreparation(block, panels, sources)),
  };
};

/** Preserve server recordings on ordinary client saves and scope visual preparation to the revision. */
export const reconcileLessonPlayback = (
  snapshot: ProjectSnapshot,
  previous: ProjectSnapshot | null,
  playbackWrite = false
): void => {
  const plan = snapshot.learningPlan;
  if (!plan) return;
  const previousPlan = previous?.learningPlan;
  const previousById = new Map<string, LearningPlanNodeSnapshot>();
  // The first eligible module lesson takes precedence over a top-level lesson with the same ID.
  for (const section of [
    ...(previousPlan?.modules ?? []).flatMap(module => module.children ?? []),
    ...(previousPlan?.sections ?? []),
  ]) {
    if (section.id && section.kind !== 'exercise' && !previousById.has(section.id)) {
      previousById.set(section.id, section);
    }
  }
  const reconcile = (section: LearningPlanNodeSnapshot): LearningPlanNodeSnapshot => {
    if (section.kind === 'exercise' || !section.id) return section;
    const before = previousById.get(section.id);
    if (!section.playback && !before?.playback) return section;
    const key = buildLessonPlaybackKey(section);
    let playback = playbackWrite ? section.playback : before?.playback;
    // Only the server prepares playback: ordinary writes keep the stored data and never accept
    // client-supplied playback, including on a new project or section.
    if (playback?.lessonKey !== key) {
      const refreshed =
        !playbackWrite && playback ? readLessonPlayback({ ...section, playback }) : undefined;
      playback = refreshed?.blocks.some(block => block.audio.length) ? refreshed : undefined;
    }
    const { playback: _previousPlayback, ...rest } = section;
    return playback ? { ...rest, playback } : rest;
  };
  snapshot.learningPlan = {
    ...plan,
    ...(plan.sections ? { sections: plan.sections.map(reconcile) } : {}),
    ...(plan.modules
      ? {
          modules: plan.modules.map(module => ({
            ...module,
            children: module.children?.map(reconcile),
          })),
        }
      : {}),
  };
};
