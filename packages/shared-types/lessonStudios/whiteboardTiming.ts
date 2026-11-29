import type { SceneAnimationFrame, StudioNarrationCue } from '../lessonSceneAnimation';
import type { DiagramSpec } from './diagramSpec';
import { hasDeadStage, MAX_UNCOVERED_STAGE_MS, type StudioActiveWindow } from './layoutValidation';
import { MOVE } from './motionTiming';
import { namesLabel } from './studioBeatSync';
import { whiteboardStateAt } from './whiteboard';
import { drawingPartsAt } from './whiteboardDrawingSpec';

const MOVE_FRACTION = 0.8;
const FOCUS_PULSE_DEPTH = 0.25;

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
};

export function whiteboardTimeline(
  { cueTimes, durationMs }: SceneAnimationFrame,
  readerCues: readonly number[]
): WhiteboardTimeline | undefined {
  // A playback window can end before all the cues; it retains its existing mapped clock.
  if (cueTimes?.length === readerCues.length) return { starts: cueTimes, durationMs };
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

export function whiteboardHasDeadStage({
  spec,
  cues,
  starts,
  durationMs,
}: WhiteboardTimeline & { spec: DiagramSpec; cues: readonly StudioNarrationCue[] }) {
  const firstMeaningfulMs = starts[0];
  if (
    starts.length !== spec.beats.length ||
    starts.length !== cues.length ||
    firstMeaningfulMs === undefined ||
    !Number.isFinite(durationMs)
  )
    return true;
  const active: StudioActiveWindow[] = [];
  for (const [index, startMs] of starts.entries()) {
    const next = starts[index + 1] ?? durationMs;
    if (!Number.isFinite(startMs) || next <= startMs || startMs < 0) return true;
    const cue = cues[index];
    if (cue.hold && !validHold(spec, index, cue)) return true;
    // Visible ink keeps explaining the passage after the movement settles.
    if (hasVisiblePose(spec, index)) active.push({ startMs, endMs: next });
  }
  return hasDeadStage({ firstMeaningfulMs: active[0]?.startMs ?? Infinity, durationMs, active });
}
