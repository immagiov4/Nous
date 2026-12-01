import { type LayoutBounds, MIN_TEXT_GAP_PX } from './layoutValidation';
import type { Point } from './vectorScene';

function crossesLabel(from: Point, to: Point, bounds: LayoutBounds, clearance: number) {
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
export type ConnectorRoute = [Point, Point, ...Point[]];
const INTERSECTION_EPSILON = 1e-8;
const direction = (a: Readonly<Point>, b: Readonly<Point>): Point => [b[0] - a[0], b[1] - a[1]];
const cross = (a: Point, b: Point) => a[0] * b[1] - a[1] * b[0];
const inSegment = (parameter: number) =>
  parameter >= -INTERSECTION_EPSILON && parameter <= 1 + INTERSECTION_EPSILON;

export function connectorArrowhead(route: ConnectorRoute): ConnectorRoute {
  const [x, y] = route[route.length - 1];
  const [fromX, fromY] = route[route.length - 2];
  const direction = Math.atan2(fromY - y, fromX - x);
  const size = Math.min(MIN_TEXT_GAP_PX, Math.hypot(fromX - x, fromY - y) / 2);
  const wingAngle = 0.5;
  const wing = (delta: number): Point => [
    x + size * Math.cos(direction + delta),
    y + size * Math.sin(direction + delta),
  ];
  return [wing(wingAngle), [x, y], wing(-wingAngle)];
}

function pointSegmentDistance(point: Point, from: Point, to: Point) {
  const [dx, dy] = direction(from, to);
  const [px, py] = direction(from, point);
  const lengthSquared = dx * dx + dy * dy;
  const fraction = lengthSquared
    ? Math.max(0, Math.min(1, (px * dx + py * dy) / lengthSquared))
    : 0;
  return Math.hypot(px - fraction * dx, py - fraction * dy);
}

export function boxRouteDistance(box: LayoutBounds, route: ConnectorRoute) {
  const { left, top, right, bottom } = box;
  const corners: Point[] = [
    [left, top],
    [right, top],
    [right, bottom],
    [left, bottom],
  ];
  let closest = Infinity;
  for (const [index, from] of route.slice(0, -1).entries()) {
    const to = route[index + 1];
    if (crossesLabel(from, to, box, 0)) return 0;
    for (const [x, y] of [from, to])
      closest = Math.min(
        closest,
        Math.hypot(Math.max(0, left - x, x - right), Math.max(0, top - y, y - bottom))
      );
    for (const corner of corners)
      closest = Math.min(closest, pointSegmentDistance(corner, from, to));
  }
  return closest;
}

function segmentIntersection(
  start: Readonly<Point>,
  along: Point,
  otherStart: Readonly<Point>,
  otherAlong: Point
) {
  const determinant = cross(along, otherAlong);
  if (Math.abs(determinant) < INTERSECTION_EPSILON) return;
  const between = direction(start, otherStart);
  const t = cross(between, otherAlong) / determinant;
  const u = cross(between, along) / determinant;
  if (inSegment(t) && inSegment(u)) return { t, u };
}

function atRouteEnd(segment: number, pointCount: number, parameter: number) {
  return (
    (segment === 0 && parameter <= INTERSECTION_EPSILON) ||
    (segment === pointCount - 2 && parameter >= 1 - INTERSECTION_EPSILON)
  );
}

function routeCrossings(first: ReadonlyRoute, second: ReadonlyRoute) {
  const points: Point[] = [];
  for (const [at, start] of first.slice(0, -1).entries()) {
    const along = direction(start, first[at + 1]);
    for (const [otherAt, otherStart] of second.slice(0, -1).entries()) {
      const otherAlong = direction(otherStart, second[otherAt + 1]);
      const hit = segmentIntersection(start, along, otherStart, otherAlong);
      if (!hit) continue;
      const { t, u } = hit;
      if (atRouteEnd(at, first.length, t) && atRouteEnd(otherAt, second.length, u)) continue;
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

function facingRight(from: LayoutBounds, to: LayoutBounds): [Point, Point] {
  return [
    [from.right, (from.top + from.bottom) / 2],
    [to.left, (to.top + to.bottom) / 2],
  ];
}

function transpose({ left, top, right, bottom }: LayoutBounds): LayoutBounds {
  return { left: top, top: left, right: bottom, bottom: right };
}

function horizontalTips(from: LayoutBounds, to: LayoutBounds): [Point, Point] | undefined {
  if (from.right < to.left) return facingRight(from, to);
  if (to.right < from.left) {
    const [end, start] = facingRight(to, from);
    return [start, end];
  }
}

export function routeTouchesBox(route: ConnectorRoute, box: LayoutBounds, clearance: number) {
  return route.slice(1).some((end, index) => crossesLabel(route[index], end, box, clearance));
}

function detourRoutes(
  [start, end]: [Point, Point],
  horizontal: boolean,
  obstructions: LayoutBounds[]
): ConnectorRoute[] {
  const turn = ([x, y]: Point): Point => (horizontal ? [x, y] : [y, x]);
  const a = turn(start);
  const b = turn(end);
  const forward = a[0] < b[0];
  const [first, last] = forward ? [a, b] : [b, a];
  const boxes = horizontal ? obstructions : obstructions.map(transpose);
  const entry = (first[0] + Math.min(...boxes.map(box => box.left))) / 2;
  const exit = (last[0] + Math.max(...boxes.map(box => box.right))) / 2;
  if (entry <= first[0] || exit >= last[0]) return [];
  const sides = [
    Math.min(...boxes.map(box => box.top)) - MIN_TEXT_GAP_PX,
    Math.max(...boxes.map(box => box.bottom)) + MIN_TEXT_GAP_PX,
  ];
  return sides.map(side => {
    const bends: Point[] = [
      [entry, first[1]],
      [entry, side],
      [exit, side],
      [exit, last[1]],
    ];
    if (!forward) bends.reverse();
    const route: ConnectorRoute = [start, end];
    route.splice(1, 0, ...bends.map(turn));
    return route;
  });
}

const CONNECTOR_CLEARANCE = MIN_TEXT_GAP_PX / 4;

export function connectorRoute(
  from: LayoutBounds,
  to: LayoutBounds,
  {
    stage,
    obstacles,
    existing,
    arrow = false,
  }: {
    stage: LayoutBounds;
    obstacles: readonly LayoutBounds[];
    existing: readonly ConnectorRoute[];
    arrow?: boolean;
  }
): ConnectorRoute | undefined {
  const horizontal = horizontalTips(from, to);
  const vertical = horizontal ? undefined : horizontalTips(transpose(from), transpose(to));
  const tips = horizontal ?? (vertical && flipTips(vertical));
  if (!tips) return undefined;
  const [start, end] = tips;
  const axis = horizontal ? 0 : 1;
  const middle = (start[axis] + end[axis]) / 2;
  const bend: ConnectorRoute = horizontal
    ? [start, [middle, start[1]], [middle, end[1]], end]
    : [start, [start[0], middle], [end[0], middle], end];
  const inStage = ([x, y]: Point) =>
    x >= stage.left + CONNECTOR_CLEARANCE &&
    x <= stage.right - CONNECTOR_CLEARANCE &&
    y >= stage.top + CONNECTOR_CLEARANCE &&
    y <= stage.bottom - CONNECTOR_CLEARANCE;
  const clearsBoxes = (route: ConnectorRoute) =>
    route.every(inStage) &&
    obstacles.every(box => !routeTouchesBox(route, box, CONNECTOR_CLEARANCE));
  const valid = (route: ConnectorRoute) => {
    if (!clearsBoxes(route)) return false;
    if (!arrow) return true;
    const head = connectorArrowhead(route);
    const [wingA, , wingB] = head;
    const sign = Math.sign(end[axis] - start[axis]);
    return [wingA, wingB].every(wing => sign * (end[axis] - wing[axis]) > 0) && clearsBoxes(head);
  };
  const primary = [tips, bend];
  let candidates = primary.filter(valid);
  if (!candidates.length) {
    candidates = primary.flatMap(route => {
      const head = arrow ? connectorArrowhead(route) : undefined;
      const blockers = obstacles.filter(
        box =>
          routeTouchesBox(route, box, CONNECTOR_CLEARANCE) ||
          (head && routeTouchesBox(head, box, CONNECTOR_CLEARANCE))
      );
      return blockers.length ? detourRoutes(tips, Boolean(horizontal), blockers).filter(valid) : [];
    });
  }
  const score = (route: ConnectorRoute) => ({
    route,
    crossings: existing.reduce((count, drawn) => count + countRouteCrossings([drawn, route]), 0),
    length: route
      .slice(1)
      .reduce((total, point, index) => total + Math.hypot(...direction(route[index], point)), 0),
  });
  const ranked = candidates.map(score);
  ranked.sort((a, b) => a.crossings - b.crossings || a.length - b.length);
  return ranked[0]?.route;
}

function flipTips([[y1, x1], [y2, x2]]: [Point, Point]): [Point, Point] {
  return [
    [x1, y1],
    [x2, y2],
  ];
}
