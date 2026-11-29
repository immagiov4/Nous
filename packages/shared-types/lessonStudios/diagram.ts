import { diagram as stage } from './chart';
import { readerStudioViewports, type StudioViewport } from './chartDimensions';
import { diagramCopy as copy } from './diagram.copy.it';
import { DIAGRAM_PACKET_FOOTPRINT, type DiagramInk, diagramInk } from './diagramInk';
import { crossesLabel } from './diagramRoute';
import {
  type DiagramBitStrip,
  type DiagramBoard,
  type DiagramSpec,
  octetBits,
} from './diagramSpec';
import {
  checkStudioLayout,
  MIN_TEXT_GAP_PX,
  MIN_TEXT_PX,
  type StudioCheck,
} from './layoutValidation';
import { MOVE } from './motionTiming';
import { studioTextShape } from './studioTypography';
import { type Point, VectorNode } from './vectorScene';

const PAD = MIN_TEXT_GAP_PX;
const NODE_LABEL_GAP = MIN_TEXT_PX / 2 + PAD / 2;
const BASELINE_DESCENDER = MIN_TEXT_PX / 4;
const PACKET_HEIGHT = (MIN_TEXT_PX + PAD) * 2 + PAD;
const REGION_HEADING = MIN_TEXT_PX + PAD * 3;
const BIT_ROW_GAP = MIN_TEXT_PX * 2 + PAD;
const BIT_BAND_HEIGHT = REGION_HEADING + 3 * PAD + 2 * BIT_ROW_GAP;
const MOVE_FRACTION = 0.8;

// Explicit acceptance rectangles accompany the measured reader rectangles.
export const diagramViewports = {
  ...readerStudioViewports,
  briefDesktop: { width: 403, height: 204.72 },
  briefPhone: { width: 274, height: 139.19 },
  wideDesktop: { width: 650, height: 330 },
  widePhone: { width: 350, height: 178 },
} as const satisfies Record<string, StudioViewport>;

type PlacedNode = {
  at: Point;
  label: string;
  size: number;
  region?: { left: number; right: number };
};

function glyphBounds({ at: [x, y], size }: PlacedNode) {
  const radius = size / 2;
  return { left: x - radius, top: y - radius, right: x + radius, bottom: y + radius };
}

function glyphSizeForRows(preferred: number, rowHeight: number) {
  const available = rowHeight - NODE_LABEL_GAP - PAD - BASELINE_DESCENDER;
  return Math.max(MIN_TEXT_PX, Math.min(preferred, available));
}

function drawBitStrip(
  paint: DiagramInk,
  spec: DiagramBitStrip,
  { width, height }: StudioViewport,
  index: number
) {
  const { prefix, highlight } = spec.beats[index];
  const earlierPrefix = spec.beats[index - 1]?.prefix ?? prefix;
  const bandHeight = Math.min(height, BIT_BAND_HEIGHT);
  const top = (height - bandHeight) / 2;
  const step = (width - PAD * 5) / 32;
  const bitX = (bit: number) => PAD + bit * step + Math.floor(Math.min(bit, 31) / 8) * PAD;
  const boundaryX = (bit: number) =>
    bitX(bit) - (bit % 8 === 0 && bit > 0 && bit < 32 ? PAD / 2 : 0);
  const previousBoundary = boundaryX(earlierPrefix);
  const boundary = boundaryX(prefix);
  for (let bit = 0; bit < 32; bit++) {
    paint.bit(bitX(bit), top + PAD * 2, step, MIN_TEXT_PX, previousBoundary, boundary);
  }
  paint.boundary(boundary, top + PAD, MIN_TEXT_PX + 2 * PAD, previousBoundary);
  const prefixLabel = paint.label(copy.prefix(prefix), [width - PAD, top + REGION_HEADING + PAD], {
    anchor: 'end',
    data: true,
  });
  if (prefix !== earlierPrefix) {
    paint.animate(progress => {
      prefixLabel.opacity = progress === 1 ? 1 : 0;
    });
  }
  const firstBit = PAD + 3 * MIN_TEXT_PX;
  const bitSpacing = (width - PAD - firstBit) / 8;
  const bottom = top + bandHeight - PAD * 2;
  for (const [row, octet] of spec.octets.entries()) {
    const y = bottom - (1 - row) * BIT_ROW_GAP;
    paint.label(copy.octet(octet), [PAD, y], { anchor: 'start', data: true });
    for (const [i, bit] of [...octetBits(octet)].entries()) {
      const x = firstBit + bitSpacing * (i + 0.5);
      paint.label(bit, [x, y], { data: true, part: 'bit-value' });
      if (i === (highlight ?? -1) - 24)
        paint.focus(
          [x, y - MIN_TEXT_PX / 3],
          MIN_TEXT_PX + PAD / 2,
          MIN_TEXT_PX + PAD / 2,
          'decisive-bit'
        );
    }
  }
}

function describeFrame(spec: DiagramSpec, index: number) {
  if (spec.kind === 'bit-strip') {
    const beat = spec.beats[index];
    if (!beat) return spec.title;
    return [
      spec.title,
      copy.prefixDescription(beat.prefix),
      ...spec.octets.map(octet => `${copy.octet(octet)}: ${[...octetBits(octet)].join(' ')}`),
      ...(beat.highlight !== undefined ? [copy.decisiveBit(beat.highlight + 1)] : []),
    ].join('. ');
  }
  const membership = spec.regions.map(region =>
    copy.regionMembers(
      region.label,
      spec.nodes.filter(node => node.regions.includes(region.id)).map(node => node.label)
    )
  );
  const ports = spec.nodes.flatMap(
    node =>
      node.ports?.map(port =>
        copy.portInRegion(
          node.label,
          port.label,
          spec.regions.find(region => region.id === port.region)?.label ?? ''
        )
      ) ?? []
  );
  const beat = spec.beats[index];
  const route = beat && beat.kind !== 'focus' && spec.links.find(link => link.id === beat.link);
  const from = route && spec.nodes.find(node => node.id === route.from)?.label;
  const to = route && spec.nodes.find(node => node.id === route.to)?.label;
  const movement = from && to ? [copy.route(from, to)] : [];
  if (beat?.kind === 'focus') {
    const target = spec.nodes.find(node => node.id === beat.node);
    if (target) movement.push(copy.focus(target.label));
  }
  if (beat?.kind === 'packet' && to && spec.packetDestination) {
    movement.push(copy.packetIp(spec.packetDestination), copy.packetMac(to.split('\n', 1)[0]));
  }
  return [spec.title, ...membership, ...ports, ...movement].join('. ');
}

function placeLane(spec: DiagramBoard, width: number, top: number, bottom: number, size: number) {
  const widest = Math.max(
    ...spec.nodes.map(node => studioTextShape(node.label, 'diagram-label', 'middle').advance)
  );
  const columns = Math.max(
    1,
    Math.min(spec.nodes.length, Math.floor((width - 2 * PAD) / (widest + 2 * PAD)))
  );
  const rows = Math.ceil(spec.nodes.length / columns);
  const glyphSize = glyphSizeForRows(size, (bottom - top) / rows);
  return new Map(
    spec.nodes.map((node, index) => {
      const row = Math.floor(index / columns);
      const rowSize = Math.min(columns, spec.nodes.length - row * columns);
      const at: Point = [
        (((index % columns) + 0.5) * width) / rowSize,
        top + ((row + 0.5) * (bottom - top)) / rows,
      ];
      return [node.id, { at, label: node.label, size: glyphSize }];
    })
  );
}

function placeRegions(
  paint: DiagramInk,
  spec: DiagramBoard,
  width: number,
  top: number,
  bottom: number,
  size: number
) {
  const xPositions = new Map(spec.regions.map((region, index) => [region.id, index]));
  const groupWidth = (width - 2 * PAD) / spec.regions.length;
  const headingWidths = spec.regions.map(
    region => studioTextShape(region.label, 'diagram-data', 'middle').advance
  );
  const stagger = headingWidths.some(
    (value, index) => index > 0 && (value + headingWidths[index - 1]) / 2 + PAD > groupWidth
  );
  const headingRow = stagger ? MIN_TEXT_PX + PAD : 0;
  const bodyTop = top + REGION_HEADING + headingRow;
  const positions = new Map<string, PlacedNode>();
  spec.regions.forEach((region, index) => {
    const left = PAD + index * groupWidth;
    paint.box(left, top, groupWidth, bottom - top, index);
    paint.label(
      region.label,
      [left + groupWidth / 2, top + MIN_TEXT_PX + PAD + (index % 2) * headingRow],
      { data: true }
    );
    const members = spec.nodes.filter(
      node => node.regions.length === 1 && node.regions[0] === region.id
    );
    const bodyHeight = bottom - bodyTop - NODE_LABEL_GAP;
    const glyphSize = glyphSizeForRows(size, bodyHeight / Math.max(1, members.length));
    const twoRegionPosition = index === 0 ? 0.34 : 0.66;
    const inward = spec.regions.length === 2 ? twoRegionPosition : 0.5;
    members.forEach((node, row) => {
      positions.set(node.id, {
        at: [left + groupWidth * inward, bodyTop + ((row + 0.5) * bodyHeight) / members.length],
        label: node.label,
        size: glyphSize,
        region: { left, right: left + groupWidth },
      });
    });
  });
  const central = spec.nodes.filter(node => !positions.has(node.id));
  central.forEach((node, index) => {
    const ids = node.regions.map(id => xPositions.get(id) ?? 0);
    const between = ids.length
      ? (Math.min(...ids) + Math.max(...ids) + 1) / 2
      : spec.regions.length / 2;
    const y = bodyTop + ((index + 0.5) * (bottom - bodyTop - NODE_LABEL_GAP)) / central.length;
    positions.set(node.id, { at: [PAD + groupWidth * between, y], label: node.label, size });
  });
  return positions;
}

function routeLink(
  from: PlacedNode,
  to: PlacedNode,
  {
    labels,
    nodes,
    viewport,
    clearance,
  }: {
    labels: DiagramInk['labels'];
    nodes: ReadonlyMap<string, PlacedNode>;
    viewport: StudioViewport;
    clearance: number;
  }
) {
  const angle = Math.atan2(to.at[1] - from.at[1], to.at[0] - from.at[0]);
  const offset = (node: PlacedNode, direction: number): Point => [
    node.at[0] + Math.cos(angle) * (node.size / 2 + PAD / 2) * direction,
    node.at[1] + Math.sin(angle) * (node.size / 2 + PAD / 2) * direction,
  ];
  const obstacles = [
    ...labels.map(label => {
      const owner = label.containerId && nodes.get(label.containerId);
      const endpoint = owner === from || owner === to;
      return { bounds: label.bounds, clearance: endpoint ? PAD / 2 : clearance };
    }),
    ...[...nodes.values()]
      .filter(node => node !== from && node !== to)
      .map(node => ({ bounds: glyphBounds(node), clearance })),
  ];
  const clear = (points: [Point, Point, ...Point[]]) =>
    points
      .slice(1)
      .every((end, index) =>
        obstacles.every(
          obstacle => !crossesLabel(points[index], end, obstacle.bounds, obstacle.clearance)
        )
      );
  const straight: [Point, Point] = [offset(from, 1), offset(to, -1)];
  if (clear(straight)) return straight;

  for (const axis of [0, 1] as const) {
    const average = (from.at[axis] + to.at[axis]) / 2;
    const railGap = clearance + 2;
    const outer = obstacles.flatMap(({ bounds }) =>
      axis === 0
        ? [bounds.left - railGap, bounds.right + railGap]
        : [bounds.top - railGap, bounds.bottom + railGap]
    );
    const limit = axis === 0 ? viewport.width : viewport.height;
    const coordinates = outer
      .filter(value => value >= PAD && value <= limit - PAD)
      .sort((a, b) => Math.abs(a - average) - Math.abs(b - average));
    for (const coordinate of coordinates) {
      const edge = (node: PlacedNode) => {
        const point: Point = [...node.at];
        point[axis] += Math.sign(coordinate - point[axis]) * (node.size / 2 + PAD / 2);
        return point;
      };
      const start = edge(from);
      const end = edge(to);
      const first: Point = [...start];
      const last: Point = [...end];
      first[axis] = coordinate;
      last[axis] = coordinate;
      if (Math.abs(coordinate - from.at[axis]) < Math.abs(start[axis] - from.at[axis])) continue;
      if (Math.abs(coordinate - to.at[axis]) < Math.abs(end[axis] - to.at[axis])) continue;
      const detour: [Point, Point, Point, Point] = [start, first, last, end];
      if (clear(detour)) return detour;
    }
  }
}

function drawDevices(
  paint: DiagramInk,
  spec: DiagramBoard,
  nodes: ReadonlyMap<string, PlacedNode>
) {
  for (const node of spec.nodes) {
    const placed = nodes.get(node.id);
    if (!placed) continue;
    const [x, y] = placed.at;
    const size = placed.size;
    if (node.regions.length > 1)
      paint.box(x - size / 2 - PAD / 2, y - size / 2 - PAD / 2, size + PAD, size + PAD);
    paint.glyph(node.glyph, placed.at, size);
    paint.marks.push({ id: node.id, bounds: glyphBounds(placed), mark: true });
    const labelTop = studioTextShape(node.label, 'diagram-label', 'middle').bounds.top;
    const offset = Math.max(NODE_LABEL_GAP, -labelTop);
    paint.label(node.label, [x, y + size / 2 + offset], { owner: node.id });
    const firstRegion = spec.regions.find(region => node.regions.includes(region.id));
    for (const port of node.ports ?? []) {
      const side = firstRegion?.id === port.region ? -1 : 1;
      paint.port([x + side * (size / 2 + PAD / 2), y], side, port.label, node.id);
    }
  }
}

function outsideMembership(node: PlacedNode) {
  if (!node.region) return false;
  const bounds = glyphBounds(node);
  return bounds.left < node.region.left || bounds.right > node.region.right;
}

function drawPacketFields(
  paint: DiagramInk,
  {
    destination,
    receiver,
    y,
    width,
  }: {
    destination: string;
    receiver: string;
    y: number;
    width: number;
  }
) {
  paint.box(PAD, y, width - 2 * PAD, PACKET_HEIGHT - PAD);
  paint.label(copy.packetIp(destination), [width / 2, y + MIN_TEXT_PX], { data: true });
  paint.label(copy.packetMac(receiver), [width / 2, y + 2 * MIN_TEXT_PX + PAD], { data: true });
}

function boardArea(spec: DiagramBoard, height: number) {
  if (!spec.packetDestination) return { top: PAD, bottom: height - PAD, packetY: PAD };
  if (!spec.regions.length)
    return { top: PACKET_HEIGHT - PAD / 2, bottom: height - PAD, packetY: PAD };
  const bottom = height - PACKET_HEIGHT;
  return { top: PAD, bottom, packetY: bottom + PAD };
}

function drawBoard(
  paint: DiagramInk,
  spec: DiagramBoard,
  { width, height }: StudioViewport,
  index: number
): StudioCheck | undefined {
  const beat = spec.beats[index];
  const packet = beat?.kind === 'packet';
  const { top, bottom, packetY } = boardArea(spec, height);
  const glyphSize = Math.max(MIN_TEXT_PX, Math.min(34, (bottom - top) / 5));
  const nodes = spec.regions.length
    ? placeRegions(paint, spec, width, top, bottom, glyphSize)
    : placeLane(spec, width, top, bottom - NODE_LABEL_GAP, glyphSize);
  drawDevices(paint, spec, nodes);
  if ([...nodes.values()].some(outsideMembership)) return 'label-placement';
  if (!beat) return;
  if (beat.kind === 'focus') {
    const target = nodes.get(beat.node);
    if (target) paint.focus(target.at, target.size + PAD, target.size + PAD);
    return;
  }
  const link = spec.links.find(link => link.id === beat.link);
  const from = link && nodes.get(link.from);
  const to = link && nodes.get(link.to);
  if (!from || !to) return 'layout-unavailable';
  const route = routeLink(from, to, {
    labels: paint.labels,
    nodes,
    viewport: { width, height },
    clearance: PAD + (packet ? DIAGRAM_PACKET_FOOTPRINT : 0),
  });
  if (!route) return 'label-placement';
  paint.arrow(route, packet);
  const destination = packet ? spec.packetDestination : undefined;
  if (destination)
    drawPacketFields(paint, {
      destination,
      receiver: to.label.split('\n', 1)[0],
      y: packetY,
      width,
    });
}

export function renderDiagramFrame(
  spec: DiagramSpec,
  viewport: StudioViewport,
  index: number,
  progress: number
) {
  const root = new VectorNode('root', {}, viewport);
  const surface = stage(root, spec.title);
  surface.setAttribute('class', 'chart lesson-diagram');
  const paint = diagramInk(surface);
  const beatIndex = Math.max(-1, Math.min(index, spec.beats.length - 1));
  surface.setAttribute('aria-label', describeFrame(spec, beatIndex));
  const routeProblem =
    spec.kind === 'board' ? drawBoard(paint, spec, viewport, beatIndex) : undefined;
  if (spec.kind === 'bit-strip' && beatIndex >= 0) drawBitStrip(paint, spec, viewport, beatIndex);
  paint.pose(progress);
  const problems = checkStudioLayout({
    stage: { left: 0, top: 0, right: viewport.width, bottom: viewport.height },
    frames: [{ elements: [...paint.labels, ...paint.marks] }],
  });
  return {
    surface,
    problems: routeProblem ? [...problems, routeProblem] : problems,
    pose: paint.pose,
  };
}

export function diagramViewportChecks(spec: DiagramSpec) {
  return Object.fromEntries(
    Object.entries(diagramViewports).map(([name, viewport]) => [name, checkDiagram(spec, viewport)])
  );
}

export function checkDiagram(
  spec: DiagramSpec,
  viewport: StudioViewport = readerStudioViewports.desktop
) {
  const problems = new Set<StudioCheck>();
  for (const [index] of spec.beats.entries()) {
    for (const problem of renderDiagramFrame(spec, viewport, index, 1).problems) {
      problems.add(problem);
    }
  }
  return [...problems];
}

/** Reuse the exact measured frame and animate only the active stroke or packet. */
export function buildDiagram(
  spec: DiagramSpec,
  viewport: StudioViewport,
  cues: readonly number[],
  durationMs = Infinity
) {
  const root = new VectorNode('root', {}, viewport);
  const frames = spec.beats.map((_, index) => renderDiagramFrame(spec, viewport, index, 0));
  const initial = renderDiagramFrame(spec, viewport, -1, 0);
  const surface = stage(root, spec.title);
  surface.setAttribute('class', 'chart lesson-diagram');
  let previous: number | undefined;
  const cuts = cues.map(ms => ms / 1000);
  function seek(seconds: number, reduced = false) {
    const next = cuts.findIndex(cut => cut > seconds);
    const index = next < 0 ? cuts.length - 1 : next - 1;
    const frame = frames[index] ?? initial;
    if (previous !== index) {
      surface.children.splice(0, surface.children.length, ...frame.surface.children);
      surface.setAttribute('aria-label', frame.surface.attrs['aria-label']);
      surface.children.forEach(child => {
        child.parent = surface;
      });
      previous = index;
    }
    const start = cuts[index] ?? 0;
    const end = cuts[index + 1] ?? durationMs / 1000;
    const moveSeconds = Math.min(MOVE.duration, (end - start) * MOVE_FRACTION);
    const progress =
      moveSeconds > 0 ? Math.min(Math.max((seconds - start) / moveSeconds, 0), 1) : 1;
    frame.pose(reduced ? 1 : 1 - (1 - progress) ** 3);
  }
  seek(0);
  return { surface, checks: [...new Set(frames.flatMap(frame => frame.problems))], cuts, seek };
}
