import { diagram as stage } from './chart';
import { readerStudioViewports, type StudioViewport } from './chartDimensions';
import { diagramCopy as copy } from './diagram.copy.it';
import { type DiagramInk, diagramInk } from './diagramInk';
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
const NODE_LABEL_GAP = MIN_TEXT_PX / 2 + PAD;
const PACKET_HEIGHT = (MIN_TEXT_PX + PAD) * 2 + PAD;
const REGION_HEADING = MIN_TEXT_PX + PAD * 3;

// Explicit acceptance rectangles accompany the measured reader rectangles.
export const diagramViewports = {
  ...readerStudioViewports,
  briefDesktop: { width: 403, height: 204.72 },
  briefPhone: { width: 274, height: 139.19 },
  wideDesktop: { width: 650, height: 330 },
  widePhone: { width: 350, height: 178 },
} as const satisfies Record<string, StudioViewport>;

type PlacedNode = { at: Point; label: string; size: number; region?: string };

function drawBitStrip(
  paint: DiagramInk,
  spec: DiagramBitStrip,
  { width, height }: StudioViewport,
  index: number
) {
  const { prefix, highlight } = spec.beats[index];
  const earlierPrefix = spec.beats[index - 1]?.prefix ?? prefix;
  const step = (width - PAD * 5) / 32;
  const bitX = (bit: number) => PAD + bit * step + Math.floor(Math.min(bit, 31) / 8) * PAD;
  const boundaryX = (bit: number) =>
    bitX(bit) - (bit % 8 === 0 && bit > 0 && bit < 32 ? PAD / 2 : 0);
  for (let bit = 0; bit < 32; bit++) paint.bit(bitX(bit), PAD * 2, step, MIN_TEXT_PX, bit < prefix);
  paint.boundary(boundaryX(prefix), PAD, MIN_TEXT_PX + 2 * PAD, boundaryX(earlierPrefix));
  paint.label(copy.prefix(prefix), [width - PAD, REGION_HEADING + PAD], {
    anchor: 'end',
    data: true,
  });
  const firstBit = PAD + 3 * MIN_TEXT_PX;
  const bitSpacing = (width - PAD - firstBit) / 8;
  const bottom = height - PAD * 2;
  const rowGap = MIN_TEXT_PX * 2 + PAD;
  for (const [row, octet] of spec.octets.entries()) {
    const y = bottom - (1 - row) * rowGap;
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

function placeLane(spec: DiagramBoard, width: number, top: number, bottom: number, size: number) {
  const widest = Math.max(
    ...spec.nodes.map(node => studioTextShape(node.label, 'diagram-label', 'middle').advance)
  );
  const columns = Math.max(
    1,
    Math.min(spec.nodes.length, Math.floor((width - 2 * PAD) / (widest + 2 * PAD)))
  );
  const rows = Math.ceil(spec.nodes.length / columns);
  return new Map(
    spec.nodes.map((node, index) => {
      const row = Math.floor(index / columns);
      const rowSize = Math.min(columns, spec.nodes.length - row * columns);
      const at: Point = [
        (((index % columns) + 0.5) * width) / rowSize,
        top + ((row + 0.5) * (bottom - top)) / rows,
      ];
      return [node.id, { at, label: node.label, size }];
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
    const inward = spec.regions.length === 2 ? (index === 0 ? 0.34 : 0.66) : 0.5;
    members.forEach((node, row) => {
      positions.set(node.id, {
        at: [left + groupWidth * inward, bodyTop + ((row + 0.5) * bodyHeight) / members.length],
        label: node.label,
        size,
        region: region.id,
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

function routeLink(paint: DiagramInk, from: PlacedNode, to: PlacedNode, width: number) {
  const angle = Math.atan2(to.at[1] - from.at[1], to.at[0] - from.at[0]);
  const offset = (node: PlacedNode, direction: number): Point => [
    node.at[0] + Math.cos(angle) * (node.size / 2 + PAD / 2) * direction,
    node.at[1] + Math.sin(angle) * (node.size / 2 + PAD / 2) * direction,
  ];
  const clear = (points: [Point, Point, ...Point[]]) =>
    points
      .slice(1)
      .every((end, index) =>
        paint.labels.every(label => !crossesLabel(points[index], end, label.bounds, PAD / 2))
      );
  const straight: [Point, Point] = [offset(from, 1), offset(to, -1)];
  if (clear(straight)) return straight;

  const averageX = (from.at[0] + to.at[0]) / 2;
  const outer = [...paint.labels.flatMap(({ bounds }) => [bounds.left - PAD, bounds.right + PAD])]
    .filter(x => x >= PAD && x <= width - PAD)
    .sort((a, b) => Math.abs(a - averageX) - Math.abs(b - averageX));
  const edge = (node: PlacedNode, x: number): Point => [
    node.at[0] + Math.sign(x - node.at[0]) * (node.size / 2 + PAD / 2),
    node.at[1],
  ];
  for (const x of outer) {
    const start = edge(from, x);
    const end = edge(to, x);
    if (Math.abs(x - from.at[0]) < Math.abs(start[0] - from.at[0])) continue;
    if (Math.abs(x - to.at[0]) < Math.abs(end[0] - to.at[0])) continue;
    const detour: [Point, Point, Point, Point] = [start, [x, start[1]], [x, end[1]], end];
    if (clear(detour)) return detour;
  }
}

function drawBoard(
  paint: DiagramInk,
  spec: DiagramBoard,
  { width, height }: StudioViewport,
  index: number
): StudioCheck | undefined {
  const beat = spec.beats[index];
  const packet = beat.kind === 'packet';
  const hasPacket = spec.packetDestination !== undefined;
  const top = hasPacket && spec.regions.length === 0 ? PACKET_HEIGHT : PAD;
  const bottom = height - (hasPacket && spec.regions.length > 0 ? PACKET_HEIGHT : PAD);
  const glyphSize = Math.max(MIN_TEXT_PX, Math.min(34, (bottom - top) / 5));
  const nodes = spec.regions.length
    ? placeRegions(paint, spec, width, top, bottom, glyphSize)
    : placeLane(spec, width, top, bottom - NODE_LABEL_GAP, glyphSize);
  for (const node of spec.nodes) {
    const placed = nodes.get(node.id);
    if (!placed) continue;
    const [x, y] = placed.at;
    if (node.regions.length > 1)
      paint.box(
        x - glyphSize / 2 - PAD / 2,
        y - glyphSize / 2 - PAD / 2,
        glyphSize + PAD,
        glyphSize + PAD
      );
    paint.glyph(node.glyph, placed.at, glyphSize);
    paint.label(node.label, [x, y + glyphSize / 2 + NODE_LABEL_GAP]);
    for (const [i, port] of (node.ports ?? []).entries()) {
      const side =
        spec.regions.findIndex(region => region.id === port.region) <= spec.regions.length / 2 - 1
          ? -1
          : 1;
      paint.port(
        [x + side * (glyphSize / 2 + PAD / 2), y + Math.trunc(i / 2) * NODE_LABEL_GAP],
        side,
        port.label
      );
    }
  }
  if (beat.kind === 'focus') {
    const target = nodes.get(beat.node);
    if (target) paint.focus(target.at, target.size + PAD, target.size + PAD);
    return;
  }
  const link = spec.links.find(link => link.id === beat.link);
  const from = link && nodes.get(link.from);
  const to = link && nodes.get(link.to);
  if (!from || !to) return 'layout-unavailable';
  const route = routeLink(paint, from, to, width);
  if (!route) return 'label-placement';
  paint.arrow(route, packet);
  if (packet && spec.packetDestination) {
    const y = spec.regions.length ? bottom + PAD : PAD;
    paint.box(PAD, y, width - 2 * PAD, PACKET_HEIGHT - PAD);
    paint.label(copy.packetIp(spec.packetDestination), [width / 2, y + MIN_TEXT_PX], {
      data: true,
    });
    paint.label(
      copy.packetMac(to.label.split('\n', 1)[0]),
      [width / 2, y + 2 * MIN_TEXT_PX + PAD],
      {
        data: true,
      }
    );
  }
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
  const beatIndex = Math.max(0, Math.min(index, spec.beats.length - 1));
  const routeProblem =
    spec.kind === 'board' ? drawBoard(paint, spec, viewport, beatIndex) : undefined;
  if (spec.kind === 'bit-strip') drawBitStrip(paint, spec, viewport, beatIndex);
  paint.pose(progress);
  const problems = checkStudioLayout({
    stage: { left: 0, top: 0, right: viewport.width, bottom: viewport.height },
    frames: [{ elements: paint.labels }],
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
export function buildDiagram(spec: DiagramSpec, viewport: StudioViewport, cues: readonly number[]) {
  const root = new VectorNode('root', {}, viewport);
  const frames = spec.beats.map((_, index) => renderDiagramFrame(spec, viewport, index, 0));
  const surface = stage(root, spec.title);
  surface.setAttribute('class', 'chart lesson-diagram');
  let previous = -1;
  const cuts = cues.map(ms => ms / 1000);
  function seek(seconds: number, reduced = false) {
    const next = cuts.findIndex(cut => cut > seconds);
    const index = next < 0 ? cuts.length - 1 : Math.max(0, next - 1);
    const frame = frames[index] ?? frames[0];
    if (previous !== index) {
      surface.children.splice(0, surface.children.length, ...frame.surface.children);
      surface.children.forEach(child => {
        child.parent = surface;
      });
      previous = index;
    }
    const progress = Math.min(Math.max((seconds - (cuts[index] ?? 0)) / MOVE.duration, 0), 1);
    frame.pose(reduced ? 1 : 1 - (1 - progress) ** 3);
  }
  seek(0);
  return { surface, checks: [...new Set(frames.flatMap(frame => frame.problems))], cuts, seek };
}
