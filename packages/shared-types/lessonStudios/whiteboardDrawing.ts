import rough from 'roughjs';
import { diagram, textAt } from './chart';
import { type DiagramIconNodes, diagramInk } from './diagramInk';
import { countRouteCrossings } from './diagramRoute';
import { NEUTRAL_DIAGRAM_ICON } from './geometryStudioSpec';
import type { StudioCheck } from './layoutValidation';
import { MIN_TEXT_GAP_PX, MIN_TEXT_PX } from './layoutValidation';
import { studioTextShape } from './studioTypography';
import { boxDistance, vectorBounds } from './vectorBounds';
import { type Point, svg, VectorNode } from './vectorScene';
import {
  centeredAlong,
  distance,
  mix,
  parallel,
  perpendicular,
  pointAlong,
  rayMeetingCircle,
  smoothSegments,
} from './whiteboardDrawingGeometry';
import { drawingPartsAt, type WhiteboardDrawingSpec } from './whiteboardDrawingSpec';

type Box = { left: number; top: number; right: number; bottom: number };
type Size = { width: number; height: number };
type DrawingPart = WhiteboardDrawingSpec['parts'][number];
type LinePart = Extract<DrawingPart, { from: Point; to: Point }>;
type PathPart = Extract<DrawingPart, { points: Point[] }>;
type MarkPart = Extract<DrawingPart, { arms: [Point, Point, Point] }>;
type RoundPart = Extract<DrawingPart, { rx: number }>;
type TextPart = Extract<DrawingPart, { text: string }>;

const sketch = rough.generator();
const INK = {
  ink: 'var(--diagram-ink)',
  accent: 'var(--diagram-accent)',
  quiet: 'var(--diagram-ink)',
  focus: 'var(--diagram-accent)',
};
const FILL = {
  paper: 'var(--diagram-paper)',
  tint: 'var(--diagram-region-a)',
  black: '#19202b',
  white: '#faf7ef',
};
const margin = MIN_TEXT_GAP_PX;
const geometryPadding = MIN_TEXT_PX + margin;
const FULL_TURN = 2 * Math.PI;
const ROUGH_ARC_ANGLE_JITTER = 0.1;
// Inverting a cubic at one-third and two-thirds gives this padding for its control points
// when the entire curve lies inside the stage.
const CUBIC_CONTROL_PADDING = 7 / 3;

function position(viewport: Size, world: [number, number]) {
  const scale = Math.min(
    (viewport.width - 2 * geometryPadding) / world[0],
    (viewport.height - 2 * geometryPadding) / world[1]
  );
  const left = (viewport.width - world[0] * scale) / 2;
  const top = (viewport.height - world[1] * scale) / 2;
  return {
    scale,
    point: ([x, y]: Point): Point => [left + x * scale, top + y * scale],
    contains(points: readonly Point[], padding = 0) {
      const dx = viewport.width * padding;
      const dy = viewport.height * padding;
      return points.every(
        ([x, y]) => x >= -dx && x <= viewport.width + dx && y >= -dy && y <= viewport.height + dy
      );
    },
    left,
    top,
    right: left + world[0] * scale,
    bottom: top + world[1] * scale,
  };
}
type Projection = ReturnType<typeof position>;

function referenceSeed(id: string) {
  return (
    [...id].reduce((seed, char) => (Math.imul(seed, 31) + char.charCodeAt(0)) & 0x7fffffff, 73) || 1
  );
}

function drawSketch(
  surface: VectorNode,
  drawing: ReturnType<typeof sketch.line>,
  part: DrawingPart,
  progress: number,
  obstruction: Box[],
  focus = part.color === 'focus'
) {
  for (const path of sketch.toPaths(drawing)) {
    const outline = path.stroke !== 'none';
    const node = svg(surface, 'path', {
      d: path.d,
      stroke: path.stroke,
      'stroke-width': path.strokeWidth,
      fill: path.fill || 'none',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      ...(outline && progress < 1
        ? { pathLength: 1, 'stroke-dasharray': 1, 'stroke-dashoffset': 1 - progress }
        : {}),
      ...(!outline && progress < 1 ? { opacity: progress } : {}),
      ...(part.color === 'quiet' ? { opacity: 0.5 } : {}),
    });
    if (outline) {
      if (focus) node.data.diagramFocus = part.id;
      obstruction.push(...vectorBounds(node, false, 2));
    }
  }
}

function infiniteLine(a: Point, b: Point, area: Projection): [Point, Point] | null {
  const hits: Point[] = [];
  const dx = b[0] - a[0],
    dy = b[1] - a[1];
  const t = [
    (area.left - a[0]) / dx,
    (area.right - a[0]) / dx,
    (area.top - a[1]) / dy,
    (area.bottom - a[1]) / dy,
  ];
  for (const k of t) {
    const [x, y] = mix(a, b, k);
    if (
      Number.isFinite(k) &&
      x >= area.left - 1e-6 &&
      x <= area.right + 1e-6 &&
      y >= area.top - 1e-6 &&
      y <= area.bottom + 1e-6
    )
      hits.push([x, y]);
  }
  return hits.length >= 2 ? [hits[0], hits[hits.length - 1]] : null;
}

function arrowWing([x, y]: Point, from: Point, sign: number): Point {
  const angle = Math.atan2(from[1] - y, from[0] - x) + sign * 0.5;
  const length = Math.min(margin * 1.3, distance([x, y], from) / 2);
  return [x + length * Math.cos(angle), y + length * Math.sin(angle)];
}

function relationMark(part: MarkPart, p: Projection): Point[] | null | undefined {
  if (part.kind === 'tick' && distance(part.arms[0], part.arms[2]) === 0) return undefined;
  const [a, b, c] = part.arms.map(p.point) as [Point, Point, Point];
  const lengthA = distance(a, b),
    lengthB = distance(b, c);
  if (!lengthA || !lengthB) return null;
  if (part.kind === 'perpendicular') {
    if (!perpendicular([b, a], [b, c])) return null;
    const u = mix(b, a, margin / lengthA),
      v = mix(b, c, margin / lengthB);
    return [u, [u[0] + v[0] - b[0], u[1] + v[1] - b[1]], v];
  }
  if (part.kind === 'angle') {
    const start = Math.atan2(a[1] - b[1], a[0] - b[0]);
    const d = Math.atan2(c[1] - b[1], c[0] - b[0]) - start;
    const span = Math.atan2(Math.sin(d), Math.cos(d));
    return Array.from({ length: 10 }, (_, i) => [
      b[0] + 1.7 * margin * Math.cos(start + (span * i) / 9),
      b[1] + 1.7 * margin * Math.sin(start + (span * i) / 9),
    ]);
  }
  if (
    part.kind === 'parallel' &&
    (!part.other || !parallel([part.arms[0], part.arms[2]], part.other))
  )
    return null;
  const endpointDistance = distance(a, c);
  const unit: Point = [(c[0] - a[0]) / endpointDistance, (c[1] - a[1]) / endpointDistance];
  const tangent: Point = [unit[0], unit[1]];
  const normal: Point = [-unit[1], unit[0]];
  if (part.kind === 'tick') return centeredAlong(b, normal, margin * 1.8);
  const point = (t: number, n: number): Point => [
    b[0] + t * tangent[0] + n * normal[0],
    b[1] + t * tangent[1] + n * normal[1],
  ];
  return [
    point(-4, -5),
    point(1, 0),
    point(-4, 5),
    point(-4, -5),
    point(3, -5),
    point(8, 0),
    point(3, 5),
  ];
}

function sketchOptions(part: DrawingPart) {
  return {
    seed: referenceSeed(part.id),
    roughness: 1.35,
    maxRandomnessOffset: 1.4,
    stroke: INK[part.color ?? 'ink'],
    strokeWidth: part.color === 'focus' ? 3 : 2.25,
    fill: part.fill ? FILL[part.fill] : undefined,
    fillStyle: 'solid',
    curveFitting: 0.99,
  };
}

type DrawShape = (shape: ReturnType<typeof sketch.line>) => void;
type SketchOptions = ReturnType<typeof sketchOptions>;
type DrawingContext = {
  surface: VectorNode;
  p: Projection;
  progress: number;
  obstruction: Box[];
  arrowRoutes: Point[][];
};

function drawLine(
  part: LinePart,
  p: Projection,
  draw: DrawShape,
  options: SketchOptions
): StudioCheck | undefined {
  let endpoint = part.to;
  if (part.kind === 'ray' && part.clip) {
    const hit = rayMeetingCircle(part.from, part.to, part.clip.center, part.clip.radius);
    if (!hit) return 'label-association';
    endpoint = hit;
  }
  let a = p.point(part.from);
  let b = p.point(endpoint);
  if (part.kind === 'line') {
    const span = infiniteLine(a, b, p);
    if (!span) return 'label-association';
    [a, b] = span;
  }
  if (!p.contains([a, b])) return 'overlap';
  draw(sketch.line(a[0], a[1], b[0], b[1], options));
}

function addTravelBounds(points: Point[], obstruction: Box[]) {
  const radius = 5;
  for (let index = 0; index < points.length - 1; index++) {
    const start = points[index];
    const end = points[index + 1];
    const count = Math.max(1, Math.ceil(distance(start, end) / 4));
    for (let step = 0; step <= count; step++) {
      const [x, y] = mix(start, end, step / count);
      obstruction.push({
        left: x - radius,
        top: y - radius,
        right: x + radius,
        bottom: y + radius,
      });
    }
  }
}

function drawPath(
  part: PathPart,
  { surface, p, progress, obstruction, arrowRoutes }: DrawingContext,
  draw: DrawShape,
  options: SketchOptions
): StudioCheck | undefined {
  const points = part.points.map(p.point);
  if (!p.contains(points)) return 'overlap';
  if (part.kind === 'polygon' || part.kind === 'triangle') {
    draw(sketch.polygon(points, options));
    return;
  }
  draw(sketch.linearPath(points, options));
  if (part.kind !== 'arrow') return;
  arrowRoutes.push(points);
  const tip = points[points.length - 1];
  const from = points[points.length - 2];
  draw(sketch.linearPath([arrowWing(tip, from, -1), tip, arrowWing(tip, from, 1)], options));
  if (!part.travel) return;
  if (progress > 0 && progress < 1) {
    const [x, y] = pointAlong(points, progress);
    drawSketch(surface, sketch.circle(x, y, 7, { ...options, fill: options.stroke }), part, 1, []);
  }
  addTravelBounds(points, obstruction);
}

function sketchArc([x, y]: Point, [rx, ry]: Point, [start, end]: Point, options: SketchOptions) {
  const delta = end - start;
  const sweep = delta < 0 ? (FULL_TURN + (delta % FULL_TURN)) % FULL_TURN : delta;
  if (sweep === 0) return;
  const wrappedStart = start < 0 ? (FULL_TURN + (start % FULL_TURN)) % FULL_TURN : start;
  const from = sweep > FULL_TURN ? 0 : wrappedStart;
  const to = from + Math.min(sweep, FULL_TURN);
  const halfSweep = (to - from) / 2;
  if (to + halfSweep === to) return;
  // Rough.js adds angular jitter before stepping through the sweep. Limit it to one half-step.
  const roughness = Math.min(options.roughness, halfSweep / 2 / ROUGH_ARC_ANGLE_JITTER);
  return sketch.arc(x, y, 2 * rx, 2 * ry, from, to, false, { ...options, roughness });
}

function arcFitsStage(arc: ReturnType<typeof sketch.arc>, p: Projection) {
  return arc.sets.every(({ ops }) =>
    ops.every(({ op, data }) => {
      const end: Point = [data[data.length - 2], data[data.length - 1]];
      return (
        p.contains([end]) &&
        (op !== 'bcurveTo' ||
          p.contains(
            [
              [data[0], data[1]],
              [data[2], data[3]],
            ],
            CUBIC_CONTROL_PADDING
          ))
      );
    })
  );
}

function drawRoundPart(part: RoundPart, p: Projection, draw: DrawShape, options: SketchOptions) {
  const center = p.point(part.at);
  const [x, y] = center;
  const rx = part.rx * p.scale;
  const ry = (part.ry ?? part.rx) * p.scale;
  if (part.kind === 'arc') {
    if (![x, y, 2 * rx, 2 * ry].every(Number.isFinite)) return 'overlap';
    const arc = sketchArc(center, [rx, ry], part.arc ?? [0, Math.PI], options);
    if (!arc) return 'label-association';
    if (!arcFitsStage(arc, p)) return 'overlap';
    draw(arc);
    return;
  }
  if (
    !p.contains([
      [x - rx, y - ry],
      [x + rx, y + ry],
    ])
  )
    return 'overlap';
  draw(sketch.ellipse(x, y, 2 * rx, 2 * ry, options));
}

function drawRelation(part: MarkPart, p: Projection, draw: DrawShape, options: SketchOptions) {
  const points = relationMark(part, p);
  if (points === null) return 'label-association';
  if (points === undefined) return;
  if (!p.contains(points)) return 'overlap';
  if (part.kind === 'parallel') {
    const markOptions = { ...options, roughness: 0.7, strokeWidth: 1.8 };
    draw(sketch.linearPath(points.slice(0, 3), markOptions));
    draw(sketch.linearPath(points.slice(-3), markOptions));
  } else draw(sketch.linearPath(points, options));
}

function drawGeometry(
  part: DrawingPart,
  context: DrawingContext,
  icons: DiagramIconNodes
): StudioCheck | undefined {
  const { surface, p, progress, obstruction } = context;
  const options = sketchOptions(part);
  const draw = (shape: ReturnType<typeof sketch.line>) =>
    drawSketch(surface, shape, part, progress, obstruction);
  switch (part.kind) {
    case 'point': {
      const at = p.point(part.at);
      if (!p.contains([at])) return 'overlap';
      draw(sketch.circle(at[0], at[1], 7, { ...options, fill: options.stroke }));
      return;
    }
    case 'rect': {
      const [a, b] = [p.point(part.from), p.point(part.to)];
      if (!p.contains([a, b])) return 'overlap';
      draw(sketch.rectangle(a[0], a[1], b[0] - a[0], b[1] - a[1], options));
      return;
    }
    case 'segment':
    case 'line':
    case 'ray':
      return drawLine(part, p, draw, options);
    case 'circle':
    case 'ellipse':
    case 'arc':
      return drawRoundPart(part, p, draw, options);
    case 'polyline':
    case 'arrow':
    case 'triangle':
    case 'polygon':
      return drawPath(part, context, draw, options);
    case 'curve': {
      const points = part.points.map(p.point);
      if (!p.contains(points)) return 'overlap';
      const parts = smoothSegments(points);
      const d =
        'M ' +
        parts[0][0].join(' ') +
        parts
          .map(([, c1, c2, end]) => ` C ${c1.join(' ')} ${c2.join(' ')} ${end.join(' ')}`)
          .join('');
      draw(sketch.path(d, { ...options, preserveVertices: true }));
      return;
    }
    case 'angle':
    case 'tick':
    case 'parallel':
    case 'perpendicular':
      return drawRelation(part, p, draw, options);
    case 'icon': {
      if (part.keyword === NEUTRAL_DIAGRAM_ICON) return;
      const [x, y] = p.point(part.at);
      const size = (part.size ?? 1.5) * p.scale;
      const left = x - size / 2;
      const top = y - size / 2;
      const right = x + size / 2;
      const bottom = y + size / 2;
      if (
        !p.contains([
          [left, top],
          [right, bottom],
        ])
      )
        return 'overlap';
      const initialCount = surface.children.length;
      const glyph = Object.hasOwn(icons, part.keyword) ? icons[part.keyword] : undefined;
      diagramInk(surface).symbol([left, top], size, glyph);
      for (const child of surface.children.slice(initialCount)) child.opacity = progress;
      obstruction.push({ left, top, right, bottom });
      return;
    }
    default:
      return;
  }
}

function textPosition(part: TextPart, p: Projection, viewport: Size, obstacles: Box[]) {
  const [x, y] = p.point(part.at);
  const labelKind = part.kind === 'tag' ? 'diagram-data' : 'diagram-label';
  const bounds = studioTextShape(part.text, labelKind, part.align ?? 'middle').bounds;
  const h = bounds.bottom - bounds.top;
  const half = (bounds.right - bounds.left) / 2;
  const choices = {
    center: [x, y],
    above: [x, y - h / 2 - margin * 0.75],
    below: [x, y + h / 2 + margin * 0.75],
    left: [x - half - margin, y],
    right: [x + half + margin, y],
  };
  const ordered = Array.from(
    new Set([part.prefer ?? 'center', 'center', 'above', 'below', 'right', 'left'] as const)
  );
  const emphasisPadding = part.emphasize ? 2 : 0;
  const padding = part.kind === 'tag' ? margin / 2 : emphasisPadding;
  const make = ([cx, cy]: number[]) => {
    const baseline = cy - (bounds.top + bounds.bottom) / 2;
    return {
      cx,
      baseline,
      bounds: {
        left: cx + bounds.left - padding,
        right: cx + bounds.right + padding,
        top: baseline + bounds.top - padding,
        bottom: baseline + bounds.bottom + padding,
      },
    };
  };
  const local = ordered.map(key => choices[key]);
  const shifts = [0, -margin, margin, -2 * margin, 2 * margin, -3 * margin, 3 * margin];
  const neighbours = shifts
    .flatMap(dx => shifts.map(dy => [x + dx, y + dy]))
    .sort((a, b) => Math.hypot(a[0] - x, a[1] - y) - Math.hypot(b[0] - x, b[1] - y));
  return [...local, ...neighbours]
    .map(make)
    .find(
      ({ bounds: b }) =>
        b.left >= margin / 2 &&
        b.right <= viewport.width - margin / 2 &&
        b.top >= margin / 2 &&
        b.bottom <= viewport.height - margin / 2 &&
        obstacles.every(other => boxDistance(b, other) >= margin / 2)
    );
}

function drawLabel(
  surface: VectorNode,
  part: TextPart,
  { bounds, cx, baseline }: NonNullable<ReturnType<typeof textPosition>>,
  progress: number
) {
  const { left, top, right, bottom } = bounds;
  if (part.kind === 'tag') {
    drawSketch(
      surface,
      sketch.rectangle(left, top, right - left, bottom - top, {
        seed: referenceSeed(part.id),
        stroke: INK[part.color ?? 'accent'],
        strokeWidth: 1.7,
        roughness: 1.1,
        fill: FILL[part.fill ?? 'paper'],
        fillStyle: 'solid',
      }),
      part,
      progress,
      []
    );
  }
  const label = textAt(
    surface,
    cx,
    baseline,
    part.text,
    part.align ?? 'middle',
    part.kind === 'tag' ? 'diagram-data' : 'diagram-label'
  );
  label.opacity = progress;
  if (part.emphasize) {
    const y = bottom + 3;
    drawSketch(
      surface,
      sketch.line(left, y, right, y, {
        seed: referenceSeed(part.id),
        roughness: 1.1,
        stroke: INK.accent,
        strokeWidth: 2.5,
      }),
      part,
      progress,
      [],
      true
    );
  }
}

function drawingPose(
  drawing: WhiteboardDrawingSpec,
  viewport: Size,
  index: number,
  progress: number,
  icons: DiagramIconNodes
) {
  const root = new VectorNode('root', {}, viewport);
  const surface = diagram(root, drawing.title);
  surface.setAttribute('class', 'chart lesson-diagram');
  const p = position(viewport, drawing.world);
  const shown = drawingPartsAt(drawing, index);
  const activating = new Set(drawing.beats[index]?.show ?? []);
  const obstacles: Box[] = [];
  const arrowRoutes: Point[][] = [];
  const problems = new Set<StudioCheck>();
  const progressFor = (part: DrawingPart) => (activating.has(part.id) ? progress : 1);
  for (const part of shown) {
    const context = {
      surface,
      p,
      progress: progressFor(part),
      obstruction: obstacles,
      arrowRoutes,
    };
    const problem = drawGeometry(part, context, icons);
    if (problem) problems.add(problem);
  }
  if (
    obstacles.some(
      b => b.left < 0 || b.right > viewport.width || b.top < 0 || b.bottom > viewport.height
    )
  )
    problems.add('overlap');
  const labels: string[] = [];
  const missingLabels: string[] = [];
  for (const part of shown) {
    if (part.kind !== 'label' && part.kind !== 'tag') continue;
    const place = textPosition(part, p, viewport, obstacles);
    if (!place) {
      problems.add('label-placement');
      missingLabels.push(part.text);
      continue;
    }
    labels.push(part.text);
    drawLabel(surface, part, place, progressFor(part));
    obstacles.push(place.bounds);
  }
  surface.setAttribute('aria-label', [drawing.title, ...labels].join('. '));
  return {
    surface,
    problems: [...problems],
    missingLabels,
    crossings: countRouteCrossings(arrowRoutes),
  };
}

export function renderWhiteboardDrawing(
  spec: WhiteboardDrawingSpec,
  viewport: Size,
  index: number,
  progress: number,
  icons: DiagramIconNodes
) {
  const frame = drawingPose(spec, viewport, index, progress, icons);
  let lastProgress = progress;
  return {
    ...frame,
    pose(next: number) {
      if (lastProgress === next) return;
      lastProgress = next;
      const { surface } = drawingPose(spec, viewport, index, next, icons);
      frame.surface.children.splice(0, frame.surface.children.length, ...surface.children);
      for (const child of frame.surface.children) child.parent = frame.surface;
    },
  };
}
