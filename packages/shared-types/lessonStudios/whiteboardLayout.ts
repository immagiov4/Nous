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
type BoardRelations = Pick<WhiteboardSpec, 'nodes' | 'links'>;
type LinkEnds = Pick<WhiteboardSpec['links'][number], 'from' | 'to'>;
type SiblingBoard = BoardRelations & { orderingLinks: LinkEnds[] };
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

function labelMetrics(label: string, style: 'diagram-label' | 'diagram-data' = 'diagram-label') {
  const { bounds } = studioTextShape(label, style, 'middle');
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

type LayerPosition = { rank: number; slot: number };

function orderLayer(
  layer: DiagramPlacement[],
  positions: ReadonlyMap<string, LayerPosition>,
  neighbours: ReadonlyMap<string, string[]>,
  direction: number
) {
  if (layer.length < 2) return;
  const movable = layer.flatMap((node, slot) => {
    const rank = positions.get(node.node.id)?.rank ?? 0;
    const linked = (neighbours.get(node.node.id) ?? []).flatMap(id => {
      const position = positions.get(id);
      return position && (rank - position.rank) * direction === 1 ? [position.slot] : [];
    });
    return linked.length ? [{ node, slot, barycenter: sum(linked) / linked.length }] : [];
  });
  const sorted = [...movable].sort((a, b) => a.barycenter - b.barycenter);
  for (const [index, { slot }] of movable.entries()) {
    const { node } = sorted[index];
    layer[slot] = node;
    const position = positions.get(node.node.id);
    if (position) position.slot = slot;
  }
}

// Sugiyama et al. (1981): sweep each way using neighbours' positions in the other layers.
function orderLayers(layers: DiagramPlacement[][], links: readonly LinkEnds[]) {
  const positions = new Map(
    layers.flatMap((layer, rank) =>
      layer.map((node, slot) => [node.node.id, { rank, slot }] as const)
    )
  );
  const neighbours = new Map<string, string[]>();
  for (const { from, to } of links) {
    neighbours.set(from, [...(neighbours.get(from) ?? []), to]);
    neighbours.set(to, [...(neighbours.get(to) ?? []), from]);
  }
  for (const direction of [1, -1]) {
    for (const layer of direction === 1 ? layers : [...layers].reverse())
      orderLayer(layer, positions, neighbours, direction);
  }
}

function packRows(
  nodes: DiagramPlacement[],
  arrangement: Arrangement,
  width: number,
  gap: number,
  rowGap: number,
  orderingLinks: readonly LinkEnds[] = []
): Area {
  const rows = rowsFor(nodes, arrangement, width, gap);
  if (orderingLinks.length) orderLayers(rows, orderingLinks);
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
  rowGap: number,
  orderingLinks: readonly LinkEnds[]
) {
  return arrangement === 'radial'
    ? packRadial(nodes, width, gap, rowGap)
    : packRows(nodes, arrangement, width, gap, rowGap, orderingLinks);
}

function findForks({ nodes, links }: BoardRelations) {
  return nodes.flatMap(({ id }) =>
    (['from', 'to'] as const).flatMap(end => {
      const opposite = end === 'from' ? 'to' : 'from';
      const branches = new Set(links.filter(link => link[end] === id).map(link => link[opposite]));
      return branches.size > 1 ? [[...branches]] : [];
    })
  );
}

function rowJoinsNeighbours(spec: BoardRelations) {
  return spec.links.every(({ from, to }) => {
    const parent = spec.nodes.find(node => node.id === from)?.parent;
    const siblings = spec.nodes.filter(node => node.parent === parent);
    const source = siblings.findIndex(node => node.id === from);
    const target = siblings.findIndex(node => node.id === to);
    return source >= 0 && target >= 0 && Math.abs(source - target) === 1;
  });
}

export function preferredWhiteboardLayout(spec: WhiteboardSpec): Arrangement {
  if (findForks(spec).length) return 'two-sides';
  return rowJoinsNeighbours(spec) ? 'row' : 'grid';
}

function groupForkBranches(nodes: WhiteboardNode[], forks: string[][]) {
  const groups = new Map(nodes.map(({ id }) => [id, id]));
  for (const branches of forks) {
    const first = groups.get(branches[0]);
    const members = new Set(branches.map(id => groups.get(id)));
    if (!first || members.has(undefined)) return undefined;
    for (const [id, group] of groups) {
      if (members.has(group)) groups.set(id, first);
    }
  }
  return groups;
}

function rankForkGroups(prerequisites: Map<string, Set<string>>) {
  const ranks = new Map<string, number>();
  const pending = [...prerequisites];
  while (pending.length) {
    const ready = pending.findIndex(([, predecessors]) =>
      [...predecessors].every(id => ranks.has(id))
    );
    if (ready < 0) return undefined;
    const [[group, predecessors]] = pending.splice(ready, 1);
    ranks.set(group, Math.max(0, ...[...predecessors].map(id => (ranks.get(id) ?? 0) + 1)));
  }
  return ranks;
}

function forkColumns(spec: BoardRelations) {
  const forks = findForks(spec);
  if (!forks.length) return undefined;
  const all = columnsForForks(spec, forks);
  if (all.length > 1) return all;
  // An edge between branches may also form a second fork with the opposite hub.
  // Keep the first viable fork when the two sets of constraints cannot share a layout.
  for (const fork of forks) {
    const columns = columnsForForks(spec, [fork]);
    if (columns.length > 1) return columns;
  }
  return [];
}

function columnsForForks(spec: BoardRelations, forks: string[][]) {
  // Rank whole sets of sibling branches so a shorter path can join a longer one at a fan-in.
  const groups = groupForkBranches(spec.nodes, forks);
  if (!groups) return [];
  const prerequisites = new Map([...groups.values()].map(group => [group, new Set<string>()]));
  for (const link of spec.links) {
    const from = groups.get(link.from);
    const to = groups.get(link.to);
    const predecessors = to && prerequisites.get(to);
    if (!from || !predecessors) return [];
    if (from !== to) predecessors.add(from);
  }
  const ranks = rankForkGroups(prerequisites);
  if (!ranks) return [];
  const columns: string[][] = [];
  for (const [id, group] of groups) {
    const rank = ranks.get(group);
    if (rank === undefined) throw new Error('Expected a rank for each whiteboard fork group');
    columns[rank] ??= [];
    columns[rank].push(id);
  }
  return columns;
}

function packColumns(columns: DiagramPlacement[][], gap: number, rowGap: number): Area {
  const areas = columns.map(column => packRows(column, 'column', Infinity, 0, rowGap));
  const height = Math.max(...areas.map(area => area.height));
  let left = 0;
  for (const [index, column] of columns.entries()) {
    for (const node of column) {
      node.at = [left + node.at[0], node.at[1] + (height - areas[index].height) / 2];
    }
    left += areas[index].width + gap;
  }
  return { width: left - gap, height };
}

function sum(widths: number[]) {
  return widths.reduce((total, width) => total + width, 0);
}

function widest(group: DiagramPlacement[]) {
  return Math.max(...group.map(node => node.width));
}

function labelVariants(spec: WhiteboardSpec) {
  const variants = new Map([...spec.nodes, ...spec.callouts].map(node => [node.id, [node.label]]));
  for (const beat of spec.beats) {
    if (beat.kind === 'replace') variants.get(beat.target)?.push(beat.label);
  }
  return variants;
}

function siblingBoards(spec: WhiteboardSpec) {
  const boards = new Map<string | undefined, SiblingBoard>();
  const parentOf = new Map(spec.nodes.map(node => [node.id, node.parent]));
  const containingLevels = (id: string) => {
    const levels = new Map<string | undefined, string>();
    for (let node: string | undefined = id; node; node = parentOf.get(node)) {
      const parent = parentOf.get(node);
      if (levels.has(parent)) break;
      levels.set(parent, node);
    }
    return levels;
  };
  for (const node of spec.nodes) {
    const siblings = boards.get(node.parent) ?? { nodes: [], links: [], orderingLinks: [] };
    siblings.nodes.push(node);
    boards.set(node.parent, siblings);
  }
  for (const link of spec.links) {
    const parent = parentOf.get(link.from);
    if (parent === parentOf.get(link.to)) boards.get(parent)?.links.push(link);
    // At the first common level a link between descendants orders their containing boxes.
    const source = containingLevels(link.from);
    for (const [parent, to] of containingLevels(link.to)) {
      const from = source.get(parent);
      if (!from) continue;
      if (from !== to) boards.get(parent)?.orderingLinks.push({ from, to });
      break;
    }
  }
  return boards;
}

export function fillsWhiteboardStage(spec: WhiteboardSpec) {
  return (
    spec.nodes.some(node => node.shape !== 'text') &&
    (spec.nodes.length > 1 || spec.callouts.length === 0)
  );
}

export function layoutWhiteboard(
  spec: WhiteboardSpec,
  { width, height }: Area,
  { enlarge = true, useForkColumns = true } = {}
) {
  const siblings = siblingBoards(spec);
  const columnsByParent = new Map(
    [...siblings].map(([parent, board]) => [
      parent,
      useForkColumns ? forkColumns(board) : undefined,
    ])
  );
  if ([...columnsByParent.values()].some(columns => columns?.length === 0))
    return new Map<string, DiagramPlacement>();
  const columns = columnsByParent.get(undefined);
  const arrangement = spec.layout === 'row' && !rowJoinsNeighbours(spec) ? 'grid' : spec.layout;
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
    const sizes = [...labels.values()].map(label => labelMetrics(label));
    const headingHeight = Math.max(...sizes.map(size => size.height), iconSize) + 2 * INSET;
    const contents = packChildren(node, available, glyphSize);
    const fullWidth =
      Math.max(contents.occupied.width, ...sizes.map(size => size.width + iconWidth)) + 2 * INSET;
    return {
      at: [0, 0],
      node,
      labels,
      width: fullWidth,
      height: headingHeight + (contents.roots.length ? contents.occupied.height + INSET : 0),
      headingHeight,
      children: contents.roots,
      scale: 1,
      iconSize,
    };
  }
  const rootBoard = siblings.get(undefined) ?? { nodes: [], links: [], orderingLinks: [] };
  const rootNodes = rootBoard.nodes;
  const availableWidth = width - 2 * GAP;
  const availableHeight = height - 2 * GAP;
  function packFork(
    board: SiblingBoard,
    fork: string[][],
    glyphSize: number,
    connectorGap = gap,
    widthBudget = availableWidth
  ) {
    const nodeColumns = fork.map(ids => board.nodes.filter(node => ids.includes(node.id)));
    const space = widthBudget - (fork.length - 1) * connectorGap;
    let groups = nodeColumns.map(column => column.map(node => place(node, Infinity, glyphSize)));
    const ideal = groups.map(widest);
    if (sum(ideal) > space) {
      const minimum = nodeColumns.map(column =>
        widest(column.map(node => place(node, 0, glyphSize)))
      );
      const minimumWidth = sum(minimum);
      const fraction = Math.max(0, space - minimumWidth) / (sum(ideal) - minimumWidth || 1);
      groups = nodeColumns.map((column, index) => {
        const limit = minimum[index] + fraction * (ideal[index] - minimum[index]);
        return column.map(node => place(node, limit, glyphSize));
      });
    }
    const naturalWidth = sum(groups.map(widest));
    const captionWidth = Math.max(
      0,
      ...board.links.map(link => labelMetrics(link.label ?? '').width)
    );
    const columnGap = Math.max(
      connectorGap,
      Math.min(captionWidth + 2 * GAP, (widthBudget - naturalWidth) / (fork.length - 1))
    );
    const byId = new Map(groups.flat().map(node => [node.node.id, node]));
    const roots = board.nodes.flatMap(node => byId.get(node.id) ?? []);
    orderLayers(groups, board.orderingLinks);
    return { roots, occupied: packColumns(groups, columnGap, GAP) };
  }
  function packChildren(node: WhiteboardNode, available: number, glyphSize: number) {
    const board = siblings.get(node.id);
    if (!board) return { roots: [], occupied: { width: 0, height: 0 } };
    const fork = columnsByParent.get(node.id);
    const preferred = node.layout ?? 'row';
    const arrangement = preferred === 'row' && !rowJoinsNeighbours(board) ? 'grid' : preferred;
    const gap = board.links.length ? CONNECTOR_GAP : GAP;
    const contents = fork
      ? packFork(board, fork, glyphSize, gap, available)
      : (() => {
          const roots = board.nodes.map(child => place(child, available, glyphSize));
          return {
            roots,
            occupied: pack(
              roots,
              arrangement,
              available,
              gap,
              gap,
              arrangement !== 'row' ? board.orderingLinks : []
            ),
          };
        })();
    const notes = spec.callouts
      .filter(
        note =>
          board.nodes.some(child => child.id === note.target) ||
          board.links.some(link => link.id === note.target)
      )
      .map(note => {
        const sizes = (variants.get(note.id) ?? [note.label]).map(label =>
          labelMetrics(
            wrapWhiteboardText(label, width / 2),
            note.style === 'number' ? 'diagram-data' : 'diagram-label'
          )
        );
        return {
          width: Math.max(...sizes.map(size => size.width)),
          height: Math.max(...sizes.map(size => size.height)),
        };
      });
    contents.occupied.width = Math.max(
      contents.occupied.width,
      ...notes.map(note => note.width + 2 * INSET)
    );
    contents.occupied.height += sum(notes.map(note => note.height + 2 * INSET + GAP));
    return contents;
  }
  function packRoots(arrangement: Arrangement, glyphSize: number, columns?: number) {
    const columnWidth = columns ? (availableWidth - (columns - 1) * gap) / columns : availableWidth;
    const roots = rootNodes.map(node => place(node, columnWidth, glyphSize));
    return {
      roots,
      occupied: pack(
        roots,
        arrangement,
        availableWidth,
        gap,
        rowGap,
        arrangement !== 'row' ? rootBoard.orderingLinks : []
      ),
    };
  }
  const fits = ({ width, height }: Area) => width <= availableWidth && height <= availableHeight;
  function choosePack() {
    if (columns) {
      const standard = packFork(rootBoard, columns, WHITEBOARD_ICON_SIZE);
      if (fits(standard.occupied)) return standard;
      const textOnly = packFork(rootBoard, columns, 0);
      return fits(textOnly.occupied) ? textOnly : packFork(rootBoard, columns, 0, GAP, width - GAP);
    }
    let standard = packRoots(arrangement, WHITEBOARD_ICON_SIZE);
    if (
      arrangement === 'row' &&
      standard.occupied.height > Math.max(...standard.roots.map(root => root.height))
    ) {
      const compact = packRoots(arrangement, MIN_TEXT_PX);
      if (compact.occupied.height === Math.max(...compact.roots.map(root => root.height)))
        standard = compact;
    }
    if (fits(standard.occupied)) return standard;
    const textOnly = packRoots(arrangement, 0);
    if (
      textOnly.occupied.height > availableHeight &&
      rootNodes.length > 1 &&
      arrangement !== 'radial'
    )
      return packRoots('grid', 0, columnCount('grid', rootNodes.length));
    return textOnly;
  }
  const { roots, occupied } = choosePack();
  const fitScale = Math.max(
    1,
    Math.min(
      Math.max(width * MIN_WHITEBOARD_STAGE_SHARE, availableWidth - 2 * GAP) / occupied.width,
      Math.max(height * MIN_WHITEBOARD_STAGE_SHARE, availableHeight - 2 * GAP) / occupied.height,
      availableWidth / occupied.width,
      availableHeight / occupied.height
    )
  );
  const scale = enlarge && fillsWhiteboardStage(spec) ? fitScale : 1;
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
