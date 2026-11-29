import { diagram as stage } from './chart';
import type { StudioViewport } from './chartDimensions';
import { type DiagramIconNodes, type DiagramInk, diagramInk } from './diagramInk';
import { countRouteCrossings, crossesLabel } from './diagramRoute';
import {
  checkStudioLayout,
  type LayoutBounds,
  type LayoutElement,
  MIN_TEXT_GAP_PX,
} from './layoutValidation';
import { studioTextShape } from './studioTypography';
import { boxDistance } from './vectorBounds';
import { type Point, VectorNode as StageRoot, type VectorNode } from './vectorScene';
import {
  type DiagramPlacement,
  layoutWhiteboard,
  WHITEBOARD_ICON_SIZE,
  wrapWhiteboardText,
} from './whiteboardLayout';
import type { WhiteboardSpec } from './whiteboardSpec';

const PAD = MIN_TEXT_GAP_PX;
const ICON_INSET = PAD / 2;

function boundsFor({ at: [left, top], width, height }: DiagramPlacement): LayoutBounds {
  return { left, top, right: left + width, bottom: top + height };
}

function stageContains(stage: LayoutBounds, { left, top, right, bottom }: LayoutBounds) {
  return stage.left <= left && stage.top <= top && stage.right >= right && stage.bottom >= bottom;
}

function drawNode(
  paint: DiagramInk,
  placed: DiagramPlacement,
  label: string,
  icons: DiagramIconNodes
) {
  const { left, top, bottom, right } = boundsFor(placed);
  const { node, headingHeight } = placed;
  if (node.shape !== 'text')
    paint.box(left, top, right - left, bottom - top, node.shape === 'region' ? 0 : undefined);
  const x = node.icon ? left + ICON_INSET : left;
  if (node.icon)
    paint.symbol(
      [x, top + (headingHeight - WHITEBOARD_ICON_SIZE) / 2],
      WHITEBOARD_ICON_SIZE,
      Object.hasOwn(icons, node.icon) ? icons[node.icon] : undefined
    );
  const textLeft = node.icon ? x + WHITEBOARD_ICON_SIZE + PAD : left;
  const text = placed.labels.get(label) ?? label;
  const { bounds } = studioTextShape(text, 'diagram-label', 'middle');
  const nodeLabel = paint.label(
    text,
    [(textLeft + right) / 2, top + headingHeight / 2 - (bounds.top + bounds.bottom) / 2],
    { owner: node.id }
  );
  return nodeLabel;
}

export function whiteboardStateAt(spec: WhiteboardSpec, index: number) {
  const revealed = new Set<string>();
  const labels = new Map([
    ...spec.nodes.map(node => [node.id, node.label] as const),
    ...spec.callouts.map(callout => [callout.id, callout.label] as const),
  ]);
  for (const action of spec.beats.slice(0, index + 1)) {
    if (action.kind === 'reveal') revealed.add(action.target);
    if (action.kind === 'replace') labels.set(action.target, action.label);
  }
  return { revealed, labels, active: spec.beats[index] };
}

function sides({ left, top, right, bottom }: LayoutBounds): Point[] {
  const x = (left + right) / 2;
  const y = (top + bottom) / 2;
  const gap = PAD / 4;
  return [
    [left - gap, y],
    [right + gap, y],
    [x, top - gap],
    [x, bottom + gap],
  ];
}

type Route = [Point, Point, ...Point[]];

function connectorRoute(
  from: LayoutBounds,
  to: LayoutBounds,
  obstacles: LayoutBounds[],
  existing: Route[] = []
): Route | undefined {
  const routes = sides(from).flatMap(start =>
    sides(to).flatMap((end): Route[] => [
      [start, end],
      [start, [start[0], end[1]], end],
      [start, [end[0], start[1]], end],
    ])
  );
  const length = (route: Route) =>
    route
      .slice(1)
      .reduce(
        (total, [x, y], index) => total + Math.hypot(x - route[index][0], y - route[index][1]),
        0
      );
  const viable = routes
    .filter(route =>
      route
        .slice(1)
        .every((end, index) =>
          obstacles.every(obstacle => !crossesLabel(route[index], end, obstacle, PAD / 4))
        )
    )
    .map(route => ({
      route,
      length: length(route),
      crossings: existing.reduce((count, drawn) => count + countRouteCrossings([drawn, route]), 0),
    }));
  viable.sort((a, b) => a.crossings - b.crossings || a.length - b.length);
  return viable[0]?.route;
}

function putCallout(
  paint: DiagramInk,
  text: string,
  anchor: LayoutBounds,
  {
    available,
    reserved,
    style,
  }: {
    available: LayoutBounds;
    reserved: readonly LayoutBounds[];
    style: 'callout' | 'number' | 'connection';
  }
) {
  const label = wrapWhiteboardText(text, (available.right - available.left) / 2);
  const { bounds } = studioTextShape(label, 'diagram-label', 'middle');
  const width = bounds.right - bounds.left + PAD;
  const height = bounds.bottom - bounds.top + PAD;
  const x = (anchor.left + anchor.right - width) / 2;
  const y = (anchor.top + anchor.bottom - height) / 2;
  const inset = PAD * 1.5;
  const midY = (anchor.top + anchor.bottom) / 2;
  const row =
    style === 'connection'
      ? reserved.filter(
          box => box.left < x + width && box.right > x && box.top <= midY && midY <= box.bottom
        )
      : [];
  const below = Math.max(anchor.bottom + inset, ...row.map(box => box.bottom + PAD / 2));
  const above = Math.min(
    anchor.top - height - inset,
    ...row.map(box => box.top - height - PAD / 2)
  );
  const positions: Point[] = [
    [anchor.right + inset, y],
    [anchor.left - width - inset, y],
    [x, below],
    [x, above],
  ];
  const boundsAt = ([left, top]: Point) => ({
    left,
    top,
    right: left + width,
    bottom: top + height,
  });
  const target = positions
    .map(boundsAt)
    .find(
      rect =>
        stageContains(available, rect) &&
        reserved.every(box => boxDistance(rect, box) >= PAD / 2) &&
        paint.labels.every(label => boxDistance(rect, label.bounds) >= PAD / 2)
    );
  if (!target) return undefined;
  if (style !== 'connection') {
    paint.box(target.left, target.top, width, height);
    const stem = connectorRoute(
      anchor,
      target,
      paint.labels.map(label => label.bounds)
    );
    if (stem) paint.connector(stem, false, false);
  }
  const baseline = target.top + PAD / 2 - bounds.top;
  paint.label(label, [(target.left + target.right) / 2, baseline], { data: style === 'number' });
  return target;
}

function midpointArea(path: Route): LayoutBounds {
  const [left, top] = path[Math.floor((path.length - 1) / 2)];
  const next = path[Math.ceil((path.length - 1) / 2)];
  return {
    left: (left + next[0]) / 2,
    top: (top + next[1]) / 2,
    right: (left + next[0]) / 2,
    bottom: (top + next[1]) / 2,
  };
}

function humanDescription(spec: WhiteboardSpec, state: ReturnType<typeof whiteboardStateAt>) {
  const { revealed, labels } = state;
  const names = spec.nodes
    .filter(node => revealed.has(node.id))
    .map(node => {
      const name = labels.get(node.id);
      return node.parent ? `${labels.get(node.parent)}: ${name}` : name;
    });
  const links = spec.links
    .filter(link => revealed.has(link.id))
    .map(link =>
      [labels.get(link.from), link.label, link.arrow ? '→' : '↔', labels.get(link.to)]
        .filter(Boolean)
        .join(' ')
    );
  const notes = spec.callouts
    .filter(note => revealed.has(note.id))
    .map(note => labels.get(note.id));
  return [spec.title, ...names, ...links, ...notes].join('. ');
}

function reveal(paint: DiagramInk, node: VectorNode, animate: boolean) {
  if (animate)
    paint.animate(progress => {
      node.opacity = progress;
    });
}

type WhiteboardFrame = {
  surface: VectorNode;
  paint: DiagramInk;
  stageBounds: LayoutBounds;
  reserved: LayoutBounds[];
  state: ReturnType<typeof whiteboardStateAt>;
  labelElements: Map<string, LayoutElement>;
  anchors: Map<string, LayoutBounds>;
  routes: Route[];
  problems: Set<ReturnType<typeof checkStudioLayout>[number]>;
};

function paintNodes(
  frame: WhiteboardFrame,
  placements: Iterable<DiagramPlacement>,
  icons: DiagramIconNodes
) {
  const { surface, paint, stageBounds, state, labelElements, anchors, problems } = frame;
  for (const placement of placements) {
    const { node } = placement;
    if (!state.revealed.has(node.id)) continue;
    const at = boundsFor(placement);
    if (!stageContains(stageBounds, at)) problems.add('overlap');
    anchors.set(node.id, at);
    const start = surface.children.length;
    drawNode(paint, placement, state.labels.get(node.id) ?? node.label, icons);
    for (const child of surface.children.slice(start))
      reveal(paint, child, state.active?.target === node.id && state.active.kind !== 'emphasis');
    const rendered = paint.labels.at(-1);
    if (rendered) labelElements.set(node.id, rendered);
  }
}

function paintLinks(frame: WhiteboardFrame, links: WhiteboardSpec['links']) {
  const { paint, stageBounds, state, reserved, anchors, problems, routes } = frame;
  for (const link of links) {
    if (!state.revealed.has(link.id)) continue;
    const from = anchors.get(link.from);
    const to = anchors.get(link.to);
    const path =
      from &&
      to &&
      connectorRoute(
        from,
        to,
        paint.labels.map(label => label.bounds),
        routes
      );
    if (!path) {
      problems.add('label-placement');
      continue;
    }
    routes.push(path);
    paint.connector(path, link.arrow, state.active?.target === link.id);
    const area = midpointArea(path);
    anchors.set(link.id, area);
    if (
      link.label &&
      !putCallout(paint, link.label, area, {
        available: stageBounds,
        reserved,
        style: 'connection',
      })
    )
      problems.add('label-placement');
  }
}

function paintCallouts(frame: WhiteboardFrame, notes: WhiteboardSpec['callouts']) {
  const { surface, paint, stageBounds, state, reserved, labelElements, anchors, problems } = frame;
  for (const note of notes) {
    if (!state.revealed.has(note.id)) continue;
    const anchor = anchors.get(note.target);
    const start = surface.children.length;
    const position =
      anchor &&
      putCallout(paint, state.labels.get(note.id) ?? note.label, anchor, {
        available: stageBounds,
        reserved,
        style: note.style,
      });
    if (!position) {
      problems.add('label-placement');
      continue;
    }
    anchors.set(note.id, position);
    const rendered = paint.labels.at(-1);
    if (rendered) labelElements.set(note.id, rendered);
    for (const node of surface.children.slice(start))
      reveal(paint, node, state.active?.target === note.id && state.active.kind !== 'emphasis');
  }
}

function paintFocus({ paint, state, labelElements, problems }: WhiteboardFrame) {
  if (state.active?.kind !== 'emphasis') return;
  const target = labelElements.get(state.active.target);
  if (target) paint.emphasisMark(state.active.mark, target.bounds, target.id);
  else problems.add('label-placement');
}

export function renderWhiteboardFrame(
  spec: WhiteboardSpec,
  viewport: StudioViewport,
  index: number,
  progress: number,
  icons: DiagramIconNodes = {},
  placements = layoutWhiteboard(spec, viewport)
) {
  const root = new StageRoot('root', {}, viewport);
  const surface = stage(root, spec.title);
  surface.setAttribute('class', 'chart lesson-diagram');
  const paint = diagramInk(surface);
  const stageBounds = { left: 0, top: 0, right: viewport.width, bottom: viewport.height };
  const frame: WhiteboardFrame = {
    surface,
    paint,
    stageBounds,
    state: whiteboardStateAt(spec, index),
    reserved: [...placements.values()].map(placement => {
      const bounds = boundsFor(placement);
      return { ...bounds, bottom: bounds.top + placement.headingHeight };
    }),
    labelElements: new Map(),
    anchors: new Map(),
    problems: new Set(),
    routes: [],
  };
  paintNodes(frame, placements.values(), icons);
  paintLinks(frame, spec.links);
  paintCallouts(frame, spec.callouts);
  paintFocus(frame);
  if (index >= 0) {
    const checks = checkStudioLayout({ stage: stageBounds, frames: [{ elements: paint.labels }] });
    for (const check of checks) frame.problems.add(check);
  }
  if (paint.motionOverlaps(stageBounds)) frame.problems.add('overlap');
  surface.setAttribute('aria-label', humanDescription(spec, frame.state));
  paint.pose(progress);
  return {
    surface,
    pose: paint.pose,
    problems: [...frame.problems],
    crossings: countRouteCrossings(frame.routes),
  };
}
