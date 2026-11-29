import rough from 'roughjs';
import { textAt } from './chart';
import { diagramGlyphs } from './diagramGlyphs';
import { pointOnPath } from './diagramRoute';
import { type LayoutElement, MIN_TEXT_PX } from './layoutValidation';
import type { StudioAnchor } from './studioTypography';
import { type Point, shiftBounds, svg, type VectorNode } from './vectorScene';

const generator = rough.generator();
const ink = 'var(--diagram-ink)';
const accent = 'var(--diagram-accent)';
const paper = 'var(--diagram-paper)';
const regionColors = ['var(--diagram-region-a)', 'var(--diagram-region-b)'];
const PACKET_RADIUS = 4;
const PACKET_STROKE_WIDTH = 2;
export const DIAGRAM_PACKET_FOOTPRINT = PACKET_RADIUS + PACKET_STROKE_WIDTH / 2;

type Sketch = ReturnType<typeof generator.rectangle>;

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

export function diagramInk(surface: VectorNode) {
  const labels: LayoutElement[] = [];
  const marks: LayoutElement[] = [];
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

  function drawOn(drawable: Sketch, part: string) {
    const paths = appendSketch(surface, drawable);
    paths.forEach(path => {
      path.data.diagramPart = part;
      path.setAttribute('pathLength', 1);
      path.setAttribute('stroke-dasharray', 1);
    });
    animations.push(progress => {
      for (const path of paths) path.setAttribute('stroke-dashoffset', 1 - progress);
    });
  }

  function focus([x, y]: Point, width: number, height: number, part = 'focus') {
    drawOn(generator.ellipse(x, y, width, height, stroke(accent)), part);
  }

  function arrow(points: [Point, Point, ...Point[]], carriesPacket: boolean) {
    const from = points[points.length - 2];
    const to = points[points.length - 1];
    const angle = Math.atan2(from[1] - to[1], from[0] - to[0]);
    const wing = (direction: number): Point => [
      to[0] + 8 * Math.cos(angle + direction),
      to[1] + 8 * Math.sin(angle + direction),
    ];
    drawOn(generator.linearPath(points, stroke(accent)), 'arrow');
    drawOn(generator.linearPath([wing(0.5), to, wing(-0.5)], stroke(accent)), 'arrowhead');
    if (carriesPacket) {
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
    appendSketch(group, generator.line(x, y, x, y + height, stroke(ink)));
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

  return {
    labels,
    marks,
    animate,
    label,
    box,
    focus,
    arrow,
    glyph,
    port,
    boundary,
    bit,
    pose: (progress: number) => {
      for (const move of animations) move(progress);
    },
  };
}

export type DiagramInk = ReturnType<typeof diagramInk>;
