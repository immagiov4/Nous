import rough from 'roughjs';
import { textAt } from './chart';
import { diagramGlyphs } from './diagramGlyphs';
import { crossesLabel, pointOnPath } from './diagramRoute';
import {
  type LayoutBounds,
  type LayoutElement,
  MIN_TEXT_GAP_PX,
  MIN_TEXT_PX,
} from './layoutValidation';
import type { StudioAnchor } from './studioTypography';
import { overlaps, vectorBounds } from './vectorBounds';
import { type Point, shiftBounds, svg, type VectorNode } from './vectorScene';

const generator = rough.generator();
const ink = 'var(--diagram-ink)';
const accent = 'var(--diagram-accent)';
const paper = 'var(--diagram-paper)';
const regionColors = ['var(--diagram-region-a)', 'var(--diagram-region-b)'];
const PACKET_RADIUS = 4;
const PACKET_STROKE_WIDTH = 2;
const STROKE_SAMPLE_LENGTH = 2;
export const DIAGRAM_PACKET_FOOTPRINT = PACKET_RADIUS + PACKET_STROKE_WIDTH / 2;

type Sketch = ReturnType<typeof generator.rectangle>;
type MovingStroke = {
  path: VectorNode;
  translation?: { group: VectorNode; offsetX: number };
  deviceIds: readonly string[];
};

function outsideStage(stage: LayoutBounds, bounds: LayoutBounds) {
  return (
    bounds.left < stage.left ||
    bounds.right > stage.right ||
    bounds.top < stage.top ||
    bounds.bottom > stage.bottom
  );
}

function isAttachedDevice(obstacle: LayoutElement, deviceIds: readonly string[]) {
  return obstacle.mark && deviceIds.includes(obstacle.id);
}

function packetOverlaps(
  { points, deviceIds }: { points: readonly Point[]; deviceIds: readonly string[] },
  obstacles: readonly LayoutElement[],
  stage: LayoutBounds
) {
  const radius = DIAGRAM_PACKET_FOOTPRINT;
  if (
    points.some(([x, y]) =>
      outsideStage(stage, {
        left: x - radius,
        right: x + radius,
        top: y - radius,
        bottom: y + radius,
      })
    )
  )
    return true;
  return points
    .slice(1)
    .some((to, index) =>
      obstacles.some(
        obstacle =>
          !isAttachedDevice(obstacle, deviceIds) &&
          crossesLabel(points[index], to, obstacle.bounds, radius)
      )
    );
}

function appendSketch(parent: VectorNode, drawable: Sketch) {
  return generator.toPaths(drawable).map(path =>
    svg(parent, 'path', {
      d: path.d,
      stroke: path.stroke,
      fill: path.fill ?? 'none',
      'stroke-width': path.strokeWidth,
      'stroke-linejoin': 'round',
      'stroke-linecap': 'round',
    })
  );
}

function movingStrokeOverlaps(
  { path, deviceIds, translation }: MovingStroke,
  obstacles: readonly LayoutElement[],
  stage: LayoutBounds
) {
  const offsetX = translation?.offsetX ?? 0;
  const currentX = translation?.group.x ?? 0;
  // A draw-on stroke eventually exposes all its ink. The moving boundary sweeps sideways.
  return vectorBounds(path, false, STROKE_SAMPLE_LENGTH).some(({ left, right, ...vertical }) => {
    const swept = {
      ...vertical,
      left: left - currentX + Math.min(0, offsetX),
      right: right - currentX + Math.max(0, offsetX),
    };
    return (
      outsideStage(stage, swept) ||
      obstacles.some(
        obstacle => !isAttachedDevice(obstacle, deviceIds) && overlaps(swept, obstacle.bounds)
      )
    );
  });
}

export function diagramInk(surface: VectorNode) {
  const labels: LayoutElement[] = [];
  const marks: LayoutElement[] = [];
  const strokes: MovingStroke[] = [];
  let packetRoute: { points: readonly Point[]; deviceIds: readonly string[] } | undefined;
  const animations: Array<(progress: number) => void> = [];
  let seed = 0;
  const stroke = (color = ink) => ({
    seed: ++seed,
    stroke: color,
    roughness: 1.12,
    strokeWidth: 1.5,
  });

  function label(
    value: string,
    point: Point,
    {
      anchor = 'middle',
      data = false,
      part,
      owner,
    }: {
      anchor?: StudioAnchor;
      data?: boolean;
      part?: string;
      owner?: string;
    } = {}
  ) {
    const [x, y] = point;
    const node = textAt(surface, x, y, value, anchor, data ? 'diagram-data' : 'diagram-label');
    if (part) node.data.diagramPart = part;
    labels.push({
      id: `text-${labels.length}`,
      bounds: shiftBounds(node.glyphs().bounds, point),
      label: { fontPx: MIN_TEXT_PX },
      containerId: owner,
    });
    return node;
  }

  function box(x: number, y: number, width: number, height: number, region?: number) {
    const fill = region === undefined ? paper : regionColors[region % regionColors.length];
    appendSketch(
      surface,
      generator.rectangle(x, y, width, height, { ...stroke(), fill, fillStyle: 'solid' })
    );
  }

  function drawOn(drawable: Sketch, part: string, deviceIds: readonly string[]) {
    const paths = appendSketch(surface, drawable);
    paths.forEach(path => {
      strokes.push({ path, deviceIds });
      path.data.diagramPart = part;
      path.setAttribute('pathLength', 1);
      path.setAttribute('stroke-dasharray', 1);
    });
    animations.push(progress => {
      for (const path of paths) path.setAttribute('stroke-dashoffset', 1 - progress);
    });
  }

  function circleBit([x, y]: Point, [width, height]: Point) {
    drawOn(
      generator.ellipse(x, y, width, height, {
        ...stroke(accent),
        curveFitting: 1,
        roughness: 0.7,
      }),
      'decisive-bit',
      []
    );
  }

  function underline({ left, right, bottom }: LayoutBounds) {
    const y = bottom + MIN_TEXT_GAP_PX / 2;
    drawOn(generator.line(left, y, right, y, stroke(accent)), 'focus', []);
  }

  function arrow(
    points: [Point, Point, ...Point[]],
    { carriesPacket, deviceIds }: { carriesPacket: boolean; deviceIds: readonly string[] }
  ) {
    const from = points[points.length - 2];
    const to = points[points.length - 1];
    const angle = Math.atan2(from[1] - to[1], from[0] - to[0]);
    const directionLength = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const wingLength = Math.min(MIN_TEXT_GAP_PX, directionLength / 2);
    const wing = (direction: number): Point => [
      to[0] + wingLength * Math.cos(angle + direction),
      to[1] + wingLength * Math.sin(angle + direction),
    ];
    const arrowStroke = () => ({ ...stroke(accent), maxRandomnessOffset: 1, bowing: 0.4 });
    drawOn(generator.linearPath(points, arrowStroke()), 'arrow', deviceIds);
    drawOn(
      generator.linearPath([wing(0.5), to, wing(-0.5)], arrowStroke()),
      'arrowhead',
      deviceIds
    );
    if (carriesPacket) {
      packetRoute = { points, deviceIds };
      const token = svg(surface, 'circle', {
        r: PACKET_RADIUS,
        stroke: accent,
        'stroke-width': PACKET_STROKE_WIDTH,
        fill: paper,
      });
      token.data.diagramPart = 'packet';
      animations.push(progress => {
        const [x, y] = pointOnPath(points, progress);
        token.setAttribute('cx', x);
        token.setAttribute('cy', y);
      });
    }
  }

  function glyph(kind: keyof typeof diagramGlyphs | 'concept', [x, y]: Point, size: number) {
    if (kind === 'concept') {
      appendSketch(surface, generator.ellipse(x, y, size, size, stroke()));
      return;
    }
    const group = svg(surface, 'g', {
      transform: `translate(${x - size / 2} ${y - size / 2}) scale(${size / 24})`,
    });
    for (const path of diagramGlyphs[kind]) {
      appendSketch(group, generator.path(path, { ...stroke(), preserveVertices: true }));
    }
  }

  function port(point: Point, side: -1 | 1, name: string, owner: string) {
    const [x, y] = point;
    appendSketch(
      surface,
      generator.circle(x, y, 7, { ...stroke(accent), fill: paper, fillStyle: 'solid' })
    );
    appendSketch(
      surface,
      generator.linearPath(
        [
          [x, y - 4],
          [x, y - 8],
          [x - side * 4, y - 8],
        ],
        stroke(accent)
      )
    );
    label(name, [x - side * 4, y - 10], {
      anchor: side < 0 ? 'end' : 'start',
      data: true,
      part: 'port',
      owner,
    });
  }

  function boundary(x: number, y: number, height: number, oldX: number) {
    const group = svg(surface, 'g', {});
    group.data.diagramPart = 'boundary';
    const paths = appendSketch(group, generator.line(x, y, x, y + height, stroke(ink)));
    for (const path of paths) {
      strokes.push({ path, deviceIds: [], translation: { group, offsetX: oldX - x } });
    }
    animations.push(progress => {
      group.x = (oldX - x) * (1 - progress);
    });
  }

  function bit(x: number, y: number, width: number, height: number, before: number, after: number) {
    svg(surface, 'rect', {
      x,
      y,
      width,
      height,
      fill: regionColors[1],
      stroke: accent,
      'stroke-width': 0.5,
    });
    if (Math.max(before, after) <= x) return;
    const network = svg(surface, 'rect', { x, y, height, fill: regionColors[0] });
    network.data.diagramPart = 'network-bit';
    animate(progress => {
      const boundary = before + (after - before) * progress;
      network.setAttribute('width', Math.min(width, Math.max(0, boundary - x)));
    });
  }

  function animate(move: (progress: number) => void) {
    animations.push(move);
  }

  function motionOverlaps(stage: LayoutBounds) {
    const obstacles = [...labels, ...marks];
    return (
      strokes.some(stroke => movingStrokeOverlaps(stroke, obstacles, stage)) ||
      (packetRoute !== undefined && packetOverlaps(packetRoute, obstacles, stage))
    );
  }

  return {
    labels,
    marks,
    animate,
    label,
    box,
    circleBit,
    underline,
    arrow,
    glyph,
    port,
    boundary,
    bit,
    motionOverlaps,
    pose: (progress: number) => {
      for (const move of animations) move(progress);
    },
  };
}

export type DiagramInk = ReturnType<typeof diagramInk>;
