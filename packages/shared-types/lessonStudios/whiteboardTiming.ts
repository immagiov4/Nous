import type { SceneAnimationFrame, StudioNarrationCue } from '../playback/lessonSceneAnimation';
import type { DiagramSpec } from './diagramSpec';
import { hasDeadStage, MAX_UNCOVERED_STAGE_MS, type StudioActiveWindow } from './layoutValidation';
import { MOVE } from './motionTiming';
import { namesLabel } from './studioBeatSync';
import { whiteboardStateAt } from './whiteboard';
import { drawingPartsAt } from './whiteboardDrawingSpec';

const MOVE_FRACTION = 0.8;
const FOCUS_PULSE_DEPTH = 0.25;
const MAX_WHITEBOARD_LEAD_IN_MS = 6_000;

export function whiteboardMotionDuration(startMs: number, endMs: number) {
  return Math.min(MOVE.duration * 1_000, (endMs - startMs) * MOVE_FRACTION);
}

export function whiteboardFocusOpacity(elapsedMs: number, settledMs: number, nextMs: number) {
  const start = settledMs + MAX_UNCOVERED_STAGE_MS;
  const end = Math.min(nextMs, start + MOVE.duration * 1000);
  if (elapsedMs <= start || elapsedMs >= end) return 1;
  return 1 - FOCUS_PULSE_DEPTH * Math.sin((Math.PI * (elapsedMs - start)) / (end - start));
}

export type WhiteboardTimeline = {
  starts: readonly number[];
  durationMs: number;
  pastCueCount?: number;
};

export function whiteboardTimeline({
  cueTimes,
  durationMs,
  pastCueCount,
}: SceneAnimationFrame): WhiteboardTimeline | undefined {
  // A clipped recording supplies only the cues that can play in its window.
  if (cueTimes) return { starts: cueTimes, durationMs, pastCueCount };
}

function validHold(spec: DiagramSpec, index: number, cue: StudioNarrationCue) {
  const { anchor, hold } = cue;
  if (!hold || !namesLabel(anchor, hold)) return false;
  if (spec.kind === 'drawing') {
    const hidden = spec.beats[index].hide ?? [];
    return (
      drawingPartsAt(spec, index - 1).filter(
        part => 'text' in part && part.text === hold && !hidden.includes(part.id)
      ).length === 1
    );
  }
  const state = whiteboardStateAt(spec, index - 1);
  const action = spec.beats[index];
  return (
    [...state.labels].filter(
      ([id, label]) =>
        state.revealed.has(id) &&
        label === hold &&
        (action.kind !== 'replace' || action.target !== id)
    ).length === 1
  );
}

function hasVisiblePose(spec: DiagramSpec, index: number) {
  return spec.kind === 'drawing'
    ? drawingPartsAt(spec, index).length > 0
    : whiteboardStateAt(spec, index).revealed.size > 0;
}

function validCueWindow(startMs: number, endMs: number, allowSharedOnset: boolean) {
  return (
    Number.isFinite(startMs) &&
    startMs >= 0 &&
    (endMs > startMs || (endMs === startMs && allowSharedOnset))
  );
}

export function whiteboardHasDeadStage({
  spec,
  cues,
  starts,
  durationMs,
  allowPartial = false,
}: WhiteboardTimeline & {
  spec: DiagramSpec;
  cues: readonly StudioNarrationCue[];
  allowPartial?: boolean;
}) {
  const firstMeaningfulMs = starts[0];
  const clipped = starts.length < cues.length;
  const whiteboard = spec.kind === 'whiteboard';
  if (
    spec.beats.length !== cues.length ||
    starts.length > cues.length ||
    (!allowPartial && clipped) ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0
  )
    return true;
  const maxLeadInMs = whiteboard ? MAX_WHITEBOARD_LEAD_IN_MS : undefined;
  if (firstMeaningfulMs === undefined)
    return !allowPartial || durationMs > (maxLeadInMs ?? Infinity);
  // Freeform drawings retain their existing clipped-window policy.
  const windowStart = clipped && !whiteboard ? firstMeaningfulMs : 0;
  const allowSharedOnset = allowPartial || whiteboard;
  const active: StudioActiveWindow[] = [];
  for (const [index, startMs] of starts.entries()) {
    const next = starts[index + 1] ?? durationMs;
    // Distinct words can share one recorded onset.
    if (!validCueWindow(startMs, next, allowSharedOnset && index + 1 < starts.length)) return true;
    const cue = cues[index];
    if (cue.hold && !validHold(spec, index, cue)) return true;
    // Visible ink keeps explaining the passage after the movement settles.
    if (hasVisiblePose(spec, index))
      active.push({ startMs: startMs - windowStart, endMs: next - windowStart });
  }
  return hasDeadStage({
    firstMeaningfulMs: active[0]?.startMs ?? Infinity,
    durationMs: durationMs - windowStart,
    active,
    maxLeadInMs,
  });
}
