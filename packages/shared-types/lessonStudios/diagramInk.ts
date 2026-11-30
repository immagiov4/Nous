import rough from 'roughjs';
import { textAt } from './chart';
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
const BOX_CORNER_FRACTION = 0.25;
const MAX_BOX_CORNER_RADIUS = 12;
const BOX_RANDOMNESS_OFFSET = 0.75;
const STROKE_SAMPLE_LENGTH = 2;

type Sketch = ReturnType<typeof generator.rectangle>;
export type DiagramIconNodes = Readonly<
  Record<string, ReadonlyArray<readonly [string, Record<string, string>]>>
>;
type MovingStroke = {
  path: VectorNode;
  crossedLabel?: string;
};

function outsideStage(stage: LayoutBounds, bounds: LayoutBounds) {
  return (
    bounds.left < stage.left ||
    bounds.right > stage.right ||
    bounds.top < stage.top ||
    bounds.bottom > stage.bottom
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

function strokeOverlaps(
  { path, crossedLabel }: MovingStroke,
  obstacles: readonly LayoutElement[],
  stage: LayoutBounds
) {
  // A draw-on stroke eventually exposes all of its ink.
  return vectorBounds(path, false, STROKE_SAMPLE_LENGTH).some(
    bounds =>
      outsideStage(stage, bounds) ||
      obstacles.some(obstacle => obstacle.id !== crossedLabel && overlaps(bounds, obstacle.bounds))
  );
}

export function diagramInk(surface: VectorNode) {
  const labels: LayoutElement[] = [];
  const marks: LayoutElement[] = [];
  const strokes: MovingStroke[] = [];
  const animations: Array<(progress: number) => void> = [];
  let seed = 0;
  const stroke = (color = ink) => ({
    seed: ++seed,
    stroke: color,
    roughness: 1.12,
    strokeWidth: 1.5,
  });
  const connectorStroke = () => ({ ...stroke(accent), maxRandomnessOffset: 1, bowing: 0.4 });

  function label(
    value: string,
    point: Point,
    {
      anchor = 'middle',
      data = false,
      part,
      owner,
      fontPx = MIN_TEXT_PX,
    }: {
      anchor?: StudioAnchor;
      data?: boolean;
      part?: string;
      owner?: string;
      fontPx?: number;
    } = {}
  ) {
    const [x, y] = point;
    const node = textAt(surface, x, y, value, anchor, data ? 'diagram-data' : 'diagram-label');
    if (node.label) node.label.size = fontPx;
    if (part) node.data.diagramPart = part;
    labels.push({
      id: `text-${labels.length}`,
      bounds: shiftBounds(node.glyphs().bounds, point),
      label: { fontPx },
      containerId: owner,
    });
    return node;
  }

  function box(x: number, y: number, width: number, height: number, region?: number) {
    const fill = region === undefined ? paper : regionColors[region % regionColors.length];
    const radius = Math.min(MAX_BOX_CORNER_RADIUS, Math.min(width, height) * BOX_CORNER_FRACTION);
    const right = x + width;
    const bottom = y + height;
    const corner = `A ${radius} ${radius} 0 0 1`;
    const outline = [
      `M ${right - radius} ${y}`,
      `${corner} ${right} ${y + radius}`,
      `V ${bottom - radius}`,
      `${corner} ${right - radius} ${bottom}`,
      `H ${x + radius}`,
      `${corner} ${x} ${bottom - radius}`,
      `V ${y + radius}`,
      `${corner} ${x + radius} ${y}`,
      'Z',
    ].join(' ');
    appendSketch(
      surface,
      generator.path(outline, {
        ...stroke(),
        fill,
        fillStyle: 'solid',
        preserveVertices: true,
        // Keep the corner control points close to the arc in both the stroke and the fill.
        maxRandomnessOffset: BOX_RANDOMNESS_OFFSET,
        fillShapeRoughnessGain: 0,
      })
    );
  }

  function drawOn(
    drawable: Sketch,
    part: string,
    { animated = true, crossedLabel }: { animated?: boolean; crossedLabel?: string } = {}
  ) {
    const paths = appendSketch(surface, drawable);
    paths.forEach(path => {
      strokes.push({ path, crossedLabel });
      path.data.diagramPart = part;
      if (part === 'highlight') path.setAttribute('opacity', 0.3);
      path.setAttribute('pathLength', 1);
      path.setAttribute('stroke-dasharray', 1);
    });
    if (animated) {
      animations.push(progress => {
        for (const path of paths) path.setAttribute('stroke-dashoffset', 1 - progress);
      });
    } else for (const path of paths) path.setAttribute('stroke-dashoffset', 0);
  }

  function underline({ left, right, bottom }: LayoutBounds) {
    const y = bottom + MIN_TEXT_GAP_PX / 2;
    drawOn(generator.line(left, y, right, y, stroke(accent)), 'focus');
  }

  function connector(points: [Point, Point, ...Point[]], arrowhead: boolean, animated: boolean) {
    const [x, y] = points[points.length - 1];
    const [fromX, fromY] = points[points.length - 2];
    const direction = Math.atan2(fromY - y, fromX - x);
    const size = Math.min(MIN_TEXT_GAP_PX, Math.hypot(fromX - x, fromY - y) / 2);
    drawOn(generator.linearPath(points, connectorStroke()), 'arrow', { animated });
    if (!arrowhead) return;
    const wing = (delta: number): Point => [
      x + size * Math.cos(direction + delta),
      y + size * Math.sin(direction + delta),
    ];
    drawOn(generator.linearPath([wing(0.5), [x, y], wing(-0.5)], connectorStroke()), 'arrowhead', {
      animated,
    });
  }

  function symbol([x, y]: Point, size: number, iconNodes: DiagramIconNodes[string] | undefined) {
    if (!iconNodes?.length) return;
    const group = svg(surface, 'g', {
      transform: `translate(${x} ${y}) scale(${size / 24})`,
      fill: 'none',
      stroke: ink,
      'stroke-width': 1.75,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    });
    for (const [tag, attrs] of iconNodes) {
      if (
        tag === 'path' ||
        tag === 'circle' ||
        tag === 'rect' ||
        tag === 'line' ||
        tag === 'ellipse' ||
        tag === 'polyline'
      )
        svg(group, tag, attrs);
    }
  }

  function emphasisMark(
    mark: 'circle' | 'underline' | 'cross-out' | 'highlight',
    { left, right, top, bottom }: LayoutBounds,
    target: string
  ) {
    if (mark === 'underline') return underline({ left, right, top, bottom });
    const mid = (top + bottom) / 2;
    if (mark === 'circle') {
      const margin = MIN_TEXT_GAP_PX;
      drawOn(
        generator.ellipse(
          (left + right) / 2,
          mid,
          (right - left) * Math.SQRT2 + margin,
          (bottom - top) * Math.SQRT2 + margin,
          {
            ...stroke(accent),
            curveFitting: 1,
            roughness: 0.7,
          }
        ),
        'focus'
      );
      return;
    }
    const line = generator.line(left, mid, right, mid, {
      ...stroke(accent),
      strokeWidth: mark === 'highlight' ? MIN_TEXT_PX : 2,
    });
    drawOn(line, mark, { crossedLabel: target });
  }

  function animate(move: (progress: number) => void) {
    animations.push(move);
  }

  function motionOverlaps(stage: LayoutBounds) {
    const obstacles = [...labels, ...marks];
    return strokes.some(stroke => strokeOverlaps(stroke, obstacles, stage));
  }

  return {
    labels,
    marks,
    animate,
    label,
    box,
    underline,
    connector,
    symbol,
    emphasisMark,
    motionOverlaps,
    pose: (progress: number) => {
      for (const move of animations) move(progress);
    },
  };
}

export type DiagramInk = ReturnType<typeof diagramInk>;
