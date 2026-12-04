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

function segmentOverlap(start: Point, end: Point, otherStart: Point, otherEnd: Point) {
  const along = direction(start, end);
  const length = Math.hypot(...along);
  if (length <= INTERSECTION_EPSILON) return 0;
  const unit: Point = [along[0] / length, along[1] / length];
  const first = direction(start, otherStart);
  const last = direction(start, otherEnd);
  if (Math.max(Math.abs(cross(unit, first)), Math.abs(cross(unit, last))) > INTERSECTION_EPSILON)
    return 0;
  const left = first[0] * unit[0] + first[1] * unit[1];
  const right = last[0] * unit[0] + last[1] * unit[1];
  return Math.max(0, Math.min(length, Math.max(left, right)) - Math.max(0, Math.min(left, right)));
}

function routeOverlap(first: ConnectorRoute, second: ConnectorRoute) {
  let overlap = 0;
  for (let a = 1; a < first.length; a++)
    for (let b = 1; b < second.length; b++)
      overlap += segmentOverlap(first[a - 1], first[a], second[b - 1], second[b]);
  return overlap;
}

function samePoint(a: Point, b: Point) {
  return Math.hypot(...direction(a, b)) <= INTERSECTION_EPSILON;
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
  obstructions: LayoutBounds[],
  trackOffset: number
): ConnectorRoute[] {
  const turn = ([x, y]: Point): Point => (horizontal ? [x, y] : [y, x]);
  const a = turn(start);
  const b = turn(end);
  const forward = a[0] < b[0];
  const [first, last] = forward ? [a, b] : [b, a];
  const boxes = horizontal ? obstructions : obstructions.map(transpose);
  const entry = (first[0] + Math.min(...boxes.map(box => box.left))) / 2 + trackOffset;
  const exit = (last[0] + Math.max(...boxes.map(box => box.right))) / 2 + trackOffset;
  if (entry <= first[0] || exit >= last[0] || entry >= exit) return [];
  const sides = [
    Math.min(...boxes.map(box => box.top)) - MIN_TEXT_GAP_PX + trackOffset,
    Math.max(...boxes.map(box => box.bottom)) + MIN_TEXT_GAP_PX + trackOffset,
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

type RouteSpace = {
  stage: LayoutBounds;
  obstacles: readonly LayoutBounds[];
  arrow?: boolean;
};

type ConnectorPort = { tip: Point; outside: Point };

function boxPorts({ left, top, right, bottom }: LayoutBounds, distance: number): ConnectorPort[] {
  const x = (left + right) / 2;
  const y = (top + bottom) / 2;
  return [
    { tip: [left, y], outside: [left - distance, y] },
    { tip: [right, y], outside: [right + distance, y] },
    { tip: [x, top], outside: [x, top - distance] },
    { tip: [x, bottom], outside: [x, bottom + distance] },
  ];
}

function spreadPorts(box: LayoutBounds, distance: number): ConnectorPort[] {
  const clearance = MIN_TEXT_GAP_PX / 2;
  return boxPorts(box, distance).flatMap(port => {
    const horizontal = port.tip[0] !== port.outside[0];
    const span = horizontal ? box.bottom - box.top : box.right - box.left;
    const offset = Math.min(clearance, span / 4);
    return [
      port,
      ...[offset, -offset].map(shift => {
        const move = ([x, y]: Point): Point => (horizontal ? [x, y + shift] : [x + shift, y]);
        return { tip: move(port.tip), outside: move(port.outside) };
      }),
    ];
  });
}

function occupiedTracks(routes: readonly ConnectorRoute[]) {
  const horizontal = new Map<number, [number, number][]>();
  const vertical = new Map<number, [number, number][]>();
  for (const route of routes) {
    for (const [index, [x, y]] of route.slice(1).entries()) {
      const [beforeX, beforeY] = route[index];
      if (y === beforeY) record(horizontal, y, x, beforeX);
      if (x === beforeX) record(vertical, x, y, beforeY);
    }
  }
  function record(tracks: typeof horizontal, at: number, a: number, b: number) {
    if (Math.abs(a - b) <= INTERSECTION_EPSILON) return;
    const intervals = tracks.get(at) ?? [];
    intervals.push([Math.min(a, b), Math.max(a, b)]);
    tracks.set(at, intervals);
  }
  return { horizontal, vertical };
}

function gridCoordinates(min: number, max: number, ports: number[], borders: number[]) {
  return [...new Set([min, max, ...ports, ...borders])]
    .filter(coordinate => coordinate >= min && coordinate <= max)
    .sort((a, b) => a - b);
}

function adjacentGridPoints(index: number, width: number, height: number) {
  const column = index % width;
  const row = Math.floor(index / width);
  const neighbors: number[] = [];
  if (column > 0) neighbors.push(index - 1);
  if (column + 1 < width) neighbors.push(index + 1);
  if (row > 0) neighbors.push(index - width);
  if (row + 1 < height) neighbors.push(index + width);
  return neighbors;
}

function reconstructGridRoute({
  destination,
  end,
  point,
  previous,
  starts,
}: {
  destination: number;
  end: Point;
  point: (index: number) => Point;
  previous: ReadonlyMap<number, number>;
  starts: ReadonlyMap<number, Point>;
}): ConnectorRoute {
  const reverse = [end, point(destination)];
  let current = destination;
  for (let parent = previous.get(current); parent !== undefined; parent = previous.get(current)) {
    current = parent;
    reverse.push(point(parent));
  }
  const start = starts.get(current);
  if (!start) throw new Error('Expected the orthogonal route to reach a starting port');
  reverse.reverse();
  const [lead, ...points] = reverse;
  return [start, lead, ...points];
}

function shortestGridPath(
  starts: ReadonlyMap<number, Point>,
  ends: ReadonlyMap<number, Point>,
  [xs, ys]: [number[], number[]],
  clear: (a: Point, b: Point) => boolean
): ConnectorRoute | undefined {
  const point = (index: number): Point => [
    xs[index % xs.length],
    ys[Math.floor(index / xs.length)],
  ];
  const distance = new Map([...starts.keys()].map(index => [index, 0]));
  const frontier = new Set(starts.keys());
  const previous = new Map<number, number>();
  while (frontier.size) {
    let current = -1;
    let travelled = Infinity;
    for (const index of frontier) {
      const cost = distance.get(index) ?? Infinity;
      if (cost < travelled) {
        travelled = cost;
        current = index;
      }
    }
    frontier.delete(current);
    const here = point(current);
    const end = ends.get(current);
    if (end) return reconstructGridRoute({ destination: current, end, point, previous, starts });
    for (const neighbor of adjacentGridPoints(current, xs.length, ys.length)) {
      const next = point(neighbor);
      const cost = travelled + Math.abs(next[0] - here[0]) + Math.abs(next[1] - here[1]);
      if (cost >= (distance.get(neighbor) ?? Infinity) || !clear(here, next)) continue;
      distance.set(neighbor, cost);
      previous.set(neighbor, current);
      frontier.add(neighbor);
    }
  }
}

function orthogonalDetour(
  from: LayoutBounds,
  to: LayoutBounds,
  { stage, obstacles, arrow }: RouteSpace,
  {
    occupied = [],
    avoidCrossings = false,
  }: { occupied?: readonly ConnectorRoute[]; avoidCrossings?: boolean } = {}
): ConnectorRoute | undefined {
  const clearance = CONNECTOR_CLEARANCE;
  const offset = 2 * clearance;
  const xLimits = [stage.left + clearance, stage.right - clearance] as const;
  const yLimits = [stage.top + clearance, stage.bottom - clearance] as const;
  const inside = ([x, y]: Point) =>
    x >= xLimits[0] && x <= xLimits[1] && y >= yLimits[0] && y <= yLimits[1];
  const clearRoute = (route: ConnectorRoute, blocked: readonly LayoutBounds[]) =>
    route.every(inside) && blocked.every(box => !routeTouchesBox(route, box, clearance));
  const { horizontal, vertical } = occupiedTracks(occupied);
  const occupiedSegments = avoidCrossings
    ? occupied.flatMap(route =>
        route.slice(1).map((end, index) => ({
          start: route[index],
          along: direction(route[index], end),
        }))
      )
    : [];
  const crossesOccupied = (start: Point, end: Point) => {
    if (!occupiedSegments.length) return false;
    const along = direction(start, end);
    return occupiedSegments.some(segment =>
      segmentIntersection(start, along, segment.start, segment.along)
    );
  };
  const freeSegment = ([x, y]: Point, [nextX, nextY]: Point) => {
    const tracks = y === nextY ? horizontal.get(y) : vertical.get(x);
    const [a, b] = y === nextY ? [x, nextX] : [y, nextY];
    return !tracks?.some(
      ([low, high]) =>
        Math.min(high, Math.max(a, b)) - Math.max(low, Math.min(a, b)) > INTERSECTION_EPSILON
    );
  };
  const portsFor = (box: LayoutBounds) => {
    if (!occupied.length) return boxPorts(box, offset);
    return spreadPorts(box, offset).filter(
      ({ tip, outside }) =>
        freeSegment(tip, outside) &&
        !crossesOccupied(tip, outside) &&
        occupied.every(
          route => !samePoint(tip, route[0]) && !samePoint(tip, route[route.length - 1])
        )
    );
  };
  const starts = portsFor(from).filter(({ tip, outside }) =>
    clearRoute([tip, outside], [to, ...obstacles])
  );
  const ends = portsFor(to).filter(({ tip, outside }) => {
    const blocked = [from, ...obstacles];
    return (
      clearRoute([outside, tip], blocked) &&
      (!arrow || clearRoute(connectorArrowhead([outside, tip]), blocked))
    );
  });
  if (!starts.length || !ends.length) return undefined;
  const ports = [...starts, ...ends];
  const blockers = [from, to, ...obstacles];
  const beside = (tracks: typeof horizontal) =>
    [...tracks.keys()].flatMap(at => [at - offset, at + offset]);
  // The rectilinear grid follows the clear corridors beside each obstacle and reaches every port.
  const xs = gridCoordinates(
    ...xLimits,
    ports.map(({ outside }) => outside[0]),
    [...blockers.flatMap(box => [box.left - offset, box.right + offset]), ...beside(vertical)]
  );
  const ys = gridCoordinates(
    ...yLimits,
    ports.map(({ outside }) => outside[1]),
    [...blockers.flatMap(box => [box.top - offset, box.bottom + offset]), ...beside(horizontal)]
  );
  const indexed = (side: ConnectorPort[]) =>
    new Map(
      side.map(({ tip, outside: [x, y] }) => [ys.indexOf(y) * xs.length + xs.indexOf(x), tip])
    );
  const route = shortestGridPath(
    indexed(starts),
    indexed(ends),
    [xs, ys],
    (a, b) =>
      freeSegment(a, b) &&
      !crossesOccupied(a, b) &&
      blockers.every(box => !crossesLabel(a, b, box, clearance))
  );
  if (!route) return undefined;
  const whole = simplifyOrthogonalRoute(route);
  if (!arrow || clearRoute(connectorArrowhead(whole), [from, ...obstacles])) return whole;
  // A short final approach keeps its small arrowhead when the full head would hit a box.
  return simplifyOrthogonalRoute(route, route.length - 2);
}

function simplifyOrthogonalRoute(route: ConnectorRoute, keep?: number): ConnectorRoute {
  const [start, ...points] = route;
  const [next, ...rest] = points.filter(([x, y], index) => {
    const [beforeX, beforeY] = route[index];
    const after = route[index + 2];
    if (!after || index + 1 === keep) return true;
    return (x !== beforeX || x !== after[0]) && (y !== beforeY || y !== after[1]);
  });
  return [start, next, ...rest];
}

function routesOnAxis(
  tips: [Point, Point],
  horizontal: boolean,
  { stage, obstacles, arrow = false }: RouteSpace,
  trackOffset = 0
): ConnectorRoute[] {
  const [start, end] = tips;
  const axis = horizontal ? 0 : 1;
  const halfGap = Math.abs(start[axis] - end[axis]) / 2;
  const middle =
    (start[axis] + end[axis]) / 2 + Math.max(-halfGap / 2, Math.min(halfGap / 2, trackOffset));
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
  const straight = start[1 - axis] === end[1 - axis];
  const primary = trackOffset && !straight ? [bend] : [tips, bend];
  const candidates = primary.filter(valid);
  if (candidates.length) return candidates;
  return primary.flatMap(route => {
    const head = arrow ? connectorArrowhead(route) : undefined;
    const blockers = obstacles.filter(
      box =>
        routeTouchesBox(route, box, CONNECTOR_CLEARANCE) ||
        (head && routeTouchesBox(head, box, CONNECTOR_CLEARANCE))
    );
    return blockers.length
      ? detourRoutes(tips, horizontal, blockers, trackOffset).filter(valid)
      : [];
  });
}

function primaryConnectorRoutes(
  from: LayoutBounds,
  to: LayoutBounds,
  space: RouteSpace,
  allowOrthogonalDetour: boolean
) {
  const horizontal = horizontalTips(from, to);
  const across = horizontal ? routesOnAxis(horizontal, true, space) : [];
  if (across.length) return across;
  const vertical = horizontalTips(transpose(from), transpose(to));
  const down = vertical ? routesOnAxis(flipTips(vertical), false, space) : [];
  if (down.length) return down;
  const detour = allowOrthogonalDetour && orthogonalDetour(from, to, space);
  return detour ? [detour] : [];
}

export function connectorRoute(
  from: LayoutBounds,
  to: LayoutBounds,
  {
    existing,
    existingArrowheads = [],
    allowOrthogonalDetour = false,
    ...space
  }: RouteSpace & {
    existing: readonly ConnectorRoute[];
    existingArrowheads?: readonly ConnectorRoute[];
    allowOrthogonalDetour?: boolean;
  }
): ConnectorRoute | undefined {
  const candidates = primaryConnectorRoutes(from, to, space, allowOrthogonalDetour);
  if (!candidates.length) return;
  const score = (route: ConnectorRoute) => ({
    route,
    overlap: allowOrthogonalDetour
      ? existing.reduce((total, drawn) => total + routeOverlap(drawn, route), 0)
      : 0,
    crossings: countRouteCrossingsWith(route, existing),
    headCrossings:
      space.arrow && existingArrowheads.length
        ? countRouteCrossingsWith(connectorArrowhead(route), existingArrowheads)
        : 0,
    sharedPorts: allowOrthogonalDetour
      ? existing.reduce((total, drawn) => total + sharedPorts(drawn, route), 0)
      : 0,
    length: route
      .slice(1)
      .reduce((total, point, index) => total + Math.hypot(...direction(route[index], point)), 0),
  });
  const ranked = candidates.map(score);
  const compare = (a: ReturnType<typeof score>, b: ReturnType<typeof score>) =>
    a.overlap - b.overlap ||
    a.crossings - b.crossings ||
    a.headCrossings - b.headCrossings ||
    a.sharedPorts - b.sharedPorts ||
    a.length - b.length;
  ranked.sort(compare);
  const best = ranked[0];
  if (
    !allowOrthogonalDetour ||
    !(best.overlap || best.crossings || best.headCrossings || best.sharedPorts)
  )
    return best.route;
  const nudged = nudgedRoutes(from, to, space)
    .map(score)
    .reduce((best, option) => (compare(option, best) < 0 ? option : best), best);
  if (nudged.crossings > best.crossings) {
    const clear = orthogonalDetour(from, to, space, { occupied: existing, avoidCrossings: true });
    if (clear && compare(score(clear), nudged) < 0) return clear;
  }
  if (nudged.overlap <= INTERSECTION_EPSILON && !nudged.headCrossings && !nudged.sharedPorts)
    return nudged.route;
  const detour = orthogonalDetour(from, to, space, { occupied: existing });
  if (detour && compare(score(detour), nudged) < 0) return detour;
  return nudged.route;
}

function countRouteCrossingsWith(route: ConnectorRoute, existing: readonly ConnectorRoute[]) {
  return existing.reduce((count, drawn) => count + routeCrossings(drawn, route), 0);
}

function sharedPorts(a: ConnectorRoute, b: ConnectorRoute) {
  const ends = [a[0], a[a.length - 1]];
  return [b[0], b[b.length - 1]].filter(port => ends.some(end => samePoint(port, end))).length;
}

function shiftPort([x, y]: Point, box: LayoutBounds, offset: number): Point {
  const limit = Math.max(0, (box.bottom - box.top) / 2 - CONNECTOR_CLEARANCE);
  return [x, y + Math.max(-limit, Math.min(limit, offset))];
}

// Separate occupied tracks and ports within the available corridor (Wybrow et al., GD 2009, §5).
function nudgedRoutes(from: LayoutBounds, to: LayoutBounds, space: RouteSpace): ConnectorRoute[] {
  const routes: ConnectorRoute[] = [];
  for (const horizontal of [true, false]) {
    const source = horizontal ? from : transpose(from);
    const destination = horizontal ? to : transpose(to);
    const facing = horizontalTips(source, destination);
    if (!facing) continue;
    const [start, end] = facing;
    for (const shift of [
      MIN_TEXT_GAP_PX / 2,
      -MIN_TEXT_GAP_PX / 2,
      MIN_TEXT_GAP_PX,
      -MIN_TEXT_GAP_PX,
    ]) {
      const lead = shiftPort(start, source, shift);
      const tip = shiftPort(end, destination, shift);
      const ports: [Point, Point][] = [
        [lead, tip],
        [start, tip],
        [lead, end],
      ];
      routes.push(
        ...ports.flatMap(pair =>
          routesOnAxis(horizontal ? pair : flipTips(pair), horizontal, space, shift)
        )
      );
    }
  }
  return routes;
}

function flipTips([[y1, x1], [y2, x2]]: [Point, Point]): [Point, Point] {
  return [
    [x1, y1],
    [x2, y2],
  ];
}
