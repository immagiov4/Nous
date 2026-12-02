import { diagram as stage } from './chart';
import { readerStudioViewports, type StudioViewport } from './chartDimensions';
import type { DiagramIconNodes } from './diagramInk';
import { type DiagramSpec, isPlayableDiagram } from './diagramSpec';
import { MIN_TEXT_GAP_PX, type StudioCheck } from './layoutValidation';
import { vectorBounds } from './vectorBounds';
import { VectorNode } from './vectorScene';
import { renderWhiteboardFrame } from './whiteboard';
import { planWhiteboardCamera, poseWhiteboardCamera } from './whiteboardCamera';
import { renderWhiteboardDrawing } from './whiteboardDrawing';
import { layoutWhiteboard } from './whiteboardLayout';
import {
  type WhiteboardTimeline,
  whiteboardFocusOpacity,
  whiteboardMotionDuration,
} from './whiteboardTiming';

export function renderDiagramFrame(
  spec: DiagramSpec,
  viewport: StudioViewport,
  index: number,
  progress: number,
  icons: DiagramIconNodes = {},
  placements?: ReturnType<typeof layoutWhiteboard>
) {
  return spec.kind === 'drawing'
    ? renderWhiteboardDrawing(spec, viewport, index, progress, icons)
    : {
        ...renderWhiteboardFrame(spec, viewport, index, progress, icons, placements),
        missingLabels: [],
      };
}

export const diagramViewports = {
  ...readerStudioViewports,
  briefDesktop: { width: 403, height: 204.72 },
  briefPhone: { width: 274, height: 139.19 },
  wideDesktop: { width: 650, height: 330 },
  widePhone: { width: 350, height: 178 },
} as const satisfies Record<string, StudioViewport>;

export const wideWhiteboardViewports = {
  desktopInline: readerStudioViewports.desktopInline,
  desktop: readerStudioViewports.desktop,
  desktopTall: readerStudioViewports.desktopTall,
  desktopWide: readerStudioViewports.desktopWide,
};
const wideCanvases = Object.values(wideWhiteboardViewports);
const wideWidth = Math.min(...wideCanvases.map(({ width }) => width));
const wideHeight = Math.min(...wideCanvases.map(({ height }) => height));

type PreparedDiagram = {
  frames: Pick<
    ReturnType<typeof renderDiagramFrame>,
    'surface' | 'problems' | 'crossings' | 'pose'
  >[];
  problems: StudioCheck[];
  transform?:
    | { kind: 'overview-fit'; viewBox: string }
    | {
        kind: 'camera';
        canvas: StudioViewport;
        focus: ReturnType<typeof renderWhiteboardFrame>['cameraFocus'][];
        stops: NonNullable<ReturnType<typeof planWhiteboardCamera>>;
      };
};

type WhiteboardFallbackCache = {
  cameraFrames: Map<StudioViewport, ReturnType<typeof renderWhiteboardFrame>[]>;
  overviews: Map<StudioViewport, ReturnType<typeof measureWhiteboardOverview>>;
};

function whiteboardFrames(
  spec: Extract<DiagramSpec, { kind: 'whiteboard' }>,
  viewport: StudioViewport,
  icons: DiagramIconNodes,
  { enlarge, progress }: { enlarge: boolean; progress: number }
) {
  const render = (useForkColumns: boolean) => {
    const placements = layoutWhiteboard(spec, viewport, { enlarge, useForkColumns });
    return spec.beats.map((_, index) =>
      renderWhiteboardFrame(spec, viewport, index, progress, icons, placements)
    );
  };
  const fits = (frames: ReturnType<typeof render>) =>
    frames.every(frame =>
      frame.problems.every(problem => !enlarge && problem === 'stage-coverage')
    );
  const preferred = render(true);
  if (spec.layout !== 'column' || fits(preferred)) return preferred;
  // Saved column boards using fork columns keep their verified arrangement at this size.
  const column = render(false);
  return fits(column) ? column : preferred;
}

function measureWhiteboardOverview(
  spec: Extract<DiagramSpec, { kind: 'whiteboard' }>,
  reference: StudioViewport,
  icons: DiagramIconNodes
) {
  const frames = whiteboardFrames(spec, reference, icons, { enlarge: true, progress: 1 });
  if (frames.some(frame => frame.problems.length)) return undefined;
  const pad = MIN_TEXT_GAP_PX;
  const bounds = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  for (const { surface } of frames) {
    for (const { left, top, right, bottom } of surface.children.flatMap(node =>
      vectorBounds(node, false)
    )) {
      bounds.left = Math.min(bounds.left, left - pad);
      bounds.top = Math.min(bounds.top, top - pad);
      bounds.right = Math.max(bounds.right, right + pad);
      bounds.bottom = Math.max(bounds.bottom, bottom + pad);
    }
  }
  return { frames, bounds };
}

function fitWhiteboardOverview(
  spec: Extract<DiagramSpec, { kind: 'whiteboard' }>,
  viewport: StudioViewport,
  icons: DiagramIconNodes,
  cache?: WhiteboardFallbackCache['overviews']
): PreparedDiagram | undefined {
  for (const reference of wideCanvases) {
    if (reference.width === viewport.width && reference.height === viewport.height) continue;
    // Every target viewport fits the same measured drawing from a given reference.
    let overview = cache?.get(reference);
    if (!cache?.has(reference)) {
      overview = measureWhiteboardOverview(spec, reference, icons);
      cache?.set(reference, overview);
    }
    if (!overview) continue;
    const {
      frames,
      bounds: { left, top, right, bottom },
    } = overview;
    const scale = Math.min(viewport.width / (right - left), viewport.height / (bottom - top));
    if (!Number.isFinite(scale) || scale < 1) continue;
    const width = viewport.width / scale;
    const height = viewport.height / scale;
    // Fit the checked drawing as one unit so the connector routes and labels stay together.
    const viewBox = `${(left + right - width) / 2} ${(top + bottom - height) / 2} ${width} ${height}`;
    return { frames, problems: [], transform: { kind: 'overview-fit', viewBox } };
  }
}

export function diagramViewportChecks(spec: DiagramSpec) {
  return Object.fromEntries(
    Object.entries(diagramViewports).map(([name, viewport]) => [name, checkDiagram(spec, viewport)])
  );
}

export function checkDiagram(
  spec: DiagramSpec,
  viewport: StudioViewport = readerStudioViewports.desktop,
  cues: readonly number[] = []
): StudioCheck[] {
  if (!isPlayableDiagram(spec)) return ['label-association'];
  return prepareDiagram(spec, viewport, {}, cues).problems;
}

function prepareDiagram(
  spec: DiagramSpec,
  viewport: StudioViewport,
  icons: DiagramIconNodes,
  cues: readonly number[],
  fallbacks?: WhiteboardFallbackCache | null
): PreparedDiagram {
  const frames =
    spec.kind === 'whiteboard'
      ? whiteboardFrames(spec, viewport, icons, { enlarge: true, progress: 0 })
      : spec.beats.map((_, index) => renderWhiteboardDrawing(spec, viewport, index, 0, icons));
  const problems = [...new Set(frames.flatMap(frame => frame.problems))];
  if (!problems.length || spec.kind === 'drawing' || fallbacks === null)
    return { frames, problems };
  if (viewport.width >= wideWidth && viewport.height >= wideHeight)
    return (
      fitWhiteboardOverview(spec, viewport, icons, fallbacks?.overviews) ?? { frames, problems }
    );
  for (const canvas of wideCanvases) {
    if (canvas.width < viewport.width || canvas.height < viewport.height) continue;
    let cameraFrames = fallbacks?.cameraFrames.get(canvas);
    if (!cameraFrames) {
      cameraFrames = whiteboardFrames(spec, canvas, icons, { enlarge: false, progress: 0 });
      fallbacks?.cameraFrames.set(canvas, cameraFrames);
    }
    if (cameraFrames.some(frame => frame.problems.some(problem => problem !== 'stage-coverage')))
      continue;
    const focus = cameraFrames.map(frame => frame.cameraFocus);
    const stops = planWhiteboardCamera(focus, viewport, canvas, cues);
    if (stops) {
      return {
        frames: cameraFrames,
        problems: [],
        transform: { kind: 'camera', canvas, focus, stops },
      };
    }
  }
  return { frames, problems: [...problems, 'camera-framing' as const] };
}

export function diagramInspector(
  spec: DiagramSpec,
  cues: readonly number[],
  { allowCamera }: { allowCamera: boolean }
) {
  const fallbacks: WhiteboardFallbackCache | null = allowCamera
    ? { cameraFrames: new Map(), overviews: new Map() }
    : null;
  return (viewport: StudioViewport) => {
    const { frames, problems, transform } = prepareDiagram(spec, viewport, {}, cues, fallbacks);
    const boardPresentation = transform?.kind === 'camera' ? 'camera' : 'overview';
    return {
      problems,
      crossings: Math.max(...frames.map(frame => frame.crossings)),
      presentation: problems.length ? 'catalog' : boardPresentation,
      ...(transform?.kind === 'overview-fit' && { fittedOverview: true }),
    };
  };
}

function focusMarks(surface: VectorNode, spec: DiagramSpec, index: number) {
  if (spec.kind === 'drawing') {
    const active = new Set(spec.beats[index].show);
    return surface.children.filter(child => active.has(child.data.diagramFocus));
  }
  return surface.children.filter(child =>
    ['focus', 'cross-out', 'highlight'].includes(child.data.diagramPart)
  );
}

/** One renderer for validation, quiet reader poses and cue-driven playback. */
export function buildDiagram(
  spec: DiagramSpec,
  viewport: StudioViewport,
  cues: readonly number[],
  durationMs = Infinity,
  icons: DiagramIconNodes = {}
) {
  const root = new VectorNode('root', {}, viewport);
  const surface = stage(root, spec.title);
  surface.setAttribute('class', 'chart lesson-diagram');
  const cuts = cues.map(ms => ms / 1_000);
  const checks = new Set<StudioCheck>();
  if (!isPlayableDiagram(spec)) {
    checks.add('label-association');
    return {
      surface,
      checks: [...checks],
      cuts,
      checkCameraTimeline: () => true,
      seek: (_seconds: number, _reduced?: boolean) => {},
    };
  }
  const { frames, problems, transform } = prepareDiagram(spec, viewport, icons, cues);
  if (transform?.kind === 'overview-fit') surface.setAttribute('viewBox', transform.viewBox);
  const camera = transform?.kind === 'camera' ? transform : undefined;
  if (camera) surface.data.whiteboardPresentation = 'camera';
  let previous: number | undefined;
  let pulsed: VectorNode[] = [];
  const readerTimeline = { starts: cues, durationMs };
  let cameraTimeline: WhiteboardTimeline = readerTimeline;
  let cameraStops = camera?.stops;
  let cameraStart = 0;
  function checkCameraTimeline(timeline: WhiteboardTimeline = readerTimeline) {
    if (!camera) return true;
    if (
      timeline.starts !== cameraTimeline.starts ||
      timeline.pastCueCount !== cameraTimeline.pastCueCount
    ) {
      cameraTimeline = timeline;
      cameraStart = Math.max(0, (timeline.pastCueCount ?? 0) - 1);
      cameraStops = planWhiteboardCamera(
        camera.focus.slice(cameraStart, timeline.starts.length),
        viewport,
        camera.canvas,
        timeline.starts.slice(cameraStart)
      );
    }
    return cameraStops !== undefined;
  }
  function pulseFocus(index: number, opacity = 1) {
    for (const node of pulsed) node.opacity = undefined;
    pulsed = opacity === 1 ? [] : focusMarks(frames[index].surface, spec, index);
    for (const node of pulsed) node.opacity = Number(node.attrs.opacity ?? 1) * opacity;
  }
  function seek(
    seconds: number,
    reduced = false,
    {
      timeline = readerTimeline,
      remind = true,
    }: { timeline?: WhiteboardTimeline; remind?: boolean } = {}
  ) {
    if (!checkCameraTimeline(timeline)) return;
    const { starts, durationMs: end, pastCueCount = 0 } = timeline;
    const next = starts.findIndex(start => start / 1000 > seconds);
    const index = (next < 0 ? starts.length : next) - 1;
    const frame = frames[index];
    if (previous !== index) {
      previous = index;
      const children = frame?.surface.children ?? [];
      surface.children.splice(0, surface.children.length, ...children);
      surface.setAttribute('aria-label', frame?.surface.attrs['aria-label'] ?? spec.title);
      surface.children.forEach(child => {
        child.parent = surface;
      });
    }
    if (!frame) {
      pulseFocus(index);
      return;
    }
    const start = starts[index];
    const nextStart = starts[index + 1] ?? end;
    const motion = whiteboardMotionDuration(start, nextStart);
    const elapsedMs = seconds * 1000;
    const progress = motion > 0 ? Math.min(Math.max((elapsedMs - start) / motion, 0), 1) : 1;
    frame.pose(reduced || index < pastCueCount ? 1 : 1 - (1 - progress) ** 3);
    const cameraStop = cameraStops?.[index - cameraStart];
    if (cameraStop) {
      const eased = progress ** 2 * (3 - 2 * progress);
      poseWhiteboardCamera(
        surface,
        viewport,
        cameraStop,
        reduced || index < pastCueCount ? 1 : eased
      );
    }
    pulseFocus(
      index,
      remind && !reduced ? whiteboardFocusOpacity(elapsedMs, start + motion, nextStart) : 1
    );
    if (spec.kind === 'drawing') {
      surface.children.splice(0, surface.children.length, ...frame.surface.children);
      for (const child of surface.children) child.parent = surface;
    }
  }
  seek(0);
  return { surface, checks: problems, cuts, seek, checkCameraTimeline };
}
