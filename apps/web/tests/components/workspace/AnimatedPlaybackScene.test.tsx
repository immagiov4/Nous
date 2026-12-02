// @vitest-environment jsdom
import { segmentLessonPlayback } from '@shared/playback/lessonPlayback';
import {
  isStudioLessonScene,
  type LessonScene,
  LessonSceneSchema,
} from '@shared/playback/lessonScene';
import type { PlaybackWordAlignment } from '@shared/playback/playbackWordTiming';
import { act, render, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import {
  guidedPathScene,
  proportionalScene,
} from '../../../../backend/tests/helpers/animatedLessonScenes';
import { algorithmRenderer } from '../../../components/shared/lessonScene/studios/algorithmRenderer';
import LessonPlaybackStage from '../../../components/workspace/playback/LessonPlaybackStage';
import type { WorkspaceReaderContentModel } from '../../../components/workspace/shell/types';

vi.mock('../../../utils/motion/useShouldAnimate', () => ({ useShouldAnimate: () => false }));

let callbacks: Map<number, FrameRequestCallback>;
let frameId: number;
beforeEach(() => {
  callbacks = new Map();
  frameId = 0;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => {
    callbacks.set(++frameId, callback);
    return frameId;
  });
  vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(id => {
    callbacks.delete(id);
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    width: 100,
  } as DOMRect);
  const style = document.createElement('p').style;
  style.setProperty('--caption-feather', '22px');
  vi.spyOn(globalThis, 'getComputedStyle').mockReturnValue(style);
});

const flush = () =>
  act(() => {
    const pending = [...callbacks.values()];
    callbacks.clear();
    pending.forEach(callback => {
      callback(0);
    });
  });

function mount(
  scene: LessonScene | LessonScene[],
  speech: string,
  duration = 9.6,
  { stored = false, alignment }: { stored?: boolean; alignment?: PlaybackWordAlignment } = {}
) {
  let time = 0;
  const scenes = Array.isArray(scene) ? scene : [scene];
  const sources = [{ type: 'markdown' as const, markdown: speech }];
  const block = {
    ...segmentLessonPlayback(sources)[0],
    visuals: scenes.map((scene, index) =>
      stored
        ? { kind: 'generated-visual' as const, visualId: String(index) }
        : { kind: 'scene' as const, scene }
    ),
    ...(scenes.length === 1 ? { prepared: { scene: scenes[0], motion: [] } } : {}),
  };
  const content = {
    isDarkMode: false,
    sectionContentBlocks: sources,
    activeSectionGeneratedVisualsById: Object.fromEntries(
      scenes.map((scene, index) => [String(index), { render: { kind: 'scene', scene } }])
    ),
  } as WorkspaceReaderContentModel;
  const readTime = () => time;
  const props = { block, content, duration, readTime, alignment };
  const result = render(<LessonPlaybackStage {...props} time={time} />);
  const paragraph = result.container.querySelector<HTMLElement>('.captions .caption-page');
  if (!paragraph) throw new Error('Captions must be mounted');
  paragraph.scrollTo = vi.fn();
  return {
    ...result,
    tick: (next: number) => {
      time = next;
      flush();
    },
    advance: (next: number, speed = 1) => {
      time = next;
      result.rerender(<LessonPlaybackStage {...props} time={time} speed={speed} />);
      flush();
    },
  };
}

function mountDrawing(narration: string, anchors: string[], world: [number, number] = [12, 6]) {
  const parts = anchors.map((_, index) => ({
    id: `line-${index}`,
    kind: 'segment',
    color: 'focus',
    from: [2, 2 + index],
    to: [9, 2 + index],
  }));
  const scene = LessonSceneSchema.parse({
    type: 'geometry',
    title: 'Construction',
    body: '',
    groups: [],
    items: [],
    note: '',
    quote: '',
    autoplay: true,
    narration,
    studioCues: anchors.map(anchor => ({ anchor })),
    geometryStudio: {
      id: 'diagram',
      spec: {
        kind: 'drawing',
        title: 'Construction',
        world,
        parts,
        beats: parts.map(({ id }) => ({ show: [id] })),
      },
    },
  });
  return mountDiagram(scene);
}

function mountDiagram(scene: LessonScene) {
  if (!isStudioLessonScene(scene)) throw new Error('Expected a diagram studio');
  const host = document.createElement('div');
  vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 403, 204.72));
  const onCatalogFallback = vi.fn();
  const renderer = algorithmRenderer(host, scene, true, { onCatalogFallback });
  return {
    renderer,
    drawing: host.querySelector<HTMLElement>('[data-studio=diagram]'),
    onCatalogFallback,
  };
}

function whiteboardScene() {
  return LessonSceneSchema.parse({
    type: 'geometry',
    title: 'The transmission',
    body: '',
    groups: [],
    items: [],
    note: '',
    quote: '',
    autoplay: true,
    narration: 'We start with Ada. Then Bruno.',
    studioCues: [{ anchor: 'Ada' }, { anchor: 'Bruno' }],
    geometryStudio: {
      id: 'diagram',
      spec: {
        kind: 'whiteboard',
        title: 'The transmission',
        layout: 'row',
        nodes: [
          { id: 'ada', label: 'Ada', shape: 'box' },
          { id: 'bruno', label: 'Bruno', shape: 'box' },
        ],
        links: [],
        callouts: [],
        beats: [
          { kind: 'reveal', target: 'ada' },
          { kind: 'reveal', target: 'bruno' },
        ],
      },
    },
  });
}

async function narrowWhiteboardFallback() {
  const narration = 'Prima porta NOR: erre uguale zero. Seconda porta NOR: zeta uguale zero.';
  const scene = LessonSceneSchema.parse({
    ...whiteboardScene(),
    narration,
    studioCues: [
      { anchor: 'Prima porta NOR' },
      { anchor: 'erre uguale zero' },
      { anchor: 'Seconda porta NOR' },
      { anchor: 'zeta uguale zero' },
      { anchor: 'zeta uguale zero' },
      { anchor: 'zeta uguale zero' },
      { anchor: 'zeta uguale zero' },
    ],
    geometryStudio: {
      id: 'diagram',
      spec: {
        kind: 'whiteboard',
        title: 'Latch',
        layout: 'row',
        nodes: [
          { id: 'nor-one', label: 'NOR 1', shape: 'region' },
          { id: 'reset', label: 'R = 0', shape: 'box', parent: 'nor-one' },
          { id: 'nor-two', label: 'NOR 2', shape: 'region' },
          { id: 'output', label: 'Z = 0', shape: 'box', parent: 'nor-two' },
        ],
        links: ['feedback', 'same-feedback', 'bare-feedback'].map(id => ({
          id,
          from: 'output',
          to: 'reset',
          arrow: true,
          label: id === 'bare-feedback' ? undefined : 'Retroazione',
        })),
        callouts: [],
        beats: [
          'nor-one',
          'reset',
          'nor-two',
          'output',
          'feedback',
          'same-feedback',
          'bare-feedback',
        ].map(target => ({
          kind: 'reveal',
          target,
        })),
      },
    },
  });
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue(
    new DOMRect(0, 0, 118, 52)
  );
  const { container, tick } = mount(scene, narration);
  tick(0);
  return waitFor(
    () => {
      const list = container.querySelector<HTMLElement>('.whiteboard-catalog');
      if (!list) throw new Error('Expected the saved whiteboard on the narrow stage');
      return within(list);
    },
    { timeout: 5000 }
  );
}

test('keeps entity labels in their groups and includes the directed relation in the narrow list', async () => {
  const list = await narrowWhiteboardFallback();
  expect(list.getByText('NOR 1').closest('li')).toHaveTextContent('R = 0');
  expect(list.getByText('NOR 2').closest('li')).toHaveTextContent('Z = 0');
  expect(list.getByText('Z = 0 → R = 0 · Retroazione')).toBeVisible();
});

test('lists each entity and relation once when several cues share the same quote', async () => {
  const list = await narrowWhiteboardFallback();
  expect(list.getAllByText('Z = 0')).toHaveLength(1);
  expect(list.getAllByText('Z = 0 → R = 0 · Retroazione')).toHaveLength(1);
  expect(list.queryByText('Z = 0 → R = 0')).toBeNull();
});

test('keeps displayed math and omits the spoken cue wording in the narrow list', async () => {
  const list = await narrowWhiteboardFallback();
  expect(list.getByText('R = 0')).toBeVisible();
  expect(list.getByText('Z = 0')).toBeVisible();
  expect(list.queryByText(/erre uguale|zeta uguale/u)).toBeNull();
});

test('shows one whiteboard heading in the lesson player before the aligned first reveal', async () => {
  const scene = whiteboardScene();
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue(
    new DOMRect(0, 0, 403, 204.72)
  );
  const { container, tick } = mount(scene, 'We start with Ada. Then Bruno.', 9, {
    alignment: { status: 'aligned', onsets: [0, 0.3, 0.7, 4, 5, 8] },
  });
  const drawing = () => container.querySelector('[data-studio=diagram] svg');
  tick(0);
  // The composed player loads its studio renderer through React.lazy.
  await waitFor(() => expect(drawing()).not.toBeNull());
  expect(container.querySelector('.scene h2')?.textContent).toBe('The transmission');
  expect(drawing()?.querySelector('path')).toBeNull();
  tick(3.999);
  expect(drawing()?.querySelector('path')).toBeNull();
  tick(4.001);
  expect(drawing()?.getAttribute('aria-label')).toBe('The transmission. Ada');
  tick(7.999);
  expect(drawing()?.getAttribute('aria-label')).toBe('The transmission. Ada');
  tick(8.001);
  expect(drawing()?.getAttribute('aria-label')).toContain('Bruno');
});

test.each([
  { firstCue: 4000, kept: true },
  { firstCue: 6000, kept: true },
  { firstCue: 7000, kept: false },
])('checks the whiteboard fallback at a $firstCue ms recorded lead-in', ({ firstCue, kept }) => {
  const scene = whiteboardScene();
  const { renderer, drawing, onCatalogFallback } = mountDiagram(scene);
  const seek = (elapsedMs: number) =>
    renderer.render({ elapsedMs, durationMs: 9000, cueTimes: [firstCue, 8000] });
  try {
    seek(0);
    expect(drawing?.hidden).toBe(!kept);
    expect(onCatalogFallback).toHaveBeenLastCalledWith(!kept);
    if (!kept) return;
    expect(drawing?.querySelector('path')).toBeNull();
    expect(drawing?.querySelector('svg')?.getAttribute('aria-label')).toBe('The transmission');
    seek(firstCue - 1);
    expect(drawing?.querySelector('svg')?.getAttribute('aria-label')).toBe('The transmission');
    seek(firstCue);
    expect(drawing?.querySelector('svg')?.getAttribute('aria-label')).toBe('The transmission. Ada');
    expect(drawing?.querySelector('title')?.textContent).toBe('Ada');
  } finally {
    renderer.dispose();
  }
});

test('uses the catalog fallback for a saved drawing far outside the stage', () => {
  const { renderer, drawing, onCatalogFallback } = mountDrawing('Ada.', ['Ada.'], [0.1, 0.1]);
  try {
    renderer.render({ elapsedMs: 0, durationMs: 1000, cueTimes: [0] });
    expect(onCatalogFallback).toHaveBeenLastCalledWith(true);
    expect(drawing?.hidden).toBe(true);
    expect(drawing?.querySelector('path')).toBeNull();
  } finally {
    renderer.dispose();
  }
});

test('draws a diagram beat within its motion window on the recording clock', () => {
  const { renderer, drawing } = mountDrawing('Intro. Ada. Bruno.', ['Ada.', 'Bruno.']);
  const seek = (elapsedMs: number) =>
    renderer.render({ elapsedMs, durationMs: 5000, cueTimes: [500, 4500] });
  try {
    seek(499);
    expect(drawing?.querySelector('path')).toBeNull();
    seek(750);
    expect(drawing?.querySelector('path[stroke-dashoffset]')).not.toBeNull();
    seek(1000);
    expect(drawing?.querySelector('path')).not.toBeNull();
    expect(drawing?.querySelector('path[stroke-dashoffset]')).toBeNull();
  } finally {
    renderer.dispose();
  }
});

test('restores a mounted diagram after its recording cues become playable', () => {
  const { renderer, drawing } = mountDrawing('Ada.', ['Ada.']);
  try {
    renderer.render({ elapsedMs: 2000, durationMs: 2500, cueTimes: [2100] });
    expect(drawing?.hidden).toBe(true);
    renderer.render({ elapsedMs: 2000, durationMs: 2500, cueTimes: [1900] });
    expect(drawing?.hidden).toBe(false);
    expect(drawing?.querySelector('path')).not.toBeNull();
  } finally {
    renderer.dispose();
  }
});

test('does not draw a cue at 1400 ms in a 1000 ms playback window', () => {
  const { renderer, drawing } = mountDrawing('Intro. Ada. Bruno.', ['Ada.', 'Bruno.']);
  const durationMs = 1000;
  const cueTimes = [500, 1400].filter(time => time < durationMs);
  try {
    renderer.render({ elapsedMs: 750, durationMs, cueTimes });
    expect(drawing?.hidden).toBe(false);
    expect(drawing?.querySelectorAll('path')).toHaveLength(1);
    renderer.render({ elapsedMs: 999, durationMs, cueTimes });
    expect(drawing?.querySelectorAll('path')).toHaveLength(1);
    renderer.render({ elapsedMs: 1399, durationMs: 1600, cueTimes: [500, 1400] });
    expect(drawing?.querySelectorAll('path')).toHaveLength(1);
    renderer.render({ elapsedMs: 1400, durationMs: 1600, cueTimes: [500, 1400] });
    expect(drawing?.querySelectorAll('path')).toHaveLength(2);
  } finally {
    renderer.dispose();
  }
});

test('reveals an in-window cue after a long lead-in to clipped playback', () => {
  const { renderer, drawing } = mountDrawing('Intro. Uno Due Tre Ada. Poi Bruno.', [
    'Ada.',
    'Bruno.',
  ]);
  const durationMs = 3000;
  const cueTimes = [2100, 4200].filter(time => time < durationMs);
  try {
    renderer.render({ elapsedMs: 2000, durationMs, cueTimes });
    expect(drawing?.querySelectorAll('path')).toHaveLength(0);
    renderer.render({ elapsedMs: 2400, durationMs, cueTimes });
    expect(drawing?.hidden).toBe(false);
    expect(drawing?.querySelectorAll('path')).toHaveLength(1);
  } finally {
    renderer.dispose();
  }
});

test('draws coincident recording cues together in a clipped diagram', () => {
  const anchors = ['Ada.', 'Bruno.', 'Carla.'];
  const { renderer, drawing } = mountDrawing(anchors.join(' '), anchors);
  const frame = { durationMs: 1000, cueTimes: [500, 500] };
  try {
    renderer.render({ ...frame, elapsedMs: 499 });
    expect(drawing?.querySelectorAll('path')).toHaveLength(0);
    renderer.render({ ...frame, elapsedMs: 750 });
    expect(drawing?.hidden).toBe(false);
    expect(drawing?.querySelectorAll('path')).toHaveLength(2);
  } finally {
    renderer.dispose();
  }
});

test('opens a clipped diagram with all past cues already drawn', () => {
  const anchors = ['Ada.', 'Bruno.', 'Carla.', 'Dario.'];
  const { renderer, drawing } = mountDrawing(anchors.join(' '), anchors);
  const frame = { durationMs: 2000, cueTimes: [0, 0, 1000], pastCueCount: 2 };
  try {
    renderer.render({ ...frame, elapsedMs: 0 });
    expect(drawing?.hidden).toBe(false);
    expect(drawing?.querySelectorAll('path')).toHaveLength(2);
    expect(drawing?.querySelector('path[stroke-dashoffset]')).toBeNull();
    renderer.render({ ...frame, elapsedMs: 999 });
    expect(drawing?.querySelectorAll('path')).toHaveLength(2);
    renderer.render({ ...frame, elapsedMs: 1000 });
    expect(drawing?.querySelectorAll('path')).toHaveLength(3);
  } finally {
    renderer.dispose();
  }
});

test('keeps a diagram waiting when the clip ends before its first cue', () => {
  const { renderer, drawing, onCatalogFallback } = mountDrawing('Intro. Ada.', ['Ada.']);
  const durationMs = 1000;
  const cueTimes = [1400].filter(time => time < durationMs);
  try {
    renderer.render({ elapsedMs: 750, durationMs, cueTimes });
    expect(drawing?.querySelectorAll('path')).toHaveLength(0);
    expect(onCatalogFallback).not.toHaveBeenCalledWith(true);
  } finally {
    renderer.dispose();
  }
});

test('rejects a standalone diagram with too much narration before its first beat', () => {
  const { renderer, drawing } = mountDrawing(
    'Uno due tre quattro cinque sei sette otto nove Ada.',
    ['Ada.']
  );
  try {
    renderer.render({ elapsedMs: 0, durationMs: 2500 });
    expect(drawing?.hidden).toBe(true);
  } finally {
    renderer.dispose();
  }
});

test('holds the drawing and re-emphasises its focus during a long explanation', () => {
  const { renderer, drawing } = mountDrawing('Ada. Bruno.', ['Ada.', 'Bruno.']);
  const seek = (elapsedMs: number) =>
    renderer.render({ elapsedMs, durationMs: 17_000, cueTimes: [0, 10_000] });
  try {
    seek(3000);
    expect(drawing?.hidden).toBe(false);
    const settled = drawing?.querySelector('path')?.getAttribute('opacity');
    seek(4700);
    const pulse = drawing?.querySelector('path')?.getAttribute('opacity');
    expect(pulse).not.toBe(settled);
    expect(Number(pulse)).toBeGreaterThan(0);
    seek(8500);
    expect(drawing?.querySelector('path')?.getAttribute('opacity')).toBe(settled);
    seek(16_000);
    expect(drawing?.hidden).toBe(false);
    expect(drawing?.querySelectorAll('path')).toHaveLength(2);
  } finally {
    renderer.dispose();
  }
});

test('rejects a diagram when its cues go backward', () => {
  const { renderer, drawing } = mountDrawing('Ada. Bruno.', ['Ada.', 'Bruno.']);
  try {
    renderer.render({ elapsedMs: 1000, durationMs: 17_000, cueTimes: [500, 100] });
    expect(drawing?.hidden).toBe(true);
  } finally {
    renderer.dispose();
  }
});

test('lesson clock owns automatic play, pause, speed and backward seek', () => {
  const { container, advance } = mount(proportionalScene, 'Uno due tre quattro.');
  advance(0);
  expect(container.querySelector('[data-quantity-value]')?.textContent).toBe('256');
  advance(4.8);
  expect(container.querySelector('[data-quantity-value]')?.textContent).toBe('512');
  flush();
  flush();
  expect(container.querySelector('[data-quantity-value]')?.textContent).toBe('512');
  advance(9.6, 2);
  expect(container.querySelector('[data-quantity-value]')?.textContent).toBe('768');
  advance(1);
  expect(container.querySelector('[data-quantity-value]')?.textContent).toBe('256');
  expect(container.querySelectorAll('button,input,select')).toHaveLength(0);
});

test('narrated music keeps the printed BPM for drum steps and chord changes', () => {
  const intro = 'Prima riconosciamo le tre note del primo accordo.';
  const rhythm = 'Ora suoniamo un accordo intero per ogni battuta.';
  const scene = LessonSceneSchema.parse({
    type: 'geometry',
    title: 'Accordi in Si minore',
    body: '',
    groups: [],
    items: [],
    note: '',
    quote: '',
    autoplay: true,
    narration: `${intro} ${rhythm}`,
    studioCues: [{ anchor: intro }, { anchor: rhythm }],
    geometryStudio: {
      id: 'music',
      spec: {
        title: 'Accordi in Si minore',
        key: 'Bm',
        degrees: [1, 6],
        views: ['keyboard', 'drums'],
        drums: { bpm: 96, kick: [1, 9], snare: [5, 13], hat: [1, 3, 5, 7, 9, 11, 13, 15] },
        beats: [
          { at: 'b1', focus: 'keyboard', active: [0] },
          { at: 'b2', focus: 'drums', cycle: true },
        ],
      },
    },
  });
  if (!isStudioLessonScene(scene)) throw new Error('Expected a music studio');
  const host = document.createElement('div');
  vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 650, 330));
  const renderer = algorithmRenderer(host, scene, false);
  const seek = (elapsedMs: number) =>
    renderer.render({ elapsedMs, durationMs: 8000, cueTimes: [0, 4000] });
  const playhead = () => host.querySelector('[data-drum-playhead]');
  const active = () =>
    [...host.querySelectorAll('rect[data-pitch]')]
      .filter(key => key.getAttribute('style')?.includes('100%)'))
      .map(key => Number(key.getAttribute('data-pitch')))
      .sort((a, b) => a - b);
  try {
    seek(3999);
    expect(playhead()?.getAttribute('opacity')).toBe('0');
    seek(4000);
    expect(playhead()?.getAttribute('data-drum-playhead')).toBe('1');
    expect(active()).toEqual([71, 74, 78]);
    seek(4160);
    expect(playhead()?.getAttribute('data-drum-playhead')).toBe('2');
    seek(6501);
    expect(playhead()?.getAttribute('data-drum-playhead')).toBe('1');
    expect(active()).toEqual([67, 71, 74]);
    seek(4160);
    expect(playhead()?.getAttribute('data-drum-playhead')).toBe('2');
    expect(active()).toEqual([71, 74, 78]);
  } finally {
    renderer.dispose();
  }
});

test('complete anchors follow heard words regardless of caption lead or playback speed', () => {
  const scene = {
    ...guidedPathScene,
    narration: undefined,
    steps: [
      { label: 'Prima', detail: 'Primo passaggio.', anchor: 'Uno' },
      { label: 'Seconda', detail: 'Secondo passaggio.', anchor: 'Tre' },
      { label: 'Insieme', detail: 'Lo stesso gruppo.', anchor: 'Tre' },
    ],
  };
  const { container, advance } = mount(scene, 'Uno due Tre quattro.', 4);
  advance(1.99);
  expect(container.querySelectorAll('[aria-current=step]')).toHaveLength(1);
  advance(2.01);
  expect(container.querySelectorAll('[aria-current=step]')).toHaveLength(2);
  expect(container.querySelector('.path-explanation p')?.textContent).toBe(
    'Secondo passaggio. Lo stesso gruppo.'
  );
  expect(
    Number((container.querySelectorAll('.caption-word')[2] as HTMLElement).style.opacity)
  ).toBeCloseTo(0.805);
  flush();
  expect(container.querySelectorAll('[aria-current=step]')).toHaveLength(2);
  advance(2.01, 0.5);
  expect(container.querySelectorAll('[aria-current=step]')).toHaveLength(2);
  advance(4);
  expect(container.querySelectorAll('.visited')).toHaveLength(3);
  expect(container.querySelector('.path-explanation p')?.textContent).toBe(
    'Secondo passaggio. Lo stesso gruppo.'
  );
  advance(0);
  expect(container.querySelectorAll('.visited')).toHaveLength(0);
  expect(container.querySelector('[aria-current=step] strong')?.textContent).toBe('Prima');
  expect(container.querySelector('.path-explanation p')?.textContent).toBe('Primo passaggio.');
});

test.each([
  'unassigned',
  'absent',
  'repeated',
])('falls back for the entire scene when block anchors are %s', reason => {
  const scene = {
    ...guidedPathScene,
    narration: undefined,
    steps: [
      { label: 'Prima', detail: 'Primo passaggio.', anchor: 'Uno' },
      {
        label: 'Seconda',
        detail: 'Secondo passaggio.',
        anchor: reason === 'unassigned' ? undefined : 'Tre',
      },
    ],
  };
  const speech =
    reason === 'absent'
      ? 'Uno due quattro.'
      : reason === 'repeated'
        ? 'Uno Tre Tre quattro.'
        : 'Uno due Tre quattro.';
  const { container, advance } = mount(scene, speech, 8);
  advance(3.9);
  expect(container.querySelector('[aria-current=step] strong')?.textContent).toBe('Prima');
  advance(4);
  expect(container.querySelector('[aria-current=step] strong')?.textContent).toBe('Seconda');
  advance(8);
  expect(container.querySelectorAll('.visited')).toHaveLength(2);
});

test('quantity cues are cumulative groups driven by heard time', () => {
  const scene = {
    ...proportionalScene,
    cues: [
      { anchor: 'Uno', value: 2 },
      { anchor: 'Tre', value: 6 },
    ],
  };
  const { container, advance } = mount(scene, 'Uno due Tre quattro.', 4);
  advance(1.99);
  expect(container.querySelectorAll('.present')).toHaveLength(2);
  advance(2.01);
  expect(container.querySelectorAll('.present')).toHaveLength(6);
  advance(0);
  expect(container.querySelectorAll('.present')).toHaveLength(2);
});

test('quantity stays initial before its first quoted group and after seeking back', () => {
  const scene = {
    ...proportionalScene,
    cues: [
      { anchor: 'Tre', value: 4 },
      { anchor: 'quattro', value: 6 },
    ],
  };
  const { container, advance } = mount(scene, 'Uno due Tre quattro.', 4);
  advance(1.99);
  expect(container.querySelectorAll('.present')).toHaveLength(2);
  advance(2.01);
  expect(container.querySelectorAll('.present')).toHaveLength(4);
  advance(0);
  expect(container.querySelectorAll('.present')).toHaveLength(2);
});

const speech = 'Uno due tre quattro cinque sei sette otto.';
const quotedPath = (title: string, anchors: string[]): LessonScene => ({
  ...guidedPathScene,
  title,
  steps: anchors.map(anchor => ({ label: anchor, detail: `${title}: ${anchor}`, anchor })),
});

const mountedTitles = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('.scene h2'), heading => heading.textContent);

test.each([
  false,
  true,
])('scene remains visible between quoted spans and through passage end (stored: %s)', stored => {
  const { container, tick, advance } = mount(
    [quotedPath('Late', ['sei', 'otto.']), quotedPath('Early', ['Uno', 'due tre'])],
    speech,
    8,
    { stored }
  );
  const visible = () => mountedTitles(container);
  expect(visible()).toEqual(['Early']);
  // The last quotation still covers "tre", past its first word "due".
  tick(1.2);
  expect(visible()).toEqual(['Early']);
  tick(2);
  expect(visible()).toEqual(['Early']);
  tick(4);
  expect(visible()).toEqual(['Early']);
  tick(5);
  expect(visible()).toEqual(['Late']);
  advance(3, 0.5);
  expect(visible()).toEqual(['Early']);
  advance(3, 2);
  expect(visible()).toEqual(['Early']);
  tick(8);
  expect(visible()).toEqual(['Late']);
  tick(0);
  expect(visible()).toEqual(['Early']);
});

test.each([
  false,
  true,
])('later scene replaces an overlap and follows measured voice estimates (stored: %s)', stored => {
  const { container, tick } = mount(
    [quotedPath('Late', ['sei', 'otto.']), quotedPath('Middle', ['quattro', 'sette'])],
    speech,
    8,
    { stored }
  );
  tick(3.1);
  expect(mountedTitles(container)).toEqual(['Middle']);
  // Six starts on the measured voice clock, independently of caption look-ahead.
  const replacementTime = (500 / 800) * 8;
  tick(replacementTime - 0.001);
  expect(mountedTitles(container)).toEqual(['Middle']);
  tick(replacementTime);
  expect(mountedTitles(container)).toEqual(['Late']);
  expect(container.querySelector('[aria-current=step] strong')?.textContent).toBe('sei');
  tick(7);
  expect(container.querySelector('[aria-current=step] strong')?.textContent).toBe('otto.');
  tick(3.1);
  expect(mountedTitles(container)).toEqual(['Middle']);
  expect(container.querySelector('[aria-current=step] strong')?.textContent).toBe('quattro');
  tick(4);
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (
    this: HTMLElement
  ) {
    return { width: this.textContent?.trim() === 'Uno' ? 1000 : 100 } as DOMRect;
  });
  act(() => window.dispatchEvent(new Event('resize')));
  flush();
  expect(mountedTitles(container)).toEqual(['Middle']);
});

test('unanchored scenes retain their sequential slot and restart relative to that slot', () => {
  const { container, advance } = mount(
    [quotedPath('Early', ['Uno', 'due']), proportionalScene],
    speech,
    8
  );
  expect(container.querySelector('[data-quantity-value]')).toBeNull();
  advance(4);
  expect(container.querySelector('[data-quantity-value]')?.textContent).toBe('256');
  advance(6);
  expect(container.querySelector('[data-quantity-value]')?.textContent).toBe('512');
  advance(8);
  expect(container.querySelector('[data-quantity-value]')?.textContent).toBe('768');
  advance(0);
  expect(container.querySelector('[data-quantity-value]')).toBeNull();
});

test('the later scene remains visible after its final quotation', () => {
  const { container, tick } = mount(
    [quotedPath('Long', ['Uno', 'otto.']), quotedPath('Short', ['quattro', 'cinque'])],
    speech,
    8
  );
  tick(0);
  expect(mountedTitles(container)).toEqual(['Long']);
  tick(3.1);
  expect(mountedTitles(container)).toEqual(['Short']);
  tick(8);
  expect(mountedTitles(container)).toEqual(['Short']);
  tick(0);
  expect(mountedTitles(container)).toEqual(['Long']);
});

test('automatic and synchronized scenes share one visible slot with their own clocks', () => {
  const { container, tick } = mount(
    [quotedPath('Long', ['Uno', 'otto.']), proportionalScene],
    speech,
    8
  );
  tick(3.9);
  expect(mountedTitles(container)).toEqual(['Long']);
  tick(4);
  expect(mountedTitles(container)).toEqual([proportionalScene.title]);
  expect(container.querySelector('[data-quantity-value]')?.textContent).toBe('256');
  tick(6);
  expect(mountedTitles(container)).toEqual([proportionalScene.title]);
  expect(container.querySelector('[data-quantity-value]')?.textContent).toBe('512');
  tick(0);
  expect(mountedTitles(container)).toEqual(['Long']);
});

test('only the selected animated visual owns a runtime, including replacement and backward seek', () => {
  const scenes = ['First', 'Second', 'Third'].map(title => ({ ...proportionalScene, title }));
  const { container, tick, unmount } = mount(scenes, speech, 12);
  const title = () => container.querySelector('.scene h2')?.textContent;
  expect(container.querySelectorAll('.scene')).toHaveLength(1);
  expect(title()).toBe('First');
  const first = container.querySelector('.scene');
  expect(callbacks.size).toBe(3);
  tick(4);
  expect(container.querySelectorAll('.scene')).toHaveLength(1);
  expect(title()).toBe('Second');
  expect(first?.isConnected).toBe(false);
  expect(callbacks.size).toBe(3);
  tick(0);
  expect(title()).toBe('First');
  expect(container.querySelector('[data-quantity-value]')?.textContent).toBe('256');
  expect(callbacks.size).toBe(3);
  unmount();
  expect(callbacks.size).toBe(0);
});
