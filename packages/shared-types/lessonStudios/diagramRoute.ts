import type { LayoutBounds } from './layoutValidation';
import type { Point } from './vectorScene';

export function crossesLabel(from: Point, to: Point, bounds: LayoutBounds, clearance: number) {
  let start = 0;
  let end = 1;
  for (const [origin, destination, low, high] of [
    [from[0], to[0], bounds.left - clearance, bounds.right + clearance],
    [from[1], to[1], bounds.top - clearance, bounds.bottom + clearance],
  ]) {
    const distance = destination - origin;
    if (distance === 0) {
      if (origin < low || origin > high) return false;
      continue;
    }
    const near = (low - origin) / distance;
    const far = (high - origin) / distance;
    start = Math.max(start, Math.min(near, far));
    end = Math.min(end, Math.max(near, far));
    if (start > end) return false;
  }
  return true;
}

export function pointOnPath(points: readonly [Point, Point, ...Point[]], progress: number): Point {
  const segments = points.slice(1).map((to, index) => {
    const from = points[index];
    return { from, to, length: Math.hypot(to[0] - from[0], to[1] - from[1]) };
  });
  let remaining = progress * segments.reduce((sum, segment) => sum + segment.length, 0);
  for (const { from, to, length } of segments) {
    if (remaining <= length && length > 0) {
      const fraction = remaining / length;
      return [from[0] + (to[0] - from[0]) * fraction, from[1] + (to[1] - from[1]) * fraction];
    }
    remaining -= length;
  }
  return points[points.length - 1];
}
