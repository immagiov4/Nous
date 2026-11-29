import type { Point } from './vectorScene';

type CurvePart = [Point, Point, Point, Point];

const add = ([x, y]: Point, [dx, dy]: Point): Point => [x + dx, y + dy];
const subtract = ([x, y]: Point, [dx, dy]: Point): Point => [x - dx, y - dy];
const scaled = ([x, y]: Point, factor: number): Point => [x * factor, y * factor];
const dot = (left: Point, right: Point) => left[0] * right[0] + left[1] * right[1];
export const mix = (from: Point, to: Point, t: number): Point =>
  add(from, scaled(subtract(to, from), t));
export const distance = (a: Point, b: Point) => Math.hypot(...subtract(b, a));

export function rayMeetingCircle(origin: Point, toward: Point, center: Point, radius: number) {
  const direction = subtract(toward, origin);
  const relative = subtract(origin, center);
  const a = dot(direction, direction);
  const b = dot(relative, direction);
  const c = dot(relative, relative) - radius ** 2;
  const discriminant = b ** 2 - a * c;
  if (!a || discriminant < 0) return undefined;
  const time = [-b - Math.sqrt(discriminant), -b + Math.sqrt(discriminant)]
    .map(value => value / a)
    .find(value => value >= 0);
  return time === undefined ? undefined : mix(origin, toward, time);
}

/** Cubic Catmull-Rom segments interpolate their knots and have a shared tangent at joins. */
export function smoothSegments(points: readonly Point[]): CurvePart[] {
  return points.slice(0, -1).map((start, index) => {
    const end = points[index + 1];
    const previous = points[index - 1] ?? start;
    const following = points[index + 2] ?? end;
    return [
      start,
      add(start, scaled(subtract(end, previous), 1 / 6)),
      subtract(end, scaled(subtract(following, start), 1 / 6)),
      end,
    ];
  });
}

export function centeredAlong(point: Point, direction: Point, span: number): [Point, Point] {
  const length = Math.hypot(...direction);
  if (!length) throw new Error('The direction has zero length.');
  const radius = scaled(direction, span / (2 * length));
  return [subtract(point, radius), add(point, radius)];
}

export function parallel(first: [Point, Point], second: [Point, Point]) {
  const firstDirection = subtract(first[1], first[0]);
  const secondDirection = subtract(second[1], second[0]);
  const length = Math.hypot(...firstDirection) * Math.hypot(...secondDirection);
  const cross = firstDirection[0] * secondDirection[1] - firstDirection[1] * secondDirection[0];
  return length > 0 && Math.abs(cross) / length < 1e-9;
}

export function perpendicular(first: [Point, Point], second: [Point, Point]) {
  const a = subtract(first[1], first[0]);
  const b = subtract(second[1], second[0]);
  const length = Math.hypot(...a) * Math.hypot(...b);
  return length > 0 && Math.abs(dot(a, b)) / length < 1e-9;
}

export function pointAlong(points: readonly Point[], progress: number): Point {
  const spans = points.slice(1).map((point, index) => distance(points[index], point));
  let remaining = progress * spans.reduce((sum, span) => sum + span, 0);
  for (let index = 0; index < spans.length; index++) {
    const span = spans[index];
    if (span && remaining <= span) return mix(points[index], points[index + 1], remaining / span);
    remaining -= span;
  }
  return points[points.length - 1];
}
