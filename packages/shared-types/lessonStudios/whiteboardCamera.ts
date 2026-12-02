import type { StudioViewport } from './chartDimensions';
import { type LayoutBounds, MIN_TEXT_GAP_PX } from './layoutValidation';
import type { Point, VectorNode } from './vectorScene';

type CameraStop = { from: Point; to: Point };

function originRange(
  focus: readonly LayoutBounds[],
  viewport: StudioViewport,
  canvas: StudioViewport
): LayoutBounds {
  const padding = MIN_TEXT_GAP_PX;
  return {
    left: Math.max(0, ...focus.map(box => box.right + padding - viewport.width)),
    top: Math.max(0, ...focus.map(box => box.bottom + padding - viewport.height)),
    right: Math.min(canvas.width - viewport.width, ...focus.map(box => box.left - padding)),
    bottom: Math.min(canvas.height - viewport.height, ...focus.map(box => box.top - padding)),
  };
}

/** Every moving frame lies in the same valid range as both ends of its motion. */
export function planWhiteboardCamera(
  focuses: readonly (readonly LayoutBounds[])[],
  viewport: StudioViewport,
  canvas: StudioViewport,
  cues: readonly number[]
): CameraStop[] | undefined {
  const groups: { startsAt: number; count: number; focus: LayoutBounds[] }[] = [];
  for (const [index, focus] of focuses.entries()) {
    const startsAt = cues[index] ?? index;
    const group = groups.at(-1);
    if (group?.startsAt === startsAt) {
      group.count++;
      group.focus.push(...focus);
    } else groups.push({ startsAt, count: 1, focus: [...focus] });
  }
  const ranges = groups.map(({ focus }) => originRange(focus, viewport, canvas));
  const stops: CameraStop[] = [];
  for (const [index, range] of ranges.entries()) {
    const next = ranges[index + 1] ?? range;
    const left = Math.max(range.left, next.left);
    const top = Math.max(range.top, next.top);
    const right = Math.min(range.right, next.right);
    const bottom = Math.min(range.bottom, next.bottom);
    // At the cue boundary the same camera must contain the old and new focus.
    if (left > right || top > bottom) return;
    const from = stops.at(-1)?.to ?? [
      (range.left + range.right) / 2,
      (range.top + range.bottom) / 2,
    ];
    const stop: CameraStop = { from, to: [(left + right) / 2, (top + bottom) / 2] };
    for (let beat = 0; beat < groups[index].count; beat++) stops.push(stop);
  }
  return stops;
}

export function poseWhiteboardCamera(
  surface: VectorNode,
  { width, height }: StudioViewport,
  { from, to }: CameraStop,
  progress: number
) {
  const x = from[0] + (to[0] - from[0]) * progress;
  const y = from[1] + (to[1] - from[1]) * progress;
  surface.setAttribute('viewBox', `${x} ${y} ${width} ${height}`);
  for (const node of surface.children) {
    if (!node.label) continue;
    const { bounds } = node.glyphs();
    const anchorX = node.number('x');
    const anchorY = node.number('y');
    // Keep secondary labels whole as they pass the crop edge.
    if (
      anchorX + bounds.left < x ||
      anchorX + bounds.right > x + width ||
      anchorY + bounds.top < y ||
      anchorY + bounds.bottom > y + height
    )
      node.setAttribute('visibility', 'hidden');
    else node.removeAttribute('visibility');
  }
}
