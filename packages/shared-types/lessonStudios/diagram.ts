import { diagram as stage } from './chart';
import { readerStudioViewports, type StudioViewport } from './chartDimensions';
import type { DiagramIconNodes } from './diagramInk';
import { type DiagramSpec, isPlayableDiagram } from './diagramSpec';
import type { StudioCheck } from './layoutValidation';
import { VectorNode } from './vectorScene';
import { renderWhiteboardFrame } from './whiteboard';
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

export function diagramViewportChecks(spec: DiagramSpec) {
  return Object.fromEntries(
    Object.entries(diagramViewports).map(([name, viewport]) => [name, checkDiagram(spec, viewport)])
  );
}

export function checkDiagram(
  spec: DiagramSpec,
  viewport: StudioViewport = readerStudioViewports.desktop
): StudioCheck[] {
  if (!isPlayableDiagram(spec)) return ['label-association'];
  const placements = spec.kind === 'whiteboard' ? layoutWhiteboard(spec, viewport) : undefined;
  const problems = new Set<StudioCheck>();
  for (const index of spec.beats.keys()) {
    for (const problem of renderDiagramFrame(spec, viewport, index, 1, {}, placements).problems)
      problems.add(problem);
  }
  return [...problems];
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
      seek: (_seconds: number, _reduced?: boolean) => {},
    };
  }
  const placements = spec.kind === 'whiteboard' ? layoutWhiteboard(spec, viewport) : undefined;
  const frames = spec.beats.map((_, index) => {
    const frame = renderDiagramFrame(spec, viewport, index, 0, icons, placements);
    for (const check of frame.problems) checks.add(check);
    return frame;
  });
  let previous: number | undefined;
  let pulsed: VectorNode[] = [];
  const readerTimeline = { starts: cues, durationMs };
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
  return { surface, checks: [...checks], cuts, seek };
}
