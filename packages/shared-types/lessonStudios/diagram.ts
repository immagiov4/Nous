import { diagram as stage } from './chart';
import { readerStudioViewports, type StudioViewport } from './chartDimensions';
import type { DiagramIconNodes } from './diagramInk';
import { type DiagramSpec, isPlayableDiagram } from './diagramSpec';
import type { StudioCheck } from './layoutValidation';
import { VectorNode } from './vectorScene';
import { renderWhiteboardFrame } from './whiteboard';
import { renderWhiteboardDrawing } from './whiteboardDrawing';
import { layoutWhiteboard } from './whiteboardLayout';
import { whiteboardMotionDuration } from './whiteboardTiming';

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
  function seek(seconds: number, reduced = false) {
    const next = cuts.findIndex(cut => cut > seconds);
    const index = (next < 0 ? cuts.length : next) - 1;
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
    if (!frame) return;
    const start = cues[index];
    const motion = whiteboardMotionDuration(start, cues[index + 1] ?? durationMs);
    const progress = motion > 0 ? Math.min(Math.max((seconds * 1_000 - start) / motion, 0), 1) : 1;
    frame.pose(reduced ? 1 : 1 - (1 - progress) ** 3);
    if (spec.kind === 'drawing') {
      surface.children.splice(0, surface.children.length, ...frame.surface.children);
      for (const child of surface.children) child.parent = surface;
    }
  }
  seek(0);
  return { surface, checks: [...checks], cuts, seek };
}
