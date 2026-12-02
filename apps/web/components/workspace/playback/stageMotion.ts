import { MAX_STUDIO_CUE_LAG_MS } from '@shared/lessonStudios/traceTiming';
import {
  type LessonPlaybackBlock,
  type PlaybackMotionEvent,
  type PlaybackRange,
  type PlaybackVisual,
  plannedStudioNarration,
} from '@shared/playback/lessonPlayback';
import {
  type AnimatedLessonScene,
  isAnimatedLessonScene,
  isStudioLessonScene,
  type LessonScene,
} from '@shared/playback/lessonScene';
import {
  cueTimes,
  playbackMode,
  type StudioNarrationCue,
  studioCueOffset,
} from '@shared/playback/lessonSceneAnimation';
import {
  alignedRangeTime,
  type alignedWordTimes,
  narrationWords,
} from '@shared/playback/playbackWordTiming';
import { type FormulaSpotlightData, resolveFormulaReferences } from '@shared/text/formulaSpotlight';

export const MOTION_TIMING = { transitionMs: 420, stepMs: 2400, holdMs: 1600, maxFocusMs: 4000 };
const REVEAL_DURATION_MS = 700;
const ITEM_SELECTORS: Record<string, string> = {
  steps: '.sequence>li',
  timeline: '.sequence>li',
  checklist: '.sequence>li',
  hypothesis: '.sequence>li',
  causal: '.cause',
  roles: '.roles>section',
  layers: '.nested-layers section',
  source: '.source-profile .concept,.source dl>div',
  number: '.big-number',
};
const CONCEPT_ITEM_SELECTORS = { roles: ITEM_SELECTORS.roles, featured: ITEM_SELECTORS.source };

const sceneItemSelector = ({ type, conceptLayout }: LessonScene) => {
  if (type === 'concepts' && (conceptLayout === 'roles' || conceptLayout === 'featured'))
    return CONCEPT_ITEM_SELECTORS[conceptLayout];
  return ITEM_SELECTORS[type] ?? '.visual-content .concept';
};
export interface CaptionRun {
  span: HTMLElement;
  start: number;
  width: number;
}
export interface TimedMotionEvent extends PlaybackMotionEvent {
  atMs: number;
  durationMs: number;
  readonly sustainFocus?: boolean;
}

/** Fill the gaps between spoken anchors without reordering authored cards. */
function authoredVisualStarts(
  spans: readonly ({ startMs: number } | undefined)[],
  duration: number
) {
  let previousIndex = 0;
  const opening = (spans[0]?.startMs ?? 0) / 1000;
  let previousTime = opening >= 0 && opening < duration ? opening : 0;
  const starts: number[] = [];
  for (let index = 1; index <= spans.length; index++) {
    const span = spans[index];
    const boundary = index === spans.length;
    const time = boundary ? duration : span && span.startMs / 1000;
    if (time === undefined || (!boundary && (time <= previousTime || time >= duration))) continue;
    for (let slot = previousIndex; slot < index; slot++) {
      const progress = (slot - previousIndex) / (index - previousIndex);
      starts.push(previousTime + progress * (time - previousTime));
    }
    previousIndex = index;
    previousTime = time;
  }
  return starts.map((start, index) => ({ start, index }));
}

/** The active card owns the interval up to the next activation, even before its first word. */
export function visualWindows(
  spans: readonly ({ startMs: number } | undefined)[],
  duration: number,
  hasPreparedSpotlight = false
) {
  const authoredSpans = hasPreparedSpotlight ? spans.slice(0, -1) : spans;
  const entirelyAnchored = authoredSpans.every(span => span !== undefined);
  const activations = entirelyAnchored
    ? authoredSpans.map((span, index) => ({ index, start: span.startMs / 1000 }))
    : authoredVisualStarts(authoredSpans, duration);
  if (hasPreparedSpotlight) {
    // The generated spotlight follows speech without changing the source cards' relative order.
    const index = authoredSpans.length;
    const span = spans[index];
    const start = span ? span.startMs / 1000 : (duration * index) / spans.length;
    activations.push({ index, start });
  }
  if (entirelyAnchored || hasPreparedSpotlight)
    activations.sort((left, right) => left.start - right.start || left.index - right.index);
  return activations.map(({ index, start }, position) => ({
    index,
    start: position === 0 ? 0 : start,
    end: Math.min(activations[position + 1]?.start ?? duration, duration),
  }));
}

/** Keep the normal card order and show a studio again for any cue spoken after its handoff. */
export function visualWindowAtTime(
  spans: readonly ({ startMs: number; endMs: number } | undefined)[],
  visualCount: number,
  cueOwners: readonly number[],
  duration: number,
  hasPreparedSpotlight = false
) {
  const windows = visualWindows(spans.slice(0, visualCount), duration, hasPreparedSpotlight);
  const presented = new Map(windows.map(window => [window.index, window]));
  const positionByOwner = new Map(windows.map((window, position) => [window.index, position]));
  const spoken = cueOwners.flatMap((owner, i) => {
    const span = spans[visualCount + i];
    const position = positionByOwner.get(owner);
    if (!span || position === undefined) return [];
    const start = span.startMs / 1000;
    if (start < windows[position].start) return [];
    const end = Math.min(
      duration,
      Math.max(span.endMs, span.startMs + MAX_STUDIO_CUE_LAG_MS) / 1000
    );
    return [{ owner, position, start, end }];
  });
  const incomingVisuals = windows.flatMap((window, position) => {
    const span = spans[window.index];
    return span ? [{ position, start: span.startMs / 1000, end: span.endMs / 1000 }] : [];
  });
  const competitors = [...spoken, ...incomingVisuals];
  // Discard a competing recall as a whole so the earlier card cannot return mid-phrase.
  const visibleCues = spoken.filter(
    cue =>
      !competitors.some(
        incoming =>
          incoming.position > cue.position && incoming.start < cue.end && cue.start < incoming.end
      )
  );
  for (const cue of visibleCues) {
    const window = presented.get(cue.owner);
    if (!window) throw new Error('Spoken cue requires a visual window');
    if (cue.start >= windows[cue.position].end && cue.end > window.end)
      presented.set(cue.owner, { ...window, end: cue.end });
  }
  return (time: number) => {
    const base = windows.find(window => time < window.end) ?? windows.at(-1);
    const cue = visibleCues.reduce<(typeof spoken)[number] | undefined>(
      (latest, candidate) =>
        candidate.start <= time &&
        time < candidate.end &&
        (!latest || candidate.start >= latest.start)
          ? candidate
          : latest,
      undefined
    );
    return base && presented.get(cue?.owner ?? base.index);
  };
}

/** Carry exact studio quotations through deterministic narration insertions. */
export function studioCaptionRanges(
  scene: LessonScene | null | undefined,
  block: LessonPlaybackBlock,
  {
    original = block,
    narrationOccurrence = 0,
    sectionRange,
  }: {
    original?: LessonPlaybackBlock;
    narrationOccurrence?: number;
    sectionRange?: PlaybackRange;
  } = {}
): PlaybackRange[] | undefined {
  if (!scene || !isStudioLessonScene(scene) || !scene.studioCues?.length) return undefined;
  if (sectionRange) return projectStudioCues(scene.studioCues, block, block, sectionRange);
  if (plannedStudioNarration(scene) !== undefined) {
    const span = block.spans
      .filter(
        ({ source, speech }) =>
          source.start === source.end &&
          block.speech.slice(speech.start + 1, speech.end) === scene.narration
      )
      .at(narrationOccurrence);
    if (!span) return undefined;
    const start = span.speech.start + 1;
    const ranges: PlaybackRange[] = [];
    for (const cue of scene.studioCues) {
      const offset = studioCueOffset(scene.narration, cue);
      if (offset < 0) return undefined;
      ranges.push({ start: start + offset, end: start + offset + cue.anchor.length });
    }
    return ranges;
  }
  const ranges = projectStudioCues(scene.studioCues, block, original);
  return (
    ranges ?? (original !== block ? projectStudioCues(scene.studioCues, block, block) : undefined)
  );
}

function projectStudioCues(
  cues: readonly StudioNarrationCue[],
  block: LessonPlaybackBlock,
  source: LessonPlaybackBlock,
  range?: PlaybackRange
): PlaybackRange[] | undefined {
  const speech = range ? source.speech.slice(range.start, range.end) : source.speech;
  try {
    cueTimes(speech, cues);
  } catch {
    return undefined;
  }
  function projectCharacter(offset: number, edge: 'start' | 'end') {
    if (source === block) return offset;
    const index = source.spans.findIndex(
      span => span.speech.start <= offset && offset < span.speech.end
    );
    const span = block.spans[index];
    if (!span) return undefined;
    const sourceSpan = source.spans[index];
    const replacement = block.speech.slice(span.speech.start, span.speech.end);
    if (
      sourceSpan.math &&
      replacement !== source.speech.slice(sourceSpan.speech.start, sourceSpan.speech.end)
    ) {
      const spokenFormula = replacement.trim();
      if (!spokenFormula) return undefined;
      // Character offsets inside a formula cannot address words in its spoken replacement.
      const start = span.speech.start + replacement.indexOf(spokenFormula);
      return edge === 'start' ? start : start + spokenFormula.length - 1;
    }
    const projected = span.speech.start + offset - sourceSpan.speech.start;
    return projected < span.speech.end ? projected : undefined;
  }
  const ranges: PlaybackRange[] = [];
  for (const cue of cues) {
    const offset = studioCueOffset(speech, cue) + (range?.start ?? 0);
    const start = projectCharacter(offset, 'start');
    const last = projectCharacter(offset + cue.anchor.length - 1, 'end');
    if (start === undefined || last === undefined || last < start) return undefined;
    ranges.push({ start, end: last + 1 });
  }
  return ranges;
}

/** Authored cards keep the occurrence identity already recorded by narration projection. */
export function visualSpeechRange(
  block: LessonPlaybackBlock,
  visual: PlaybackVisual,
  occurrence = 0
) {
  const visualIndex =
    visual.kind === 'markdown'
      ? (block.visuals
          .map((candidate, index) => ({ candidate, index }))
          .filter(
            ({ candidate }) =>
              candidate.kind === 'markdown' && candidate.markdown === visual.markdown
          )[occurrence]?.index ?? -1)
      : block.visuals.indexOf(visual);
  if (visualIndex < 0) return undefined;
  const fenced = block.spans.find(span => span.fencedCode?.visualIndex === visualIndex);
  if (fenced) return fenced.speech.end > fenced.speech.start ? fenced.speech : undefined;
  if (visual.kind !== 'markdown') return undefined;
  const sourceOccurrence = block.visuals
    .slice(0, visualIndex)
    .filter(
      previous => previous.kind === 'markdown' && previous.markdown === visual.markdown
    ).length;
  const span = block.spans.filter(span => span.math === visual.markdown)[sourceOccurrence];
  return span && span.speech.end > span.speech.start ? span.speech : undefined;
}

function firstCaptionWordAfter(
  ranges: readonly PlaybackRange[],
  offset: number,
  edge: 'start' | 'end'
) {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const word = ranges[middle];
    if (edge === 'start' ? word.start < offset : word.end <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function captionBoundaryWord(
  ranges: readonly PlaybackRange[],
  offset: number,
  end: boolean,
  wordIndex?: number
) {
  if (end) {
    if (
      wordIndex !== undefined &&
      ranges[wordIndex].start < offset &&
      (ranges[wordIndex + 1]?.start ?? Infinity) >= offset
    )
      return wordIndex;
    return Math.max(0, firstCaptionWordAfter(ranges, offset, 'start') - 1);
  }
  if (
    wordIndex !== undefined &&
    ranges[wordIndex].end > offset &&
    (ranges[wordIndex - 1]?.end ?? -Infinity) <= offset
  )
    return wordIndex;
  const index = firstCaptionWordAfter(ranges, offset, 'end');
  return index < ranges.length ? index : -1;
}

/** Project a saved narration range onto acoustic onsets or the voice estimate, preserving repeated occurrences. */
export function captionRangeSpan({
  range,
  speech,
  speechRanges,
  runs,
  width,
  feather,
  duration,
  aligned,
  startOffset = 0,
  wordIndex,
}: {
  range: PlaybackRange;
  speech: string;
  speechRanges: readonly PlaybackRange[];
  runs: readonly (Pick<CaptionRun, 'start' | 'width'> & Partial<Pick<CaptionRun, 'span'>>)[];
  width: number;
  feather: number;
  duration: number;
  aligned?: ReturnType<typeof alignedWordTimes>;
  startOffset?: number;
  wordIndex?: number;
}) {
  if (aligned) {
    const span = alignedRangeTime(aligned, range);
    return { startMs: span.start * 1000, endMs: span.end * 1000 };
  }
  const bodyStart = speechRanges[0]?.start ?? speech.length;
  let heading: ReturnType<typeof narrationWords> | undefined;
  const boundary = (offset: number, end: boolean) => {
    if (offset <= bodyStart) {
      heading ??= narrationWords(speech.slice(0, bodyStart));
      if (heading.length) {
        const index = firstCaptionWordAfter(heading, offset, end ? 'start' : 'end');
        return startOffset * (index / heading.length);
      }
    }
    const index = captionBoundaryWord(speechRanges, offset, end, wordIndex);
    const run = runs[index];
    if (!run) throw new Error('Visual narration range must cover caption words');
    return startOffset + ((run.start + (end ? run.width : 0)) / (width + feather)) * duration;
  };
  return { startMs: boundary(range.start, false) * 1000, endMs: boundary(range.end, true) * 1000 };
}

function animatedSceneCues(scene: AnimatedLessonScene) {
  if (isStudioLessonScene(scene)) return scene.studioCues;
  return scene.type === 'guided-path' ? scene.steps : scene.cues;
}

/** Visibility and animation must make the same all-or-nothing synchronization decision. */
export function sceneCaptionAnchors(
  scene: LessonScene | null | undefined,
  speech: string
): string[] | undefined {
  if (!scene) return undefined;
  let cues: readonly { readonly anchor?: string }[] | undefined;
  if (scene.type === 'formula-spotlight') {
    try {
      const anchors = resolveFormulaReferences(scene as FormulaSpotlightData, speech).map(
        reference => reference.anchor
      );
      return anchors.length ? anchors : undefined;
    } catch {
      return undefined;
    }
  } else if (isAnimatedLessonScene(scene) && playbackMode(scene) === 'text') {
    cues = animatedSceneCues(scene);
  }
  if (!cues) return undefined;
  try {
    cueTimes(speech, cues);
  } catch {
    return undefined;
  }
  return cues.map(cue => cue.anchor as string);
}

/** Resolves narration citations to acoustic onsets or the existing measured timing estimate. */
export function captionAnchorTimes({
  anchors,
  speech,
  speechRanges,
  runs,
  width,
  feather,
  duration,
  aligned,
  startOffset = 0,
}: {
  anchors: readonly string[];
  speech: string;
  speechRanges: readonly PlaybackRange[];
  runs: readonly (Pick<CaptionRun, 'start' | 'width'> & Partial<Pick<CaptionRun, 'span'>>)[];
  width: number;
  feather: number;
  duration: number;
  aligned?: ReturnType<typeof alignedWordTimes>;
  startOffset?: number;
}): number[] {
  return anchors.map(anchor => {
    const offset = speech.indexOf(anchor);
    if (offset < 0) throw new Error('Caption quotation must exist in speech');
    return captionRangeSpan({
      range: { start: offset, end: offset + anchor.length },
      speech,
      speechRanges,
      runs,
      width,
      feather,
      duration,
      aligned,
      startOffset,
    }).startMs;
  });
}

/** The complete quoted span on the recording clock, including its final spoken word. */
export function captionAnchorSpan(input: Parameters<typeof captionAnchorTimes>[0]) {
  const spans = input.anchors.map(anchor => {
    const start = input.speech.indexOf(anchor);
    if (start < 0) throw new Error('Caption quotation must exist in speech');
    return captionRangeSpan({ ...input, range: { start, end: start + anchor.length } });
  });
  return {
    startMs: Math.min(...spans.map(span => span.startMs)),
    endMs: Math.max(...spans.map(span => span.endMs)),
  };
}

/** Exact narration citations use acoustic onsets; missing alignment retains the width estimate. */
export function captionMotionEvents({
  events,
  speech,
  speechRanges,
  runs,
  width,
  feather,
  duration,
  aligned,
  startOffset,
}: {
  events: readonly PlaybackMotionEvent[];
  speech: string;
  speechRanges: readonly PlaybackRange[];
  runs: readonly (Pick<CaptionRun, 'start' | 'width'> & Partial<Pick<CaptionRun, 'span'>>)[];
  width: number;
  feather: number;
  duration: number;
  aligned?: ReturnType<typeof alignedWordTimes>;
  startOffset?: number;
}): TimedMotionEvent[] {
  const timed = events.map(event => {
    const offset = speech.indexOf(event.quote);
    if (offset < 0) throw new Error('Motion quotation must exist in speech');
    const span = captionRangeSpan({
      range: { start: offset, end: offset + event.quote.length },
      speech,
      speechRanges,
      runs,
      width,
      feather,
      duration,
      aligned,
      startOffset,
    });
    const spokenDurationMs = span.endMs - span.startMs;
    const durationMs =
      event.effect === 'reveal'
        ? REVEAL_DURATION_MS
        : Math.max(MOTION_TIMING.holdMs, spokenDurationMs);
    return { ...event, atMs: span.startMs, durationMs };
  });
  return timed.map(event => ({
    ...event,
    durationMs: Math.min(
      event.durationMs,
      (timed.find(next => next.atMs > event.atMs)?.atMs ?? ((startOffset ?? 0) + duration) * 1000) -
        event.atMs
    ),
  }));
}

export const smooth = (fraction: number) => {
  const time = Math.max(0, Math.min(1, fraction));
  return time * time * (3 - 2 * time);
};

function motionRiseMs(event: TimedMotionEvent) {
  return event.effect === 'reveal'
    ? event.durationMs
    : Math.min(
        MOTION_TIMING.transitionMs,
        Math.min(event.durationMs, MOTION_TIMING.maxFocusMs) / 2
      );
}

function focusDurationMs(event: TimedMotionEvent) {
  return event.sustainFocus
    ? event.durationMs
    : Math.min(event.durationMs, MOTION_TIMING.maxFocusMs);
}

/** Scrolling follows the spoken cue, including direct seeks, without following the focus fade. */
export function activeFocusCue(events: readonly TimedMotionEvent[], heardMs: number) {
  const targets = new Set<string>();
  let activeOnset = Number.NEGATIVE_INFINITY;
  for (const event of events) {
    if (
      event.effect === 'focus' &&
      event.atMs >= activeOnset &&
      event.atMs <= heardMs &&
      heardMs < event.atMs + focusDurationMs(event)
    ) {
      if (event.atMs > activeOnset) targets.clear();
      for (const id of event.targets) targets.add(id);
      activeOnset = event.atMs;
    }
  }
  return { onset: activeOnset, targets: [...targets] };
}

const processScrolls = new WeakMap<HTMLElement, AbortController>();
const scrollKeys = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

function releaseProcessScroll(scrollport: HTMLElement) {
  processScrolls.get(scrollport)?.abort();
  return processScrolls.delete(scrollport);
}

/** Interrupt only a pending programmatic scroll, leaving native input in control. */
export function stopProcessScroll(scrollport: HTMLElement) {
  if (releaseProcessScroll(scrollport)) {
    scrollport.scrollTo({ top: scrollport.scrollTop, behavior: 'instant' });
  }
}

function trackProcessScroll(scrollport: HTMLElement, destination: number) {
  const follow = new AbortController();
  processScrolls.set(scrollport, follow);
  const { signal } = follow;
  const stop = () => stopProcessScroll(scrollport);
  scrollport.addEventListener('wheel', stop, { signal, passive: true });
  scrollport.addEventListener('touchmove', stop, { signal, passive: true });
  scrollport.addEventListener(
    'scroll',
    () => {
      if (Math.abs(scrollport.scrollTop - destination) < 1) releaseProcessScroll(scrollport);
    },
    { signal, passive: true }
  );
  scrollport.addEventListener(
    'keydown',
    event => {
      if (scrollKeys.has(event.key)) stop();
    },
    { signal }
  );
}

function processFocusBounds(scrollport: HTMLElement, steps: readonly Element[]) {
  const viewport = scrollport.getBoundingClientRect();
  const scale = viewport.height / scrollport.offsetHeight;
  const height = scrollport.clientHeight;
  const bounds = steps
    .map(step => {
      const rect = step.getBoundingClientRect();
      return {
        top: (rect.top - viewport.top) / scale - scrollport.clientTop,
        bottom: (rect.bottom - viewport.top) / scale - scrollport.clientTop,
      };
    })
    .sort((a, b) => a.top - b.top);
  const top = bounds[0]?.top;
  if (top === undefined) return undefined;
  const bottom = Math.max(...bounds.map(step => step.bottom));
  if (bottom - top <= height) return { top, bottom };
  // If the group cannot fit, surface a hidden step before adjusting one already partly visible.
  return (
    bounds.find(step => step.bottom <= 0 || step.top >= height) ??
    bounds.find(step => step.top < 0 || step.bottom > height)
  );
}

/** Reveal the cue within its own process scrollport with one movement. */
export function revealProcessSteps(
  scrollport: HTMLElement,
  steps: readonly Element[],
  animate: boolean
) {
  const height = scrollport.clientHeight;
  const range = scrollport.scrollHeight - height;
  if (!height || range <= 0) return stopProcessScroll(scrollport);
  const bounds = processFocusBounds(scrollport, steps);
  if (!bounds) return stopProcessScroll(scrollport);
  const { top, bottom } = bounds;
  const overflow = bottom - height;
  const delta = top < 0 || (bottom - top > height && overflow > 0) ? top : Math.max(0, overflow);
  const destination = Math.min(
    range,
    Math.max(
      0,
      delta > 0 ? Math.ceil(scrollport.scrollTop + delta) : Math.floor(scrollport.scrollTop + delta)
    )
  );
  if (Math.abs(destination - scrollport.scrollTop) < 1) return stopProcessScroll(scrollport);
  releaseProcessScroll(scrollport);
  if (animate) trackProcessScroll(scrollport, destination);
  scrollport.scrollTo({ top: destination, behavior: animate ? 'smooth' : 'instant' });
}

type MotionStates = Map<string, { opacity: number; emphasis: number }>;

function applyMotionEvent(
  states: MotionStates,
  event: TimedMotionEvent,
  time: number,
  reduced: boolean,
  focusDelayMs: number
) {
  const eventTime = time - (event.effect === 'focus' ? focusDelayMs : 0);
  const rise = motionRiseMs(event);
  // Finish the enter fade at the voice cue, then hold and exit on its heard clock.
  if (eventTime < event.atMs - (reduced ? 0 : rise)) return;
  const strength = reduced ? 1 : smooth((eventTime - event.atMs + rise) / rise);
  const end = event.atMs + focusDurationMs(event);
  const emphasis = reduced ? 1 : strength * smooth((end - eventTime) / rise);
  for (const target of event.targets) {
    const state = states.get(target);
    if (!state) throw new Error(`Motion target is unavailable: ${target}`);
    if (event.effect === 'reveal') state.opacity = strength;
    if (event.effect === 'focus' && eventTime < end) state.emphasis = emphasis;
  }
}

/** Each frame is derived from time, including backward seeks (motion-player.mjs). */
export function motionStates(
  ids: readonly string[],
  events: readonly TimedMotionEvent[],
  time: number,
  reduced: boolean,
  focusDelayMs: number
) {
  const states: MotionStates = new Map();
  for (const id of ids) states.set(id, { opacity: 1, emphasis: 0 });
  events.forEach(event => {
    if (event.effect !== 'reveal') return;
    for (const target of event.targets) {
      const state = states.get(target);
      if (state) state.opacity = 0;
    }
  });
  for (const event of events) applyMotionEvent(states, event, time, reduced, focusDelayMs);
  return states;
}

/** Mermaid's authored node order identifies both flowchart nodes and sequence participants. */
function diagramElements(
  host: HTMLElement,
  diagram: NonNullable<LessonScene['diagram']>,
  sequence: boolean
) {
  const elements = new Map<string, (HTMLElement | SVGElement)[]>();
  const nodes = Array.from(
    host.querySelectorAll<SVGElement>(sequence ? '[data-et="participant"]' : 'g.node')
  );
  diagram.nodes.forEach((node, index) => {
    const matches = nodes.filter(element =>
      sequence ? element.dataset.id === `n${index}` : element.id.includes(`flowchart-n${index}-`)
    );
    if (matches.length) elements.set(`node:${node.id}`, matches);
  });
  const labels = host.querySelectorAll<SVGElement>('.messageText');
  host
    .querySelectorAll<SVGElement>(sequence ? '[data-et="message"]' : 'path.flowchart-link')
    .forEach((element, index) => {
      elements.set(
        `edge:${index}`,
        sequence && labels[index] ? [element, labels[index]] : [element]
      );
    });
  return elements;
}

export function sceneElements(host: HTMLElement, scene: LessonScene) {
  const elements = new Map<string, (HTMLElement | SVGElement)[]>();
  const structuredGroups = host.querySelectorAll<HTMLElement>(
    '[data-playback-group], [data-playback-panel]'
  );
  if (structuredGroups.length) {
    for (const element of structuredGroups) {
      const id =
        element.dataset.playbackPanel !== undefined
          ? `panel:${element.dataset.playbackPanel}`
          : `group:${element.dataset.playbackGroup}`;
      elements.set(id, [element]);
    }
    return elements;
  }
  const chartItems = host.querySelectorAll<HTMLElement | SVGElement>('[data-playback-item]');
  if (chartItems.length) {
    chartItems.forEach(element => {
      const id = `item:${element.dataset.playbackItem}`;
      const matching = elements.get(id);
      if (matching) matching.push(element);
      else elements.set(id, [element]);
    });
    return elements;
  }
  if (scene.type === 'matrix' || scene.type === 'heatmap' || scene.type === 'security')
    host.querySelectorAll<HTMLElement>('tbody>tr').forEach((element, index) => {
      elements.set(`row:${index}`, [element]);
    });
  else if (scene.diagram) {
    return diagramElements(host, scene.diagram, scene.type === 'sequence');
  } else {
    const grouped = scene.groups.length > 0;
    host
      .querySelectorAll<HTMLElement>(grouped ? '.groups>section' : sceneItemSelector(scene))
      .forEach((element, index) => {
        elements.set(`${grouped ? 'group' : 'item'}:${index}`, [element]);
      });
  }
  const relation = host.querySelector<HTMLElement>('.relation');
  if (relation) elements.set('relation', [relation]);
  return elements;
}
