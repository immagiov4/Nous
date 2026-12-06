import type { PlaybackMotionEvent, PlaybackRange } from '@shared/playback/lessonPlayback';
import type { alignedWordTimes } from '@shared/playback/playbackWordTiming';
import { type FormulaSpotlightData, resolveFormulaReferences } from '@shared/text/formulaSpotlight';
import {
  type CaptionRun,
  captionAnchorSpan,
  captionMotionEvents,
  captionRangeSpan,
  type TimedMotionEvent,
} from './stageMotion.ts';

export interface CaptionTimingClock {
  runs: readonly (Pick<CaptionRun, 'start' | 'width'> & Partial<Pick<CaptionRun, 'span'>>)[];
  width: number;
  bodyDuration: number;
  headingDuration: number;
  speechRanges: readonly PlaybackRange[];
  aligned?: ReturnType<typeof alignedWordTimes>;
  seekRevision: number;
  read: () => { blockTime: number };
}
type Span = { startMs: number; endMs: number };
export const CAPTION_FILL_LEAD_SECONDS = 0.6;
interface VisualTimingRequest {
  range?: PlaybackRange | null;
  anchors?: readonly string[];
  anchorRanges?: readonly PlaybackRange[];
  preferAlignedCues?: boolean;
}

interface TimingRequest {
  words?: readonly PlaybackRange[];
  anchors?: readonly string[];
  anchorRanges?: readonly PlaybackRange[];
  formula?: FormulaSpotlightData;
  events?: readonly PlaybackMotionEvent[];
  itemRanges?: readonly PlaybackRange[];
  visuals?: readonly VisualTimingRequest[];
  preferAlignedCues?: boolean;
}

function visualCaptionSpan(
  timing: Omit<Parameters<typeof captionRangeSpan>[0], 'range'>,
  { range, anchors, anchorRanges }: VisualTimingRequest
) {
  if (range) return captionRangeSpan({ ...timing, range });
  if (anchorRanges) {
    const cues = anchorRanges.map(range => captionRangeSpan({ ...timing, range }));
    return { startMs: cues[0].startMs, endMs: Math.max(...cues.map(cue => cue.endMs)) };
  }
  return anchors ? captionAnchorSpan({ ...timing, anchors }) : undefined;
}

function prefersNewAlignment(
  previous: CaptionTimingClock | undefined,
  current: CaptionTimingClock,
  request: TimingRequest
) {
  const adoptedAlignment = current.aligned && !previous?.aligned;
  return (index: number) =>
    adoptedAlignment && (request.preferAlignedCues || request.visuals?.[index]?.preferAlignedCues);
}

function indexAcousticOnsets(spans: readonly (Span | undefined)[]) {
  // A later word with an earlier onset always wins. Keep only the onsets that can win.
  const acousticOnsets: (Span & { wordIndex: number })[] = [];
  for (let wordIndex = spans.length - 1; wordIndex >= 0; wordIndex--) {
    const span = spans[wordIndex];
    const last = acousticOnsets.at(-1);
    if (span && !Number.isNaN(span.startMs) && (!last || span.startMs < last.startMs))
      acousticOnsets.push({ ...span, wordIndex });
  }
  return acousticOnsets.reverse();
}

/** Passage-scoped acoustic timing. A new clock refreshes spans before retaining heard boundaries.
 * Range spans use absolute passage milliseconds, so paragraph progress can share this mapping.
 */
export function createCaptionTiming(speech: string, request: TimingRequest) {
  const hasCueAnchors = Boolean(request.anchors || request.anchorRanges);
  let fillBoundary = 0;
  let previousFillTime = 0;
  // Presentation can complete before an acoustic boundary is eligible for retention.
  const completedWords = new Set<number>();
  let acousticOnsets: ReturnType<typeof indexAcousticOnsets> = [];
  let reachedWord: number | undefined;
  let spokenWord: number | undefined;
  let previous: CaptionTimingClock | undefined;
  let result: {
    spans: (Span | undefined)[];
    events: TimedMotionEvent[];
    cueTimes?: number[];
    cueEndTimes?: number[];
  } = {
    spans: [],
    events: [],
  };
  let transition:
    | { reason: 'initial' | 'refresh' | 'seek'; heardMs: number; retained: number }
    | undefined;
  return {
    read(current: CaptionTimingClock, blockTime?: number) {
      if (current === previous) return result;
      const timing = {
        speech,
        speechRanges: current.speechRanges,
        runs: current.runs,
        width: current.width,
        feather: 0,
        duration: current.bodyDuration,
        startOffset: current.headingDuration,
        aligned: current.aligned,
      };
      let spans: (Span | undefined)[] =
        request.anchorRanges?.map(range => captionRangeSpan({ ...timing, range })) ?? [];
      if (request.anchors)
        spans = request.anchors.map(anchor => captionAnchorSpan({ ...timing, anchors: [anchor] }));
      if (request.formula && request.anchors) {
        spans = request.formula.symbols.map(() => ({
          startMs: Number.POSITIVE_INFINITY,
          endMs: Number.NEGATIVE_INFINITY,
        }));
        for (const reference of resolveFormulaReferences(request.formula, speech))
          spans[reference.index] = captionAnchorSpan({ ...timing, anchors: [reference.anchor] });
      }
      if (request.visuals) spans = request.visuals.map(visual => visualCaptionSpan(timing, visual));
      if (request.words) {
        const direct = request.words === current.speechRanges && !current.aligned;
        spans = request.words.map((range, index) =>
          captionRangeSpan({ ...timing, range, wordIndex: direct ? index : undefined })
        );
      }
      acousticOnsets = indexAcousticOnsets(spans);
      let events = request.itemRanges
        ? request.itemRanges.map((range, index): TimedMotionEvent => {
            const span = captionRangeSpan({ ...timing, range });
            return {
              effect: 'focus',
              targets: [`item:${index}`],
              quote: '',
              atMs: span.startMs,
              durationMs: span.endMs - span.startMs,
              sustainFocus: true,
            };
          })
        : captionMotionEvents({ ...timing, events: request.events ?? [] });
      const heardMs = (blockTime ?? current.read().blockTime) * 1000;
      const retain = previous?.seekRevision === current.seekRevision;
      const prefersAlignedSpan = prefersNewAlignment(previous, current, request);
      let retained = 0;
      const boundary = (before: number | undefined, next: number, keep = retain) => {
        if (keep && before !== undefined && before <= heardMs) {
          retained++;
          return before;
        }
        return next;
      };
      spans = spans.map((span, index) => {
        if (!span) return span;
        // Whiteboard windows and marks switch clocks together when alignment arrives.
        const keep = retain && !prefersAlignedSpan(index);
        const before = result.spans[index];
        return {
          startMs: boundary(before?.startMs, span.startMs, keep),
          endMs: boundary(before?.endMs, span.endMs, keep),
        };
      });
      events = events.map((event, index) => {
        const before = result.events[index];
        const atMs = boundary(before?.atMs, event.atMs);
        return {
          ...event,
          atMs,
          // Preserve the pre-extraction rule, including equal onsets that are still future.
          durationMs: retain && before?.atMs === atMs ? before.durationMs : event.durationMs,
        };
      });
      let reason: 'initial' | 'refresh' | 'seek' = 'initial';
      if (retain) reason = 'refresh';
      else if (previous) reason = 'seek';
      if (current.seekRevision !== (previous?.seekRevision ?? 0)) {
        fillBoundary = heardMs / 1000;
        completedWords.clear();
      }
      transition = {
        reason,
        heardMs,
        retained,
      };
      previous = current;
      result = {
        spans,
        events,
        cueTimes: hasCueAnchors
          ? spans.map(span => {
              if (!span) throw new Error('Anchor timing must exist');
              return span.startMs;
            })
          : undefined,
        cueEndTimes: hasCueAnchors
          ? spans.map(span => {
              if (!span) throw new Error('Anchor timing must exist');
              return span.endMs;
            })
          : undefined,
      };
      return result;
    },
    /** Presentation lead never changes acoustic scene cues or advances a paused seek target. */
    fill(current: CaptionTimingClock, time = current.read().blockTime, rate = 1): number[] {
      if (time === 0 && previousFillTime > 0) {
        completedWords.clear();
        fillBoundary = 0;
      }
      previousFillTime = time;
      const { spans } = this.read(current, time);
      const heardMs = time * 1000;
      let low = 0;
      let high = acousticOnsets.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (acousticOnsets[middle].startMs <= heardMs) low = middle + 1;
        else high = middle;
      }
      const lastOnset = acousticOnsets[low - 1];
      reachedWord = lastOnset?.wordIndex;
      spokenWord =
        lastOnset && (!current.aligned?.[0]?.hasExplicitEnd || heardMs < lastOnset.endMs)
          ? reachedWord
          : undefined;
      if (time < 0) return spans.map(() => 0);
      const lead = Math.min(CAPTION_FILL_LEAD_SECONDS * rate, Math.max(0, time - fillBoundary));
      const presentedMs = Math.max(0, time + lead) * 1000;
      return spans.map((span, index) => {
        if (!span) throw new Error('Caption word timing must exist');
        if (completedWords.has(index)) return 1;
        if (presentedMs >= span.endMs) {
          completedWords.add(index);
          return 1;
        }
        if (span.endMs === span.startMs) return 0;
        return Math.max(0, Math.min(1, (presentedMs - span.startMs) / (span.endMs - span.startMs)));
      });
    },
    reachedWord: () => reachedWord,
    spokenWord: () => spokenWord,
    /** Latest refresh only; no narration, word data, DOM references or accumulated history. */
    snapshot: () => transition,
  };
}
