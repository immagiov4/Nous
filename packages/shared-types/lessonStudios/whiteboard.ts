import { diagram as stage } from './chart';
import type { StudioViewport } from './chartDimensions';
import { type DiagramIconNodes, type DiagramInk, diagramInk } from './diagramInk';
import {
  boxRouteDistance,
  connectorArrowhead,
  connectorRoute,
  countRouteCrossings,
  type ConnectorRoute as Route,
  routeTouchesBox,
} from './diagramRoute';
import {
  checkStudioLayout,
  type LayoutBounds,
  type LayoutElement,
  MIN_TEXT_GAP_PX,
  MIN_TEXT_PX,
} from './layoutValidation';
import { studioTextShape } from './studioTypography';
import { boxDistance } from './vectorBounds';
import { type Point, VectorNode as StageRoot, type VectorNode } from './vectorScene';
import {
  type DiagramPlacement,
  fillsWhiteboardStage,
  layoutWhiteboard,
  MIN_WHITEBOARD_STAGE_SHARE,
  WHITEBOARD_INSET,
  wrapWhiteboardText,
} from './whiteboardLayout';
import type { WhiteboardSpec } from './whiteboardSpec';

const PAD = MIN_TEXT_GAP_PX;
const FLOATING_POINT_TOLERANCE = 1e-9;
const MAX_LABEL_PX = 24;

function boundsFor({ at: [left, top], width, height }: DiagramPlacement): LayoutBounds {
  return { left, top, right: left + width, bottom: top + height };
}

function stageContains(stage: LayoutBounds, { left, top, right, bottom }: LayoutBounds) {
  return stage.left <= left && stage.top <= top && stage.right >= right && stage.bottom >= bottom;
}

function innerPadding(outer: LayoutBounds, inner: LayoutBounds) {
  return Math.min(
    inner.left - outer.left,
    inner.top - outer.top,
    outer.right - inner.right,
    outer.bottom - inner.bottom
  );
}

function outline(bounds: LayoutBounds): LayoutBounds[] {
  return [
    { ...bounds, right: bounds.left },
    { ...bounds, left: bounds.right },
    { ...bounds, bottom: bounds.top },
    { ...bounds, top: bounds.bottom },
  ];
}

function intersectBounds(stage: LayoutBounds, boxes: readonly LayoutBounds[]) {
  return boxes.reduce(
    (bounds, box) => ({
      left: Math.max(bounds.left, box.left),
      top: Math.max(bounds.top, box.top),
      right: Math.min(bounds.right, box.right),
      bottom: Math.min(bounds.bottom, box.bottom),
    }),
    stage
  );
}

function drawNode(
  paint: DiagramInk,
  placed: DiagramPlacement,
  label: string,
  icons: DiagramIconNodes
) {
  const { left, top, bottom, right } = boundsFor(placed);
  const { node, headingHeight, scale } = placed;
  if (node.shape !== 'text')
    paint.box(left, top, right - left, bottom - top, node.shape === 'region' ? 0 : undefined);
  const inset = WHITEBOARD_INSET * scale;
  const x = left + inset;
  const textScale = Math.min(scale, MAX_LABEL_PX / MIN_TEXT_PX);
  const iconSize = placed.iconSize * textScale;
  if (node.icon && iconSize)
    paint.symbol(
      [x, top + (headingHeight - iconSize) / 2],
      iconSize,
      Object.hasOwn(icons, node.icon) ? icons[node.icon] : undefined
    );
  const textLeft = iconSize ? x + iconSize + PAD * textScale : x;
  const text = placed.labels.get(label) ?? label;
  const fontPx = MIN_TEXT_PX * textScale;
  const { bounds } = studioTextShape(text, 'diagram-label', 'middle', fontPx);
  const nodeLabel = paint.label(
    text,
    [
      (textLeft + right - inset - bounds.left - bounds.right) / 2,
      top + headingHeight / 2 - (bounds.top + bounds.bottom) / 2,
    ],
    { owner: node.id, fontPx }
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

type CalloutPlacement = { bounds: LayoutBounds; stem?: Route };
type CaptionOrder = 'nearest' | 'midpoint';

function adjacentCaptionSlots(
  route: Route | undefined,
  { width, height }: { width: number; height: number },
  { columns, rows }: { columns: number[]; rows: number[] }
): Point[] {
  if (!route) return [];
  const clearance = PAD / 2 + FLOATING_POINT_TOLERANCE;
  return route.slice(1).flatMap(([x, y], index) => {
    const [beforeX, beforeY] = route[index];
    if (y === beforeY) {
      const positions = [(x + beforeX - width) / 2, ...columns];
      return positions.flatMap((left): Point[] => [
        [left, y - height - clearance],
        [left, y + clearance],
      ]);
    }
    if (x === beforeX) {
      const positions = [(y + beforeY - height) / 2, ...rows];
      return positions.flatMap((top): Point[] => [
        [x - width - clearance, top],
        [x + clearance, top],
      ]);
    }
    return [];
  });
}

function putCallout(
  paint: DiagramInk,
  text: string,
  anchor: LayoutBounds,
  {
    available,
    reserved,
    style,
    routes = [],
    heads = new Map<Route, Route>(),
    labelWidth,
    ownRoute,
    captionOrder = 'nearest',
    enclosing = [],
  }: {
    available: LayoutBounds;
    reserved: readonly LayoutBounds[];
    style: 'callout' | 'number' | 'connection';
    routes?: readonly Route[];
    heads?: ReadonlyMap<Route, Route>;
    labelWidth?: number;
    ownRoute?: Route;
    captionOrder?: CaptionOrder;
    enclosing?: readonly LayoutBounds[];
  }
): CalloutPlacement | undefined {
  const stageWidth = available.right - available.left;
  const label = wrapWhiteboardText(
    text,
    labelWidth ?? (style === 'connection' ? stageWidth - 2 * PAD : stageWidth / 2)
  );
  const { bounds } = studioTextShape(
    label,
    style === 'number' ? 'diagram-data' : 'diagram-label',
    'middle'
  );
  const labelInset = style === 'connection' ? PAD / 2 : PAD;
  const width = bounds.right - bounds.left + 2 * labelInset;
  const height = bounds.bottom - bounds.top + 2 * labelInset;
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
  const obstacles = [...reserved, ...paint.labels.map(label => label.bounds)];
  const arrowheads = [...heads.values()];
  const placementArea = intersectBounds(available, enclosing);
  const borderGap = enclosing.length ? PAD / 4 : 0;
  const obstacleGap = style === 'connection' ? PAD : PAD / 2;
  const place = (bounds: LayoutBounds): CalloutPlacement | undefined => {
    if (
      !stageContains(available, bounds) ||
      obstacles.some(box => boxDistance(bounds, box) < obstacleGap) ||
      routes.some(route => routeTouchesBox(route, bounds, PAD / 2)) ||
      arrowheads.some(head => routeTouchesBox(head, bounds, PAD / 2))
    )
      return;
    if (style === 'connection') return { bounds };
    if (innerPadding(placementArea, bounds) < borderGap - FLOATING_POINT_TOLERANCE) return;
    const stemObstacles = obstacles.filter(box => !stageContains(box, anchor));
    const stem = connectorRoute(anchor, bounds, {
      stage: placementArea,
      obstacles: stemObstacles,
      existing: routes,
    });
    if (stem) return { bounds, stem };
  };
  const preferred = positions.map(boundsAt);
  let target = ownRoute ? undefined : preferred.map(place).find(Boolean);
  if (!target) {
    const gap = obstacleGap;
    const columns = [
      x,
      placementArea.left + borderGap,
      placementArea.right - width - borderGap,
      ...obstacles.flatMap(box => [box.left - width - gap, box.right + gap]),
    ];
    const rows = [
      y,
      placementArea.top + borderGap,
      placementArea.bottom - height - borderGap,
      ...obstacles.flatMap(box => [box.top - height - gap, box.bottom + gap]),
    ];
    const candidates = [
      ...preferred,
      ...adjacentCaptionSlots(
        captionRoute(captionOrder, ownRoute),
        { width, height },
        { columns, rows }
      ).map(boundsAt),
      ...columns.flatMap(left => rows.map(top => boundsAt([left, top]))),
    ].flatMap(bounds => {
      const placement = place(bounds);
      if (!placement) return [];
      const midpointGap = boxDistance(bounds, anchor);
      if (!ownRoute) return [{ placement, gap: midpointGap, arrowGap: midpointGap, midpointGap }];
      const glyphs = {
        left: bounds.left + labelInset,
        top: bounds.top + labelInset,
        right: bounds.right - labelInset,
        bottom: bounds.bottom - labelInset,
      };
      const gap = boxRouteDistance(glyphs, ownRoute);
      const arrowGap = arrowDistance(glyphs, ownRoute, heads.get(ownRoute));
      if (
        routes.some(
          route => route !== ownRoute && arrowDistance(glyphs, route, heads.get(route)) <= arrowGap
        )
      )
        return [];
      return [{ placement, gap, arrowGap, midpointGap }];
    });
    candidates.sort((a, b) => compareCaptionSlots(captionOrder, a, b));
    target = candidates[0]?.placement;
  }
  if (!target)
    return style === 'connection' && labelWidth === undefined
      ? putCallout(paint, text, anchor, {
          available,
          reserved,
          style,
          routes,
          heads,
          labelWidth: stageWidth / 2,
          ownRoute,
          captionOrder,
        })
      : undefined;
  const { bounds: placement, stem } = target;
  if (style !== 'connection') paint.box(placement.left, placement.top, width, height);
  if (stem) paint.connector(stem, false, false);
  const baseline = placement.top + labelInset - bounds.top;
  paint.label(label, [placement.left + labelInset - bounds.left, baseline], {
    data: style === 'number',
  });
  return target;
}

function captionRoute(order: CaptionOrder, route?: Route) {
  return order === 'nearest' ? route : undefined;
}

function compareCaptionSlots(
  order: CaptionOrder,
  a: { gap: number; arrowGap: number; midpointGap: number },
  b: { gap: number; arrowGap: number; midpointGap: number }
) {
  return order === 'nearest'
    ? a.gap - b.gap || a.midpointGap - b.midpointGap
    : a.midpointGap - b.midpointGap || a.arrowGap - b.arrowGap;
}

function arrowDistance(bounds: LayoutBounds, path: Route, head?: Route) {
  const distance = boxRouteDistance(bounds, path);
  return head ? Math.min(distance, boxRouteDistance(bounds, head)) : distance;
}

/** Returns the caption anchor for a route with at least one segment. */
export function midpointArea(path: readonly Point[]): LayoutBounds | undefined {
  const segments = path.slice(1).map((end, index) => ({
    start: path[index],
    end,
    length: Math.hypot(end[0] - path[index][0], end[1] - path[index][1]),
  }));
  const longest = segments.reduce<(typeof segments)[number] | undefined>(
    (best, segment) => (!best || segment.length > best.length ? segment : best),
    undefined
  );
  if (!longest) return undefined;
  const {
    start: [left, top],
    end: next,
  } = longest;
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
      return node.parent && revealed.has(node.parent)
        ? `${labels.get(node.parent)}: ${name}`
        : name;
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
  boxes: ReadonlyMap<string, LayoutBounds>;
  state: ReturnType<typeof whiteboardStateAt>;
  labelElements: Map<string, LayoutElement>;
  anchors: Map<string, LayoutBounds>;
  routes: Route[];
  linkRoutes: Map<string, Route>;
  problems: Set<ReturnType<typeof checkStudioLayout>[number]>;
};

function recordLabel(frame: WhiteboardFrame, id: string, border?: LayoutBounds) {
  const label = frame.paint.labels.at(-1);
  if (!label) return;
  frame.labelElements.set(id, label);
  if (border && innerPadding(border, label.bounds) < PAD - FLOATING_POINT_TOLERANCE)
    frame.problems.add('inner-padding');
}

function paintNodes(
  frame: WhiteboardFrame,
  placements: ReadonlyMap<string, DiagramPlacement>,
  icons: DiagramIconNodes
) {
  const { surface, paint, stageBounds, state, anchors, problems } = frame;
  for (const placement of placements.values()) {
    const { node } = placement;
    if (!state.revealed.has(node.id)) continue;
    const at = boundsFor(placement);
    if (!stageContains(stageBounds, at)) problems.add('overlap');
    const parent = node.parent && placements.get(node.parent);
    if (parent && innerPadding(boundsFor(parent), at) < PAD - FLOATING_POINT_TOLERANCE)
      problems.add('inner-padding');
    anchors.set(node.id, at);
    const start = surface.children.length;
    drawNode(paint, placement, state.labels.get(node.id) ?? node.label, icons);
    for (const child of surface.children.slice(start))
      reveal(paint, child, state.active?.target === node.id && state.active.kind !== 'emphasis');
    recordLabel(frame, node.id, node.shape === 'text' ? undefined : at);
  }
}

function planLinks(
  links: WhiteboardSpec['links'],
  { stageBounds, reserved, boxes }: Pick<WhiteboardFrame, 'stageBounds' | 'reserved' | 'boxes'>
) {
  const routes: Route[] = [];
  const heads: Route[] = [];
  // Plan all links together so adding a revealed link cannot move an existing arrow.
  return links.map(link => {
    const from = boxes.get(link.from);
    const to = boxes.get(link.to);
    if (!from || !to) return { link, path: undefined, obstacles: [], shared: [] };
    // Connectors may cross an endpoint's own boundary and stay inside their shared regions.
    const otherBoxes = [...boxes.values()].filter(box => box !== from && box !== to);
    const shared = otherBoxes.filter(box => stageContains(box, from) && stageContains(box, to));
    const obstacles = otherBoxes.filter(box => !shared.includes(box));
    const routeObstacles = obstacles.filter(
      box => !stageContains(box, from) && !stageContains(box, to)
    );
    const headers = reserved.filter(box => !stageContains(from, box) && !stageContains(to, box));
    const path = connectorRoute(from, to, {
      stage: intersectBounds(stageBounds, shared),
      obstacles: [...routeObstacles, ...headers],
      existing: routes,
      existingArrowheads: heads,
      arrow: link.arrow,
      allowOrthogonalDetour: true,
    });
    if (path) routes.push(path);
    const head = path && link.arrow ? connectorArrowhead(path) : undefined;
    if (head) heads.push(head);
    return { link, path, obstacles, shared, head };
  });
}

type PlannedLink = ReturnType<typeof planLinks>[number];

function paintCaptions(
  frame: WhiteboardFrame,
  visible: readonly PlannedLink[],
  heads: ReadonlyMap<Route, Route>,
  captionOrder: CaptionOrder
) {
  const { stageBounds, reserved, routes, paint, anchors } = frame;
  let fits = true;
  for (const { link, path, obstacles, shared } of visible) {
    const area = anchors.get(link.id);
    if (!link.label || !path || !area) continue;
    const caption = putCallout(paint, link.label, area, {
      available: stageBounds,
      reserved: [...reserved, ...obstacles, ...shared.flatMap(outline)],
      style: 'connection',
      routes,
      heads,
      ownRoute: path,
      captionOrder,
    });
    if (caption) recordLabel(frame, link.id);
    else fits = false;
  }
  return fits;
}

function paintLinks(frame: WhiteboardFrame, planned: readonly PlannedLink[]) {
  const { surface, paint, state, anchors, problems, routes } = frame;
  const visible = planned.filter(({ link }) => state.revealed.has(link.id));
  const heads = new Map<Route, Route>();
  for (const { link, path, head } of visible) {
    const area = path && midpointArea(path);
    if (!path || !area) {
      problems.add('connector-placement');
      continue;
    }
    paint.connector(path, link.arrow, state.active?.target === link.id);
    frame.linkRoutes.set(link.id, path);
    anchors.set(link.id, area);
    routes.push(path);
    if (head) heads.set(path, head);
  }
  const labelCount = paint.labels.length;
  const childCount = surface.children.length;
  if (!paintCaptions(frame, visible, heads, 'nearest')) {
    // Discard the partial pass so a near caption cannot reserve the only slot for a later one.
    paint.labels.length = labelCount;
    surface.children.length = childCount;
    for (const { link } of visible) frame.labelElements.delete(link.id);
    if (!paintCaptions(frame, visible, heads, 'midpoint')) problems.add('label-placement');
  }
  return heads;
}

function paintCallouts(
  frame: WhiteboardFrame,
  notes: WhiteboardSpec['callouts'],
  heads: ReadonlyMap<Route, Route>
) {
  const { surface, paint, stageBounds, state, reserved, anchors, problems } = frame;
  const routes = [...frame.routes];
  const noteBoxes: LayoutBounds[] = [];
  for (const note of notes) {
    if (!state.revealed.has(note.id)) continue;
    const anchor = anchors.get(note.target);
    const start = surface.children.length;
    const placement =
      anchor &&
      putCallout(paint, state.labels.get(note.id) ?? note.label, anchor, {
        available: stageBounds,
        reserved: [
          ...reserved,
          ...[...frame.boxes.values()].filter(box => !stageContains(box, anchor)),
          ...noteBoxes,
        ],
        style: note.style,
        routes,
        heads,
        enclosing: [...frame.boxes].flatMap(([id, box]) =>
          id !== note.target && stageContains(box, anchor) ? [box] : []
        ),
      });
    if (!placement) {
      problems.add('label-placement');
      continue;
    }
    const { bounds: position, stem } = placement;
    noteBoxes.push(position);
    if (stem) routes.push(stem);
    anchors.set(note.id, position);
    recordLabel(frame, note.id, position);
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

function routeBounds(points: Route): LayoutBounds {
  return {
    left: Math.min(...points.map(([x]) => x)),
    right: Math.max(...points.map(([x]) => x)),
    top: Math.min(...points.map(([, y]) => y)),
    bottom: Math.max(...points.map(([, y]) => y)),
  };
}

function cameraLinkBounds(frame: WhiteboardFrame, link: WhiteboardSpec['links'][number]) {
  const route = frame.linkRoutes.get(link.id);
  if (!route) return [];
  const bounds = [routeBounds(route), frame.labelElements.get(link.id)?.bounds];
  if (link.arrow) bounds.push(routeBounds(connectorArrowhead(route)));
  return bounds;
}

function cameraFocus(frame: WhiteboardFrame, spec: WhiteboardSpec) {
  const { active } = frame.state;
  if (!active) return [];
  const note = spec.callouts.find(({ id }) => id === active.target);
  const target = note?.target ?? active.target;
  const link = spec.links.find(({ id }) => id === target);
  const bounds = note ? [frame.anchors.get(note.id)] : [];
  if (link) bounds.push(...cameraLinkBounds(frame, link));
  for (const id of link ? [link.from, link.to] : [target]) {
    const node = spec.nodes.find(candidate => candidate.id === id);
    bounds.push(
      node?.shape === 'region' ? frame.labelElements.get(id)?.bounds : frame.anchors.get(id)
    );
    for (let parent = node?.parent; parent; ) {
      bounds.push(frame.labelElements.get(parent)?.bounds);
      parent = spec.nodes.find(candidate => candidate.id === parent)?.parent;
    }
  }
  return bounds.filter((box): box is LayoutBounds => box !== undefined);
}

export function whiteboardFrameRenderer(
  spec: WhiteboardSpec,
  viewport: StudioViewport,
  icons: DiagramIconNodes = {},
  placements = layoutWhiteboard(spec, viewport)
) {
  const stageBounds = { left: 0, top: 0, right: viewport.width, bottom: viewport.height };
  const boxes = new Map([...placements].map(([id, placement]) => [id, boundsFor(placement)]));
  const reserved = [...placements.values()].map(placement => {
    const bounds = boundsFor(placement);
    return { ...bounds, bottom: bounds.top + placement.headingHeight };
  });
  const planned = planLinks(spec.links, { stageBounds, boxes, reserved });
  return (index: number, progress: number) => {
    const root = new StageRoot('root', {}, viewport);
    const surface = stage(root, spec.title);
    surface.setAttribute('class', 'chart lesson-diagram');
    const paint = diagramInk(surface);
    const frame: WhiteboardFrame = {
      surface,
      paint,
      stageBounds,
      state: whiteboardStateAt(spec, index),
      boxes,
      reserved,
      labelElements: new Map(),
      anchors: new Map(),
      problems: new Set(),
      routes: [],
      linkRoutes: new Map(),
    };
    paintNodes(frame, placements, icons);
    const arrowheads = paintLinks(frame, planned);
    paintCallouts(frame, spec.callouts, arrowheads);
    paintFocus(frame);
    if (index >= 0 && !placements.size) frame.problems.add('layout-unavailable');
    if (index >= 0 && placements.size) {
      const boxes = [...placements.values()].map(boundsFor);
      const width =
        Math.max(...boxes.map(box => box.right)) - Math.min(...boxes.map(box => box.left));
      const height =
        Math.max(...boxes.map(box => box.bottom)) - Math.min(...boxes.map(box => box.top));
      if (
        fillsWhiteboardStage(spec) &&
        Math.max(width / viewport.width, height / viewport.height) <
          MIN_WHITEBOARD_STAGE_SHARE - FLOATING_POINT_TOLERANCE
      )
        frame.problems.add('stage-coverage');
      const checks = checkStudioLayout({
        stage: stageBounds,
        frames: [{ elements: paint.labels }],
      });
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
      cameraFocus: cameraFocus(frame, spec),
    };
  };
}

export function renderWhiteboardFrame(
  spec: WhiteboardSpec,
  viewport: StudioViewport,
  index: number,
  progress: number,
  icons: DiagramIconNodes = {},
  placements = layoutWhiteboard(spec, viewport)
) {
  return whiteboardFrameRenderer(spec, viewport, icons, placements)(index, progress);
}
