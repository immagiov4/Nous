import { NEUTRAL_DIAGRAM_ICON } from './geometryStudioSpec';
import { MIN_TEXT_GAP_PX, MIN_TEXT_PX } from './layoutValidation';
import { studioTextShape } from './studioTypography';
import type { Point } from './vectorScene';
import type { WhiteboardNode, WhiteboardSpec } from './whiteboardSpec';

const GAP = MIN_TEXT_GAP_PX;
export const WHITEBOARD_INSET = GAP;
const INSET = WHITEBOARD_INSET;
const CONNECTOR_GAP = 3 * GAP;
const WHITEBOARD_ICON_SIZE = 24;
export const MIN_WHITEBOARD_STAGE_SHARE = 0.8;

type Arrangement = WhiteboardSpec['layout'];
type Area = { width: number; height: number };
export type DiagramPlacement = Area & {
  at: Point;
  labels: ReadonlyMap<string, string>;
  node: WhiteboardNode;
  headingHeight: number;
  children: DiagramPlacement[];
  scale: number;
  iconSize: number;
};

function labelMetrics(label: string) {
  const { bounds } = studioTextShape(label, 'diagram-label', 'middle');
  return { width: bounds.right - bounds.left, height: bounds.bottom - bounds.top };
}

export function wrapWhiteboardText(label: string, width: number) {
  const lines: string[] = [];
  let line = '';
  for (const word of label.split(/\s+/u)) {
    const next = line ? `${line} ${word}` : word;
    if (line && labelMetrics(next).width > width) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  return [...lines, line].join('\n');
}

function columnCount(arrangement: Arrangement, count: number) {
  if (arrangement === 'column' || arrangement === 'nested') return 1;
  if (arrangement === 'two-sides') return 2;
  if (arrangement === 'grid') return Math.ceil(Math.sqrt(count));
  return count;
}

function rowsFor(nodes: DiagramPlacement[], arrangement: Arrangement, width: number, gap: number) {
  const rows: DiagramPlacement[][] = [];
  let current: DiagramPlacement[] = [];
  let rowWidth = 0;
  const maxColumns = columnCount(arrangement, nodes.length);
  for (const child of nodes) {
    if (current.length && (current.length >= maxColumns || rowWidth + gap + child.width > width)) {
      rows.push(current);
      current = [];
      rowWidth = 0;
    }
    rowWidth += (current.length ? gap : 0) + child.width;
    current.push(child);
  }
  if (current.length) rows.push(current);
  return rows;
}

function rowSize(nodes: DiagramPlacement[], gap: number) {
  return {
    width: nodes.reduce((width, node) => width + node.width, gap * (nodes.length - 1)),
    height: Math.max(...nodes.map(node => node.height)),
  };
}

function packRows(
  nodes: DiagramPlacement[],
  arrangement: Arrangement,
  width: number,
  gap: number,
  rowGap: number
): Area {
  const rows = rowsFor(nodes, arrangement, width, gap);
  const dimensions = rows.map(row => rowSize(row, gap));
  const totalWidth = Math.max(0, ...dimensions.map(row => row.width));
  let top = 0;
  for (const [index, row] of rows.entries()) {
    const area = dimensions[index];
    let x = (totalWidth - area.width) / 2;
    for (const child of row) {
      child.at = [x, top + (area.height - child.height) / 2];
      x += child.width + gap;
    }
    top += area.height + rowGap;
  }
  return { width: totalWidth, height: Math.max(0, top - rowGap) };
}

function packRadial(nodes: DiagramPlacement[], width: number, gap: number, rowGap: number): Area {
  if (nodes.length < 3) return packRows(nodes, 'row', width, gap, rowGap);
  const largest = Math.max(...nodes.map(node => Math.hypot(node.width, node.height)));
  const radius = (largest + gap) / (2 * Math.sin(Math.PI / nodes.length));
  for (const [index, node] of nodes.entries()) {
    const angle = -Math.PI / 2 + (index / nodes.length) * 2 * Math.PI;
    node.at = [
      Math.cos(angle) * radius - node.width / 2,
      Math.sin(angle) * radius - node.height / 2,
    ];
  }
  const left = Math.min(...nodes.map(node => node.at[0]));
  const top = Math.min(...nodes.map(node => node.at[1]));
  for (const node of nodes) node.at = [node.at[0] - left, node.at[1] - top];
  return {
    width: Math.max(...nodes.map(node => node.at[0] + node.width)),
    height: Math.max(...nodes.map(node => node.at[1] + node.height)),
  };
}

function pack(
  nodes: DiagramPlacement[],
  arrangement: Arrangement,
  width: number,
  gap: number,
  rowGap: number
) {
  return arrangement === 'radial'
    ? packRadial(nodes, width, gap, rowGap)
    : packRows(nodes, arrangement, width, gap, rowGap);
}

function labelVariants(spec: WhiteboardSpec) {
  const variants = new Map(spec.nodes.map(node => [node.id, [node.label]]));
  for (const beat of spec.beats) {
    if (beat.kind === 'replace') variants.get(beat.target)?.push(beat.label);
  }
  return variants;
}

export function fillsWhiteboardStage(spec: WhiteboardSpec) {
  return (
    spec.nodes.some(node => node.shape !== 'text') &&
    (spec.nodes.length > 1 || spec.callouts.length === 0)
  );
}

export function layoutWhiteboard(spec: WhiteboardSpec, { width, height }: Area) {
  const variants = labelVariants(spec);
  const gap = spec.links.length ? CONNECTOR_GAP : GAP;
  const rowGap = Math.max(
    gap,
    ...spec.links.flatMap(({ label }) => {
      if (!label) return [];
      const caption = spec.layout === 'column' ? wrapWhiteboardText(label, width / 2) : label;
      return [labelMetrics(caption).height + 2 * GAP];
    })
  );
  const children = new Map<string | undefined, WhiteboardNode[]>();
  for (const node of spec.nodes) {
    const siblings = children.get(node.parent) ?? [];
    siblings.push(node);
    children.set(node.parent, siblings);
  }
  function place(node: WhiteboardNode, maxWidth: number, glyphSize: number): DiagramPlacement {
    const available = maxWidth - 2 * INSET;
    const iconSize = node.icon && node.icon !== NEUTRAL_DIAGRAM_ICON ? glyphSize : 0;
    const iconWidth = iconSize ? iconSize + GAP : 0;
    const labels = new Map(
      (variants.get(node.id) ?? [node.label]).map(label => [
        label,
        wrapWhiteboardText(label, available - iconWidth),
      ])
    );
    const sizes = [...labels.values()].map(labelMetrics);
    const headingHeight = Math.max(...sizes.map(size => size.height), iconSize) + 2 * INSET;
    const placedChildren = (children.get(node.id) ?? []).map(child =>
      place(child, available, glyphSize)
    );
    const contents = pack(placedChildren, node.layout ?? 'row', available, GAP, GAP);
    const fullWidth =
      Math.max(contents.width, ...sizes.map(size => size.width + iconWidth)) + 2 * INSET;
    return {
      at: [0, 0],
      node,
      labels,
      width: fullWidth,
      height: headingHeight + (placedChildren.length ? contents.height + INSET : 0),
      headingHeight,
      children: placedChildren,
      scale: 1,
      iconSize,
    };
  }
  const rootNodes = children.get(undefined) ?? [];
  const availableWidth = width - 2 * GAP;
  const availableHeight = height - 2 * GAP;
  function packRoots(arrangement: Arrangement, glyphSize: number, columns?: number) {
    const columnWidth = columns ? (availableWidth - (columns - 1) * gap) / columns : availableWidth;
    const roots = rootNodes.map(node => place(node, columnWidth, glyphSize));
    return { roots, occupied: pack(roots, arrangement, availableWidth, gap, rowGap) };
  }
  let { roots, occupied } = packRoots(spec.layout, WHITEBOARD_ICON_SIZE);
  if (spec.layout === 'row' && occupied.height > Math.max(...roots.map(root => root.height))) {
    const compact = packRoots(spec.layout, MIN_TEXT_PX);
    if (compact.occupied.height === Math.max(...compact.roots.map(root => root.height))) {
      ({ roots, occupied } = compact);
    }
  }
  if (occupied.width > availableWidth || occupied.height > availableHeight) {
    ({ roots, occupied } = packRoots(spec.layout, 0));
    if (occupied.height > availableHeight && rootNodes.length > 1 && spec.layout !== 'radial')
      ({ roots, occupied } = packRoots('grid', 0, columnCount('grid', rootNodes.length)));
  }
  const fitScale = Math.max(
    1,
    Math.min(
      Math.max(width * MIN_WHITEBOARD_STAGE_SHARE, availableWidth - 2 * GAP) / occupied.width,
      Math.max(height * MIN_WHITEBOARD_STAGE_SHARE, availableHeight - 2 * GAP) / occupied.height,
      availableWidth / occupied.width,
      availableHeight / occupied.height
    )
  );
  const scale = fillsWhiteboardStage(spec) ? fitScale : 1;
  const origin: Point = [
    Math.max(0, (width - occupied.width * scale) / 2),
    Math.max(0, (height - occupied.height * scale) / 2),
  ];
  const placements = new Map<string, DiagramPlacement>();
  function collect(node: DiagramPlacement, [left, top]: Point) {
    node.at = [left + node.at[0] * scale, top + node.at[1] * scale];
    node.width *= scale;
    node.height *= scale;
    node.headingHeight *= scale;
    node.scale = scale;
    placements.set(node.node.id, node);
    const inner: Point = [node.at[0] + INSET * scale, node.at[1] + node.headingHeight];
    for (const child of node.children) collect(child, inner);
  }
  for (const root of roots) collect(root, origin);
  return placements;
}
