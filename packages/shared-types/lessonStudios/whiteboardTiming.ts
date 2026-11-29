import { type StudioNarrationCue, studioPhraseDuration } from '../lessonSceneAnimation';
import type { DiagramSpec } from './diagramSpec';
import { hasDeadStage, type StudioActiveWindow } from './layoutValidation';
import { MOVE } from './motionTiming';
import { namesLabel } from './studioBeatSync';
import { whiteboardStateAt } from './whiteboard';
import { drawingPartsAt } from './whiteboardDrawingSpec';

const MOVE_FRACTION = 0.8;

export function whiteboardMotionDuration(startMs: number, endMs: number) {
  return Math.min(MOVE.duration * 1_000, (endMs - startMs) * MOVE_FRACTION);
}

type WhiteboardTiming = {
  spec: DiagramSpec;
  cues: readonly StudioNarrationCue[];
  starts: readonly number[];
  durationMs: number;
  cueEnds?: readonly number[];
};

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

export function whiteboardHasDeadStage({
  spec,
  cues,
  starts,
  durationMs,
  cueEnds,
}: WhiteboardTiming) {
  const firstMeaningfulMs = starts[0];
  if (starts.length !== spec.beats.length || firstMeaningfulMs === undefined) return true;
  const active: StudioActiveWindow[] = [];
  for (const [index, startMs] of starts.entries()) {
    const next = starts[index + 1] ?? durationMs;
    if (next <= startMs || startMs < 0) return true;
    active.push({ startMs, endMs: startMs + whiteboardMotionDuration(startMs, next) });
    const cue = cues[index];
    if (!cue?.hold) continue;
    if (!validHold(spec, index, cue)) return true;
    const endMs = Math.min(next, cueEnds?.[index] ?? startMs + studioPhraseDuration(cue.anchor));
    active.push({ startMs, endMs });
  }
  return hasDeadStage({ firstMeaningfulMs, durationMs, active });
}
