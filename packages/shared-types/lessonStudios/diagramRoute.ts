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

type ReadonlyRoute = readonly Readonly<Point>[];
const INTERSECTION_EPSILON = 1e-8;
const direction = (a: Readonly<Point>, b: Readonly<Point>): Point => [b[0] - a[0], b[1] - a[1]];
const cross = (a: Point, b: Point) => a[0] * b[1] - a[1] * b[0];

function routeCrossings(first: ReadonlyRoute, second: ReadonlyRoute) {
  const points: Point[] = [];
  for (const [at, start] of first.slice(0, -1).entries()) {
    const along = direction(start, first[at + 1]);
    for (const [otherAt, otherStart] of second.slice(0, -1).entries()) {
      const otherAlong = direction(otherStart, second[otherAt + 1]);
      const determinant = cross(along, otherAlong);
      if (Math.abs(determinant) < INTERSECTION_EPSILON) continue;
      const between = direction(start, otherStart);
      const t = cross(between, otherAlong) / determinant;
      const u = cross(between, along) / determinant;
      const inSegment = (parameter: number) =>
        parameter >= -INTERSECTION_EPSILON && parameter <= 1 + INTERSECTION_EPSILON;
      if (!inSegment(t) || !inSegment(u)) continue;
      const firstTerminal =
        (at === 0 && t <= INTERSECTION_EPSILON) ||
        (at === first.length - 2 && t >= 1 - INTERSECTION_EPSILON);
      const secondTerminal =
        (otherAt === 0 && u <= INTERSECTION_EPSILON) ||
        (otherAt === second.length - 2 && u >= 1 - INTERSECTION_EPSILON);
      if (firstTerminal && secondTerminal) continue;
      const meeting: Point = [start[0] + t * along[0], start[1] + t * along[1]];
      if (!points.some(point => Math.hypot(...direction(point, meeting)) < INTERSECTION_EPSILON)) {
        points.push(meeting);
      }
    }
  }
  return points.length;
}

export function countRouteCrossings(routes: readonly ReadonlyRoute[]) {
  let crossings = 0;
  for (const [index, route] of routes.entries()) {
    for (const previous of routes.slice(0, index)) crossings += routeCrossings(previous, route);
  }
  return crossings;
}
