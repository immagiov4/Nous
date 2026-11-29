import { MIN_TEXT_GAP_PX, MIN_TEXT_PX } from './layoutValidation';
import { studioTextShape } from './studioTypography';
import type { Point } from './vectorScene';
import type { WhiteboardNode, WhiteboardSpec } from './whiteboardSpec';

const GAP = MIN_TEXT_GAP_PX;
const INSET = GAP / 2;
const CONNECTOR_GAP = 3 * GAP;
export const WHITEBOARD_ICON_SIZE = 24;

type Arrangement = WhiteboardSpec['layout'];
type Area = { width: number; height: number };
export type DiagramPlacement = Area & {
  at: Point;
  labels: ReadonlyMap<string, string>;
  node: WhiteboardNode;
  headingHeight: number;
  children: DiagramPlacement[];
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
  const side = 2 * radius + largest;
  for (const [index, node] of nodes.entries()) {
    const angle = -Math.PI / 2 + (index / nodes.length) * 2 * Math.PI;
    node.at = [
      side / 2 + Math.cos(angle) * radius - node.width / 2,
      side / 2 + Math.sin(angle) * radius - node.height / 2,
    ];
  }
  return { width: side, height: side };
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

export function layoutWhiteboard(spec: WhiteboardSpec, { width, height }: Area) {
  const variants = labelVariants(spec);
  const gap = spec.links.length ? CONNECTOR_GAP : GAP;
  const rowGap = Math.max(
    gap,
    ...spec.links.flatMap(link => (link.label ? [labelMetrics(link.label).height + 2 * GAP] : []))
  );
  const children = new Map<string | undefined, WhiteboardNode[]>();
  for (const node of spec.nodes) {
    const siblings = children.get(node.parent) ?? [];
    siblings.push(node);
    children.set(node.parent, siblings);
  }
  function place(node: WhiteboardNode, maxWidth: number): DiagramPlacement {
    const available = maxWidth - 2 * INSET;
    const labels = new Map(
      (variants.get(node.id) ?? [node.label]).map(label => [
        label,
        wrapWhiteboardText(label, available),
      ])
    );
    const sizes = [...labels.values()].map(labelMetrics);
    const iconWidth = node.icon ? WHITEBOARD_ICON_SIZE + GAP : 0;
    const headingHeight =
      Math.max(
        MIN_TEXT_PX,
        ...sizes.map(size => size.height),
        node.icon ? WHITEBOARD_ICON_SIZE : 0
      ) +
      2 * INSET;
    const placedChildren = (children.get(node.id) ?? []).map(child => place(child, available));
    const contents = pack(placedChildren, node.layout ?? 'row', available, gap, rowGap);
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
    };
  }
  const roots = (children.get(undefined) ?? []).map(node => place(node, width - GAP * 2));
  const occupied = pack(roots, spec.layout, width - GAP * 2, gap, rowGap);
  const origin: Point = [
    Math.max(GAP, (width - occupied.width) / 2),
    Math.max(GAP, (height - occupied.height) / 2),
  ];
  const placements = new Map<string, DiagramPlacement>();
  function collect(node: DiagramPlacement, [left, top]: Point) {
    node.at = [node.at[0] + left, node.at[1] + top];
    placements.set(node.node.id, node);
    const inner: Point = [node.at[0] + INSET, node.at[1] + node.headingHeight];
    for (const child of node.children) collect(child, inner);
  }
  for (const root of roots) collect(root, origin);
  return placements;
}
