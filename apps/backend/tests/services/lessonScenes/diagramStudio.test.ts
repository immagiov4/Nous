import { checkAlgorithmGeometry } from '@shared/lessonStudios/algorithmLayout';
import {
  buildDiagram,
  diagramInspector,
  diagramViewportChecks,
  diagramViewports,
  renderDiagramFrame,
} from '@shared/lessonStudios/diagram';
import { citeDiagramText } from '@shared/lessonStudios/diagramEvidence';
import { planDiagram } from '@shared/lessonStudios/diagramPlan';
import {
  connectorArrowhead,
  connectorRoute,
  countRouteCrossings,
  routeTouchesBox,
} from '@shared/lessonStudios/diagramRoute';
import {
  type DiagramDraft,
  type DiagramSpec,
  DiagramSpecSchema,
  isPlayableDiagram,
} from '@shared/lessonStudios/diagramSpec';
import { findGeometryProblems, GeometryDataSchema } from '@shared/lessonStudios/geometry';
import { MIN_TEXT_GAP_PX } from '@shared/lessonStudios/layoutValidation';
import { studioTextShape } from '@shared/lessonStudios/studioTypography';
import { boxDistance, vectorBounds } from '@shared/lessonStudios/vectorBounds';
import { vectorPath } from '@shared/lessonStudios/vectorPath';
import { descendants, type VectorNode } from '@shared/lessonStudios/vectorScene';
import * as whiteboard from '@shared/lessonStudios/whiteboard';
import { type DiagramPlacement, layoutWhiteboard } from '@shared/lessonStudios/whiteboardLayout';
import type { WhiteboardSpec } from '@shared/lessonStudios/whiteboardSpec';
import { automaticDuration, studioReaderCues } from '@shared/playback/lessonSceneAnimation';
import { expect, test, vi } from 'vitest';

const cite = (value: string, quote: string = value) => ({
  source: 'section' as const,
  value,
  quote,
});
const evidence = (relation: string, quote: string) => ({
  source: 'section' as const,
  form: 'clause' as const,
  relation,
  quote,
});
const phone = diagramViewports.briefPhone;
const narration = 'Consegna. Ada prepara un modulo. Bruno attende. Ada invia il modulo a Bruno.';
const draft = {
  spec: {
    kind: 'whiteboard',
    title: cite('Consegna'),
    layout: 'row',
    nodes: [
      { id: 'ada', shape: 'box', label: cite('Ada'), iconConcept: 'user' },
      { id: 'bruno', shape: 'box', label: cite('Bruno'), iconConcept: 'person' },
    ],
    links: [
      {
        id: 'delivery',
        from: 'ada',
        to: 'bruno',
        arrow: true,
        evidence: evidence('invia il modulo a', 'Ada invia il modulo a Bruno.'),
      },
    ],
    callouts: [],
    beats: [
      { kind: 'reveal', target: 'ada' },
      { kind: 'reveal', target: 'bruno' },
      { kind: 'reveal', target: 'delivery' },
    ],
  },
  cues: [
    { anchor: 'Ada prepara un modulo.' },
    { anchor: 'Bruno attende.' },
    { anchor: 'Ada invia il modulo a Bruno.' },
  ],
} satisfies DiagramDraft;

const source = { section: narration, narration };
const getBoard = () => {
  const plan = planDiagram(draft, source, keyword => (keyword === 'user' ? 'user' : undefined));
  if (!plan) throw new Error('Expected the stated relationship to compile.');
  return plan.geometryStudio.spec;
};

test('keeps both ends and the caption of the active connector inside a moving phone camera', () => {
  const spec = getBoard();
  spec.layout = 'column';
  spec.links[0].label = 'Invia';
  const later = ['Conferma', 'Registrazione', 'Verifica', 'Chiusura', 'Ricezione', 'Partenza'];
  later.forEach((label, index) => {
    const id = `later-${index}`;
    spec.nodes.push({ id, label, shape: 'box' });
    spec.beats.push({ kind: 'reveal', target: id });
  });
  const viewport = diagramViewports.compactPhoneInline;
  const cues = spec.beats.map((_, index) => index * 1000);
  const drawing = buildDiagram(spec, viewport, cues, 9000);
  expect(drawing.checks).toEqual([]);
  expect(buildDiagram(spec, phone, cues, 9000).checks).toContain('camera-framing');
  const origins = new Set<string>();
  for (const seconds of [2, 2.25, 2.5, 2.75, 2.99]) {
    drawing.seek(seconds);
    const viewBox = String(drawing.surface.attrs.viewBox);
    origins.add(viewBox);
    const [left, top, width, height] = viewBox.split(' ').map(Number);
    for (const name of ['Ada', 'Bruno', 'Invia']) {
      const label = drawing.surface.children.find(node => node.textContent === name);
      if (!label?.label) throw new Error(`Missing active label ${name}`);
      const bounds = label.glyphs().bounds;
      expect(label.attrs.visibility).not.toBe('hidden');
      expect(label.label.size).toBeGreaterThanOrEqual(14);
      expect(label.number('x') + bounds.left).toBeGreaterThanOrEqual(left);
      expect(label.number('x') + bounds.right).toBeLessThanOrEqual(left + width);
      expect(label.number('y') + bounds.top).toBeGreaterThanOrEqual(top);
      expect(label.number('y') + bounds.bottom).toBeLessThanOrEqual(top + height);
    }
    const connector = drawing.surface.children.filter(node =>
      ['arrow', 'arrowhead'].includes(node.data.diagramPart)
    );
    expect(connector.length).toBeGreaterThan(0);
    for (const bounds of connector.flatMap(node => vectorBounds(node, false))) {
      expect(bounds.left).toBeGreaterThanOrEqual(left);
      expect(bounds.right).toBeLessThanOrEqual(left + width);
      expect(bounds.top).toBeGreaterThanOrEqual(top);
      expect(bounds.bottom).toBeLessThanOrEqual(top + height);
    }
  }
  expect(origins.size).toBeGreaterThan(1);

  const starts = cues.map((cue, index) => (index === 2 ? cues[1] : cue));
  const timeline = { starts, durationMs: 9000 };
  expect(drawing.checkCameraTimeline(timeline)).toBe(true);
  drawing.seek(0.999, false, { timeline });
  const before = drawing.surface.attrs.viewBox;
  drawing.seek(1, false, { timeline });
  expect(drawing.surface.attrs.viewBox).toBe(before);
  expect(drawing.surface.children.some(node => node.textContent === 'Invia')).toBe(true);
  const distant = cues.map((cue, index) => (index === 4 ? cues[3] : cue));
  expect(drawing.checkCameraTimeline({ ...timeline, starts: distant })).toBe(false);
});

test('fills the available stage and pads a saved nested whiteboard', () => {
  const spec = getBoard();
  spec.nodes[0].shape = 'region';
  spec.nodes[1].parent = 'ada';
  spec.links = [];
  spec.beats = spec.beats.slice(0, 2);
  for (const viewport of [diagramViewports.briefPhone, diagramViewports.wideDesktop]) {
    const placements = layoutWhiteboard(spec, viewport);
    const outer = placements.get('ada');
    const inner = placements.get('bruno');
    if (!outer || !inner) throw new Error('Expected both saved cards');
    expect(inner.at[0] - outer.at[0]).toBeGreaterThanOrEqual(8);
    expect(outer.at[0] + outer.width - inner.at[0] - inner.width).toBeGreaterThanOrEqual(8);
    expect(
      Math.max(outer.width / viewport.width, outer.height / viewport.height)
    ).toBeGreaterThanOrEqual(0.8);
    expect(renderDiagramFrame(spec, viewport, 1, 1).problems).toEqual([]);
  }
});

function expectRoundedCorners(
  node: VectorNode,
  { at: [left, top], width, height }: DiagramPlacement
) {
  const radius = Math.min(12, Math.min(width, height) / 4);
  const parts = vectorPath(node).getParts();
  const sampleDistance = 0.5;
  const hasNearbyInk = (x: number, y: number, tolerance: number) => {
    const distance = (point: { x: number; y: number }) => Math.hypot(point.x - x, point.y - y);
    return parts.some(part => {
      // Arc length from either endpoint bounds how close a sample can get to the target.
      const from = Math.max(0, distance(part.start) - tolerance);
      const to = Math.min(part.length, part.length - distance(part.end) + tolerance);
      for (let offset = from; offset < to; offset += sampleDistance) {
        if (distance(part.getPointAtLength(offset)) <= tolerance) return true;
      }
      return from <= to && distance(part.getPointAtLength(to)) <= tolerance;
    });
  };
  for (const [x, inwardX] of [
    [left, 1],
    [left + width, -1],
  ]) {
    for (const [y, inwardY] of [
      [top, 1],
      [top + height, -1],
    ]) {
      expect(hasNearbyInk(x, y, 2)).toBe(false);
      // Interior samples distinguish a circular corner from a cut-off corner.
      for (const angle of [Math.PI / 8, Math.PI / 4, (3 * Math.PI) / 8]) {
        const arcX = x + inwardX * radius * (1 - Math.cos(angle));
        const arcY = y + inwardY * radius * (1 - Math.sin(angle));
        expect(hasNearbyInk(arcX, arcY, 1)).toBe(true);
      }
    }
  }
}

test('rounds the stroke and fill of a nested whiteboard consistently at every size', () => {
  const spec = getBoard();
  spec.nodes[0].shape = 'region';
  spec.nodes[1].parent = 'ada';
  spec.links = [];
  spec.beats = spec.beats.slice(0, 2);
  for (const viewport of Object.values(diagramViewports)) {
    const placements = layoutWhiteboard(spec, viewport);
    const draw = () => renderDiagramFrame(spec, viewport, 1, 1, undefined, placements);
    const frame = draw();
    expect(frame.problems).toEqual([]);
    expect(frame.surface.children.map(node => node.attrs.d)).toEqual(
      draw().surface.children.map(node => node.attrs.d)
    );
    for (const [id, fill] of [
      ['ada', 'var(--diagram-region-a)'],
      ['bruno', 'var(--diagram-paper)'],
    ]) {
      const placement = placements.get(id);
      const fillIndex = frame.surface.children.findIndex(node => node.attrs.fill === fill);
      const silhouette = frame.surface.children[fillIndex];
      const outline = frame.surface.children[fillIndex + 1];
      if (!placement || !silhouette || outline?.attrs.stroke !== 'var(--diagram-ink)')
        throw new Error(`Expected the fill and stroke for ${id}`);
      expectRoundedCorners(silhouette, placement);
      expectRoundedCorners(outline, placement);
    }
  }
});

test('keeps the labels and relation when an icon cannot be resolved', () => {
  expect(getBoard().nodes.map(({ label, icon }) => [label, icon])).toEqual([
    ['Ada', 'user'],
    ['Bruno', undefined],
  ]);
  expect(getBoard().links).toMatchObject([{ from: 'ada', to: 'bruno' }]);
});

test('lays out legacy point icon cards like cards with only labels', () => {
  const board = getBoard();
  delete board.nodes[1].icon;
  const legacy = structuredClone(board);
  legacy.nodes[1].icon = 'point';
  const plainPlacement = layoutWhiteboard(board, phone).get('bruno');
  const legacyPlacement = layoutWhiteboard(legacy, phone).get('bruno');
  expect(legacyPlacement?.iconSize).toBe(0);
  expect(legacyPlacement?.at).toEqual(plainPlacement?.at);
  expect(legacyPlacement?.width).toBe(plainPlacement?.width);
});

test('fits the actual cards of a saved radial board to the phone stage', () => {
  const spec = getBoard();
  spec.layout = 'radial';
  spec.nodes = ['A', 'B', 'C'].map((label, index) => ({
    id: ['ada', 'bruno', 'third'][index],
    label,
    shape: 'box',
  }));
  spec.links[0].arrow = false;
  spec.beats.splice(2, 0, { kind: 'reveal', target: 'third' });
  expect(renderDiagramFrame(spec, phone, 3, 1).problems).toEqual([]);
});

test('wraps a long connector caption beside a vertical route', () => {
  const spec = getBoard();
  spec.layout = 'column';
  spec.nodes = [
    { id: 'ada', label: 'I', shape: 'box' },
    { id: 'bruno', label: '1', shape: 'box' },
  ];
  spec.links[0].label = 'WWWWWWWW WWWWWWWW';
  const frame = renderDiagramFrame(spec, phone, 2, 1);
  expect(frame.problems).toEqual([]);
  expect(
    [...descendants(frame.surface)].some(node => node.textContent === 'WWWWWWWW\nWWWWWWWW')
  ).toBe(true);
});

test('keeps a saved text-only board and its circle emphasis visible', () => {
  const spec = getBoard();
  spec.nodes = [{ id: 'status', label: 'Upcoming arrangements', shape: 'text' }];
  spec.links = [];
  spec.beats = [
    { kind: 'reveal', target: 'status' },
    { kind: 'emphasis', target: 'status', mark: 'circle' },
  ];
  expect(renderDiagramFrame(spec, phone, 1, 1).problems).toEqual([]);
});

test('keeps room beside a saved single-card callout', () => {
  const spec = getBoard();
  spec.nodes = [{ id: 'status', label: 'Note', shape: 'box' }];
  spec.links = [];
  spec.callouts = [
    { id: 'detail', target: 'status', label: 'Stored lab record', style: 'callout' },
  ];
  spec.beats = [
    { kind: 'reveal', target: 'status' },
    { kind: 'reveal', target: 'detail' },
  ];
  expect(renderDiagramFrame(spec, phone, 1, 1).problems).toEqual([]);
});

test('centers a long saved card that fits within the stage', () => {
  const spec = getBoard();
  spec.nodes = [{ id: 'status', label: 'WWWWWWWWWWWWWWWWWi', shape: 'box' }];
  spec.links = [];
  spec.beats = [{ kind: 'reveal', target: 'status' }];
  expect(renderDiagramFrame(spec, phone, 0, 1).problems).toEqual([]);
});

test('rejects an ungrounded label including case-sensitive paths', () => {
  const altered = structuredClone(draft);
  altered.spec.nodes[0].label = cite('/Prova', '/prova');
  expect(planDiagram(altered, { ...source, section: `${narration} Apri /prova.` })).toBeUndefined();
});

test('does not treat an excerpt cut inside an identifier as its complete value', () => {
  const section = 'Indirizzo 10.0.0.7.';
  expect(citeDiagramText('10.0.0', cite('10.0.0'), { section, narration })).toBe(false);
  expect(citeDiagramText('10.0.0.7', cite('10.0.0.7'), { section, narration })).toBe(true);
});

test('rejects endpoints that are only co-located in unrelated clauses', () => {
  const unrelated = 'Ada invia un modulo a Carla. Gianni invia un modulo a Bruno.';
  const altered = structuredClone(draft);
  altered.spec.links[0].evidence = evidence('invia un modulo a', unrelated);
  expect(
    planDiagram(altered, { ...source, section: `${source.section} ${unrelated}` })
  ).toBeUndefined();
  const sharedSentence = 'Ada invia un modulo a Carla, mentre Gianni invia un modulo a Bruno.';
  altered.spec.links[0].evidence = evidence('invia un modulo a', sharedSentence);
  expect(
    planDiagram(altered, { ...source, section: `${source.section} ${sharedSentence}` })
  ).toBeUndefined();
  const coordinated = 'Ada invia Carla e Dario invia Bruno.';
  altered.spec.links[0].evidence = evidence('invia Carla e Dario invia', coordinated);
  expect(
    planDiagram(altered, { ...source, section: `${source.section} ${coordinated}` })
  ).toBeUndefined();
});

test('rejects unrelated endpoints while accepting a single explicitly paired table row', () => {
  const header = '| Nome | Costo |\n| --- | --- |';
  const first = '| Ada | 5 euro |';
  const second = '| Bruno | 10 euro |';
  const tableSource = {
    section: [source.section, header, first, second].join('\n'),
    narration: narration.replace('Bruno attende.', 'Bruno attende prima della consegna.'),
  };
  const proof = (quote: string) => ({
    source: 'section' as const,
    form: 'row' as const,
    quote,
    relation: 'Costo',
  });
  const withNote = (value: string, evidenceQuote: string): DiagramDraft => ({
    spec: {
      ...draft.spec,
      callouts: [
        {
          id: 'cost',
          target: 'ada',
          style: 'number',
          label: cite(value),
          evidence: proof(evidenceQuote),
        },
      ],
      beats: [
        ...draft.spec.beats.slice(0, 2),
        { kind: 'reveal', target: 'cost' },
        draft.spec.beats[2],
      ],
    },
    cues: [
      draft.cues[0],
      { anchor: 'Bruno attende' },
      { anchor: 'prima della consegna.' },
      draft.cues[2],
    ],
  });
  expect(planDiagram(withNote('5 euro', first), tableSource)).toBeDefined();
  expect(planDiagram(withNote('10 euro', [first, second].join('\n')), tableSource)).toBeUndefined();
  expect(planDiagram(withNote('10 euro', second), tableSource)).toBeUndefined();
});

test('requires evidence connecting a specific child and its region', () => {
  const section = `${narration} Ada opera nel Gruppo. Bruno opera fuori.`;
  const withRegion: DiagramDraft = {
    spec: {
      ...draft.spec,
      nodes: [
        { id: 'group', label: cite('Gruppo'), shape: 'region' },
        {
          ...draft.spec.nodes[0],
          parent: 'group',
          membership: evidence('opera nel', 'Ada opera nel Gruppo.'),
        },
        draft.spec.nodes[1],
      ],
      beats: [{ kind: 'reveal', target: 'group' }, ...draft.spec.beats],
    },
    cues: [{ anchor: 'Consegna.' }, ...draft.cues],
  };
  expect(planDiagram(withRegion, { ...source, section })).toBeDefined();
  withRegion.spec.nodes[1].membership = evidence(
    'opera nel',
    'Ada opera nel Gruppo. Bruno opera fuori.'
  );
  expect(planDiagram(withRegion, { ...source, section })).toBeUndefined();
});

test('rejects an identical spoken label independently of icon shape', () => {
  const spec = getBoard();
  spec.nodes[1].label = 'ada';
  spec.nodes[1].icon = 'building';
  expect(isPlayableDiagram(spec)).toBe(false);
  expect(renderDiagramFrame(spec, phone, 2, 1).surface.attrs['aria-label']).toContain('ada');
  expect(
    findGeometryProblems({
      geometryStudio: { id: 'diagram', spec },
      narration,
      studioCues: draft.cues,
      autoplay: true,
    })
  ).toEqual(['Invalid diagram references or beats.']);
});

test('adds one new semantic element at a cue and restores earlier states on seek', () => {
  const drawing = buildDiagram(getBoard(), phone, [500, 1_000, 1_500], 2000);
  const text = () =>
    [...descendants(drawing.surface)].filter(node => node.label).map(node => node.textContent);
  expect(text()).toEqual([]);
  drawing.seek(0.5, true);
  expect(text()).toEqual(['Ada']);
  drawing.seek(1.5, true);
  expect(text()).toEqual(['Ada', 'Bruno']);
  expect(drawing.surface.attrs['aria-label']).toContain('Ada → Bruno');
  drawing.seek(0.9);
  expect(text()).toEqual(['Ada']);
  expect(drawing.surface.attrs['aria-label']).not.toContain('Bruno');
});

test('replaces a sourced state without moving the other labels', () => {
  const transition = 'Ada diventa Adriana.';
  const extended = `${narration} ${transition}`;
  const change: DiagramDraft = {
    spec: {
      ...draft.spec,
      beats: [
        ...draft.spec.beats,
        {
          kind: 'replace',
          target: 'ada',
          label: cite('Adriana'),
          evidence: evidence('diventa', transition),
        },
      ],
    },
    cues: [...draft.cues, { anchor: transition }],
  };
  const planned = planDiagram(change, { section: extended, narration: extended });
  if (!planned) throw new Error('Expected a sourced state change');
  const spec = planned.geometryStudio.spec;
  const label = (index: number, name: string) =>
    [...descendants(renderDiagramFrame(spec, phone, index, 1).surface)].find(
      node => node.label && node.textContent === name
    );
  expect(label(2, 'Ada')).toBeDefined();
  expect(label(3, 'Ada')).toBeUndefined();
  expect(label(3, 'Adriana')).toBeDefined();
  expect(label(3, 'Bruno')?.attrs).toEqual(label(2, 'Bruno')?.attrs);
});

test('rejects a connector revealed before its endpoints', () => {
  const spec = getBoard();
  spec.beats.reverse();
  expect(isPlayableDiagram(spec)).toBe(false);
  expect(buildDiagram(spec, phone, [0, 500, 1_000], 2000).checks).toContain('label-association');
});

test('uses the same card positions with and without loaded Tabler glyphs', () => {
  const board = getBoard();
  const icons = { user: [['path', { d: 'M 1 3 L 4 8' }]] } as const;
  const loaded = renderDiagramFrame(board, phone, 2, 1, icons);
  const blank = renderDiagramFrame(board, phone, 2, 1);
  const coords = (frame: typeof loaded) =>
    [...descendants(frame.surface)]
      .filter(node => node.label)
      .map(node => [node.textContent, node.attrs.x, node.attrs.y]);
  expect(coords(loaded)).toEqual(coords(blank));
  expect(loaded.problems).toEqual(blank.problems);
  expect([...descendants(loaded.surface)].some(node => node.attrs.d === icons.user[0][1].d)).toBe(
    true
  );
});

for (const layout of ['row', 'grid', 'two-sides', 'column', 'nested', 'radial'] as const) {
  test(`keeps a short labelled connector visible with ${layout} arrangement`, () => {
    const spec = { ...getBoard(), layout } satisfies DiagramSpec;
    const checks = diagramViewportChecks(spec);
    expect(Object.entries(checks).filter(([, problems]) => problems.length)).toEqual([]);
  });
}

test.each([
  'circle',
  'underline',
  'cross-out',
  'highlight',
] as const)('paints the %s mark on its own target', mark => {
  const spec = getBoard();
  spec.beats.push({ kind: 'emphasis', target: 'ada', mark });
  const frame = renderDiagramFrame(spec, phone, 3, 1);
  const part = mark === 'circle' || mark === 'underline' ? 'focus' : mark;
  expect([...descendants(frame.surface)].some(node => node.data.diagramPart === part)).toBe(true);
  expect(frame.problems).toEqual([]);
});

function timingScene(paused: string, anchors: string[], durationMs?: number) {
  const spec = getBoard();
  return {
    type: 'geometry',
    title: spec.title,
    body: '',
    groups: [],
    items: [],
    note: '',
    quote: '',
    geometryStudio: { id: 'diagram', spec },
    autoplay: true,
    narration: paused,
    studioCues: anchors.map(anchor => ({ anchor })),
    durationMs,
  } as const;
}

test('keeps the estimated opening and later reveals close to their recorded onsets', () => {
  // Sample 12: 77 words, with the three references at word offsets 4, 52 and 61.
  const narration = `${'pausa '.repeat(4)}Prima. ${'pausa '.repeat(47)}Seconda. ${'pausa '.repeat(8)}Terza. ${'pausa '.repeat(15)}`;
  const scene = timingScene(narration, ['Prima.', 'Seconda.', 'Terza.']);
  const [first, second, third] = studioReaderCues(scene);
  expect(first).toBe(2240);
  expect(Math.abs(second - 21645)).toBeLessThan(1500);
  expect(Math.abs(third - 25340)).toBeLessThan(1500);
  expect(Math.abs(automaticDuration(scene) - 31625)).toBeLessThan(1500);
});

test.each([
  { wordsBefore: 10, problems: [] },
  { wordsBefore: 11, problems: ['dead-stage'] },
])('checks the estimated title-only lead-in before a whiteboard cue after $wordsBefore words', ({
  wordsBefore,
  problems,
}) => {
  const text = `${'pausa '.repeat(wordsBefore)}Prima. Seconda. Terza.`;
  expect(
    checkAlgorithmGeometry(timingScene(text, ['Prima.', 'Seconda.', 'Terza.']), phone)
  ).toEqual(problems);
});

test('keeps a complete diagram during long explanations between and after cues', () => {
  const text = `Prima.${' pausa'.repeat(25)} Seconda. Terza.${' una parola che continua'.repeat(8)}`;
  expect(
    checkAlgorithmGeometry(timingScene(text, ['Prima.', 'Seconda.', 'Terza.'], 20_000), phone)
  ).toEqual([]);
});

test('accepts timely cues and a short settling interval', () => {
  expect(
    checkAlgorithmGeometry(
      timingScene('Prima. Seconda. Terza.', ['Prima.', 'Seconda.', 'Terza.'], 1_000),
      phone
    )
  ).toEqual([]);
});

test('leaves the connector caption without an anchor when its route is empty', () => {
  expect(whiteboard.midpointArea([])).toBeUndefined();
});

test('anchors a connector caption at the midpoint of the longest segment', () => {
  expect(
    whiteboard.midpointArea([
      [0, 0],
      [2, 0],
      [2, 8],
    ])
  ).toEqual({
    left: 2,
    top: 4,
    right: 2,
    bottom: 4,
  });
});

test.each([
  'out',
  'in',
])('draws the saved fan-%s clear of the other box, with captions by their arrows', direction => {
  const nodes = [
    { id: 'rewards', label: 'Togli i premi', shape: 'box', icon: 'award-off' },
    { id: 'task', label: 'Compito invariato', shape: 'box', icon: 'subtask' },
    { id: 'rules', label: 'Regole cambiate', shape: 'box', icon: 'transform' },
  ] satisfies WhiteboardSpec['nodes'];
  const links = [
    { id: 'layer', from: 'rewards', to: 'task', label: 'Strato aggiunto', arrow: true },
    { id: 'system', from: 'rewards', to: 'rules', label: 'Esamina il sistema', arrow: true },
  ].map(link => (direction === 'out' ? link : { ...link, from: link.to, to: link.from }));
  const spec: WhiteboardSpec = {
    kind: 'whiteboard',
    title: 'La prova di sottrazione',
    layout: 'row',
    nodes,
    links,
    callouts: [],
    beats: [...nodes, ...links].map(({ id }) => ({ kind: 'reveal', target: id })),
  };
  for (const viewport of Object.values(diagramViewports)) {
    const placements = layoutWhiteboard(spec, viewport);
    const frame = renderDiagramFrame(spec, viewport, spec.beats.length - 1, 1);
    const arrows = frame.surface.children.filter(node => node.data.diagramPart === 'arrow');
    const arrowheads = frame.surface.children.filter(node => node.data.diagramPart === 'arrowhead');
    expect(arrows).toHaveLength(2);
    expect(arrowheads).toHaveLength(2);
    const tips = arrowheads.map(head => vectorPath(head).getParts()[0]?.end);
    if (direction === 'in') expect(tips[0]?.y).not.toBe(tips[1]?.y);
    const samples = arrows.map((arrow, index) =>
      [arrow, arrowheads[index]]
        .flatMap(node => vectorPath(node).getParts())
        .flatMap(part =>
          Array.from({ length: Math.ceil(part.length) + 1 }, (_, step) =>
            part.getPointAtLength(Math.min(step, part.length))
          )
        )
    );
    for (const [index, link] of links.entries()) {
      const bystander = nodes.find(node => node.id !== link.from && node.id !== link.to);
      const box = bystander && placements.get(bystander.id);
      const target = placements.get(link.to);
      const caption = frame.surface.children.find(
        node => node.textContent.replaceAll('\n', ' ') === link.label
      );
      if (!box || !target || !caption) throw new Error('Expected both boxes and the arrow caption');
      const [left, top] = box.at;
      expect(
        samples[index].some(
          ({ x, y }) => x > left && x < left + box.width && y > top && y < top + box.height
        )
      ).toBe(false);
      const [targetX, targetY] = target.at;
      const tip = tips[index];
      if (!tip) throw new Error('Expected the arrow to reach its target');
      expect(tip.x).toBeCloseTo(targetX, 0);
      expect(tip.y).toBeGreaterThan(targetY);
      expect(tip.y).toBeLessThan(targetY + target.height);
      const { left: captionLeft, top: captionTop, right, bottom } = caption.glyphs().bounds;
      const distance = (points: (typeof samples)[number]) =>
        Math.min(
          ...points.map(({ x, y }) =>
            Math.hypot(
              Math.max(0, caption.number('x') + captionLeft - x, x - caption.number('x') - right),
              Math.max(0, caption.number('y') + captionTop - y, y - caption.number('y') - bottom)
            )
          )
        );
      expect(distance(samples[index])).toBeLessThan(distance(samples[1 - index]));
    }
    const task = placements.get('task');
    const rules = placements.get('rules');
    if (!task || !rules) throw new Error('Expected both branches');
    expect(task.at[1] + task.height).toBeLessThan(rules.at[1]);
    expect(frame.problems).toEqual([]);
  }
});

test('stacks two paths into the same box even when one path has an extra step', () => {
  const spec = getBoard();
  spec.nodes.push(
    { id: 'carla', label: 'Carla', shape: 'box' },
    { id: 'dario', label: 'Dario', shape: 'box' }
  );
  spec.links.push(
    { id: 'review', from: 'carla', to: 'dario', arrow: true },
    { id: 'approval', from: 'dario', to: 'bruno', arrow: true }
  );
  spec.beats = [...spec.nodes, ...spec.links].map(({ id }) => ({ kind: 'reveal', target: id }));
  for (const viewport of Object.values(diagramViewports)) {
    const frame = renderDiagramFrame(spec, viewport, spec.beats.length - 1, 1);
    expect(frame.problems).toEqual([]);
    expect(frame.surface.children.filter(node => node.data.diagramPart === 'arrow')).toHaveLength(
      3
    );
    const placements = layoutWhiteboard(spec, viewport);
    const ada = placements.get('ada');
    const dario = placements.get('dario');
    const bruno = placements.get('bruno');
    if (!ada || !dario || !bruno) throw new Error('Expected the two branches and their target');
    expect(ada.at[1] + ada.height).toBeLessThan(dario.at[1]);
    expect(Math.max(ada.at[0] + ada.width, dario.at[0] + dario.width)).toBeLessThan(bruno.at[0]);
  }
});

test('draws a fork with an extra connection between its branches', () => {
  const spec = getBoard();
  spec.nodes.push({ id: 'carla', label: 'Carla', shape: 'box' });
  spec.links.push(
    { id: 'branch', from: 'ada', to: 'carla', arrow: true },
    { id: 'followup', from: 'bruno', to: 'carla', arrow: true }
  );
  spec.beats = [...spec.nodes, ...spec.links].map(({ id }) => ({ kind: 'reveal', target: id }));
  for (const viewport of Object.values(diagramViewports)) {
    const frame = renderDiagramFrame(spec, viewport, spec.beats.length - 1, 1);
    expect(frame.problems).toEqual([]);
    expect(frame.surface.children.filter(node => node.data.diagramPart === 'arrow')).toHaveLength(
      3
    );
    const placements = layoutWhiteboard(spec, viewport);
    expect(placements.get('bruno')?.at[1]).not.toBe(placements.get('carla')?.at[1]);
  }
});

test('keeps both captions readable when a second connection is revealed between the same boxes', () => {
  const spec = getBoard();
  spec.links[0].label = 'Delivery';
  spec.links.push({ ...spec.links[0], id: 'later', label: 'Review' });
  spec.beats.push({ kind: 'reveal', target: 'later' });
  const early = renderDiagramFrame(spec, phone, spec.beats.length - 2, 1);
  expect(early.surface.children.some(node => node.textContent === 'Delivery')).toBe(true);
  expect(early.problems).toEqual([]);
  const late = renderDiagramFrame(spec, phone, spec.beats.length - 1, 1);
  expect(late.problems).toEqual([]);
  expect(
    late.surface.children.filter(node => ['Delivery', 'Review'].includes(node.textContent))
  ).toHaveLength(2);
});

test('aligns groups in adjacent rows by the links between their children', () => {
  const regions = ['source-a', 'source-b', 'target-b', 'target-a'];
  const spec: WhiteboardSpec = {
    kind: 'whiteboard',
    title: 'Two transfers',
    layout: 'grid',
    nodes: regions.flatMap(id => [
      { id, label: id, shape: 'region' },
      { id: `${id}-child`, label: `${id} child`, shape: 'box', parent: id },
    ]),
    links: ['a', 'b'].map(id => ({
      id: `transfer-${id}`,
      from: `source-${id}-child`,
      to: `target-${id}-child`,
      arrow: true,
    })),
    callouts: [],
    beats: [],
  };
  spec.beats = [...spec.nodes, ...spec.links].map(({ id }) => ({ kind: 'reveal', target: id }));
  const frame = renderDiagramFrame(spec, diagramViewports.wideDesktop, spec.beats.length - 1, 1);
  expect(frame.problems).toEqual([]);
  expect(frame.surface.children.filter(node => node.data.diagramPart === 'arrow')).toHaveLength(2);
  expect(frame.crossings).toBe(0);
});

test('preserves row order when the other link skips a row', () => {
  const spec: WhiteboardSpec = {
    kind: 'whiteboard',
    title: 'Three rows',
    layout: 'two-sides',
    nodes: ['Alpha', 'B', 'Gamma', 'Delta Long', 'Epsilon', 'Zeta Long'].map(label => ({
      id: label[0].toLowerCase(),
      label,
      shape: 'box',
    })),
    links: [
      { id: 'to-first', from: 'd', to: 'a', arrow: true },
      { id: 'across-rows', from: 'b', to: 'e', arrow: true },
      { id: 'middle-row', from: 'g', to: 'd', arrow: true },
    ],
    callouts: [],
    beats: [],
  };
  spec.beats = [...spec.nodes, ...spec.links].map(({ id }) => ({ kind: 'reveal', target: id }));
  const placements = layoutWhiteboard(spec, { width: 320, height: 176 });
  const first = placements.get('a');
  const second = placements.get('b');
  if (!first || !second) throw new Error('Expected both boxes in the first row');
  expect(first.at[0]).toBeLessThan(second.at[0]);
});

test('keeps an arrow in place when a link listed before it is revealed later', () => {
  const spec = getBoard();
  spec.links.push({ id: 'return', from: 'bruno', to: 'ada', arrow: true });
  spec.beats.splice(2, 0, { kind: 'reveal', target: 'return' });
  const viewport = diagramViewports.wideDesktop;
  const getTip = (index: number) => {
    const frame = renderDiagramFrame(spec, viewport, index, 1);
    expect(frame.problems).toEqual([]);
    const head = frame.surface.children
      .filter(node => node.data.diagramPart === 'arrowhead')
      .at(-1);
    if (!head) throw new Error('Expected the return arrow');
    return vectorPath(head).getParts()[0]?.end;
  };
  expect(getTip(2)).toEqual(getTip(3));
});

test('keeps the only available slot for a second caption on a narrow board', () => {
  const caption = 'Pass';
  const { bounds } = studioTextShape(caption, 'diagram-label', 'middle');
  const gap = MIN_TEXT_GAP_PX;
  const corridorHalf = (bounds.right - bounds.left + gap + 20) / 2;
  const captionHeight = bounds.bottom - bounds.top + gap;
  const firstShaft = 90;
  const secondShaft = firstShaft + 9.5 + captionHeight;
  const viewport = { width: 300, height: secondShaft + 3 + captionHeight };
  const leftEnd = 150 - corridorHalf;
  const rightStart = 150 + corridorHalf;
  const spec: WhiteboardSpec = {
    kind: 'whiteboard',
    title: 'Two captions',
    layout: 'grid',
    nodes: [
      { id: 'first-source', label: 'A', shape: 'box' },
      { id: 'first-target', label: 'B', shape: 'box' },
      { id: 'second-source', label: 'C', shape: 'box' },
      { id: 'second-target', label: 'D', shape: 'box' },
      { id: 'blocker', label: 'E', shape: 'text' },
      { id: 'margin', label: 'F', shape: 'text' },
    ],
    links: ['first', 'second'].map(id => ({
      id,
      from: `${id}-source`,
      to: `${id}-target`,
      label: caption,
      arrow: true,
    })),
    callouts: [],
    beats: [],
  };
  spec.beats = [...spec.nodes, ...spec.links].map(({ id }) => ({ kind: 'reveal', target: id }));
  const positions = [
    { at: [32, firstShaft - 14], width: leftEnd - 32, height: 28 },
    { at: [rightStart, firstShaft - 14], width: 292 - rightStart, height: 28 },
    { at: [8, secondShaft - 14], width: leftEnd - 8, height: 28 },
    { at: [rightStart, secondShaft - 14], width: 292 - rightStart, height: 28 },
    { at: [leftEnd, 59], width: rightStart - leftEnd, height: 27 },
    { at: [8, 60], width: 20, height: 27 },
  ] satisfies Pick<DiagramPlacement, 'at' | 'width' | 'height'>[];
  const placements = new Map(
    spec.nodes.map((node, index) => {
      const position = positions[index];
      return [
        node.id,
        {
          ...position,
          node,
          labels: new Map(),
          headingHeight: position.height,
          children: [],
          scale: 1,
          iconSize: 0,
        },
      ];
    })
  );
  const frame = renderDiagramFrame(spec, viewport, spec.beats.length - 1, 1, {}, placements);
  expect(frame.problems).toEqual([]);
  expect(frame.surface.children.filter(node => node.textContent === caption)).toHaveLength(2);
});

test('draws a connector across its group border while keeping the caption clear', () => {
  const spec = getBoard();
  spec.nodes[0].parent = 'office';
  spec.nodes.unshift({ id: 'office', label: 'Office', shape: 'region' });
  spec.beats.unshift({ kind: 'reveal', target: 'office' });
  spec.links[0].label = 'Transfer';
  const viewport = { width: 272, height: 160 };
  const placements = layoutWhiteboard(spec, viewport);
  for (const [id, at, width, height, headingHeight] of [
    ['office', [16, 24], 112, 96, 40],
    ['ada', [40, 64], 80, 40, 40],
    ['bruno', [168, 64], 80, 40, 40],
  ] as const) {
    const placement = placements.get(id);
    if (!placement) throw new Error(`Expected the ${id} box`);
    Object.assign(placement, { at, width, height, headingHeight, scale: 1, iconSize: 0 });
  }
  const frame = renderDiagramFrame(spec, viewport, spec.beats.length - 1, 1, {}, placements);
  expect(frame.problems).toEqual([]);
  const arrow = frame.surface.children.find(node => node.data.diagramPart === 'arrow');
  const caption = frame.surface.children.find(node => node.textContent === 'Transfer');
  if (!arrow || !caption) throw new Error('Expected the cross-group connector and its caption');
  const arrowX = vectorPath(arrow)
    .getParts()
    .flatMap(part => [part.start.x, part.end.x]);
  expect(Math.min(...arrowX)).toBeLessThan(128);
  expect(Math.max(...arrowX)).toBeGreaterThan(128);
  const { left, right, top, bottom } = caption.glyphs().bounds;
  expect(
    caption.number('x') + left >= 128 ||
      caption.number('x') + right <= 16 ||
      caption.number('y') + top >= 120 ||
      caption.number('y') + bottom <= 24
  ).toBe(true);
});

test('keeps an internal arrow caption clear of the shared region outline', () => {
  const spec = getBoard();
  spec.nodes = [
    { id: 'cluster', label: 'Cluster', shape: 'region' },
    { id: 'origin', label: 'Origine', shape: 'box', parent: 'cluster' },
    { id: 'other', label: 'Altro nodo', shape: 'box', parent: 'cluster' },
    { id: 'view', label: 'Vista app', shape: 'box' },
  ];
  spec.links = [
    { id: 'migration', from: 'origin', to: 'other', arrow: true, label: 'Processo' },
    { id: 'logical', from: 'view', to: 'cluster', arrow: false, label: 'Una macchina' },
  ];
  spec.beats = [...spec.nodes, ...spec.links].map(({ id }) => ({ kind: 'reveal', target: id }));
  const viewport = { width: 350, height: 178 };
  const placements = layoutWhiteboard(spec, viewport);
  const frame = renderDiagramFrame(spec, viewport, spec.beats.length - 1, 1, {}, placements);
  expect(frame.problems).toEqual([]);
  const region = placements.get('cluster');
  const caption = frame.surface.children.find(node => node.textContent === 'Processo');
  if (!region || !caption) throw new Error('Expected the cluster region and its arrow caption');
  const { top, bottom } = caption.glyphs().bounds;
  const regionBottom = region.at[1] + region.height;
  expect(
    Math.max(caption.number('y') + top - regionBottom, regionBottom - caption.number('y') - bottom)
  ).toBeGreaterThan(0);
});

test('gives a migration caption room beside the nested source region at desktop size', () => {
  const spec = getBoard();
  spec.layout = 'grid';
  spec.nodes = [
    { id: 'cluster', label: 'Cluster', shape: 'region', icon: 'topology-complex' },
    { id: 'origin', label: 'Nodo di origine', shape: 'region', parent: 'cluster', icon: 'server' },
    {
      id: 'process',
      label: 'Applicazione / processo',
      shape: 'box',
      parent: 'origin',
      icon: 'app-window',
    },
    { id: 'destination', label: 'Altro nodo', shape: 'box', parent: 'cluster', icon: 'server-2' },
    { id: 'view', label: 'Una macchina sola', shape: 'box' },
  ];
  spec.links = [
    { id: 'migration', from: 'process', to: 'destination', arrow: true, label: 'Migrazione' },
    { id: 'logical', from: 'cluster', to: 'view', arrow: false, label: "Vista dall'app" },
  ];
  spec.beats = [...spec.nodes, ...spec.links].map(({ id }) => ({ kind: 'reveal', target: id }));
  const viewport = diagramViewports.desktopInline;
  const placements = layoutWhiteboard(spec, viewport);
  const frame = renderDiagramFrame(spec, viewport, spec.beats.length - 1, 1, {}, placements);
  expect(frame.problems).toEqual([]);
  const origin = placements.get('origin');
  const caption = frame.surface.children.find(node => node.textContent === 'Migrazione');
  if (!origin || !caption) throw new Error('Expected the source region and caption');
  const [left, top] = origin.at;
  const region = { left, top, right: left + origin.width, bottom: top + origin.height };
  const [ink] = vectorBounds(caption, false);
  const inset = MIN_TEXT_GAP_PX / 2;
  const chip = {
    left: ink.left - inset,
    top: ink.top - inset,
    right: ink.right + inset,
    bottom: ink.bottom + inset,
  };
  expect(boxDistance(chip, region)).toBeGreaterThanOrEqual(MIN_TEXT_GAP_PX);
});

test('keeps a forked board readable when its saved column fits and fork columns do not', () => {
  const spec = getBoard();
  spec.layout = 'column';
  spec.nodes = [
    { id: 'plan', label: 'Produktionsplanung', shape: 'box' },
    { id: 'store', label: 'Lagerbestandsführung', shape: 'box' },
    { id: 'deliver', label: 'Auslieferungsplanung', shape: 'box' },
  ];
  spec.links = [
    { id: 'reserve', from: 'plan', to: 'store', arrow: true },
    { id: 'ship', from: 'plan', to: 'deliver', arrow: true },
  ];
  spec.beats = [...spec.nodes, ...spec.links].map(({ id }) => ({ kind: 'reveal', target: id }));
  const viewport = { width: 250, height: 525 };
  const cues = spec.beats.map((_, index) => index * 1000);
  const board = buildDiagram(spec, viewport, cues);
  expect(board.checks).toEqual([]);
  board.seek(spec.beats.length, true);
  expect(board.surface.children.filter(node => node.data.diagramPart === 'arrow')).toHaveLength(2);
});

test('preserves a checked cross-group route when the widest stage cannot pack it directly', () => {
  const spec = getBoard();
  spec.layout = 'grid';
  spec.nodes = [
    { id: 't1', label: 'Source workstation', shape: 'region' },
    { id: 'a1', label: 'Request app', shape: 'box', parent: 't1' },
    { id: 't2', label: 'Target workstation', shape: 'region' },
    { id: 'a2', label: 'Response app', shape: 'box', parent: 't2' },
    { id: 'intermedi', label: 'Network transport layer', shape: 'region' },
    { id: 'switch', label: 'Switch · forwards L2', shape: 'box', parent: 'intermedi' },
    { id: 'router', label: 'Router · forwards L3', shape: 'box', parent: 'intermedi' },
    { id: 'ingresso', label: 'Incoming packet connection', shape: 'box' },
    { id: 'uscita', label: 'Outgoing packet connection', shape: 'box' },
  ];
  spec.links = [
    { id: 'edge_4', from: 'a1', to: 'a2', arrow: false, label: 'Application protocols' },
    { id: 'edge_5', from: 't1', to: 'intermedi', arrow: true },
    { id: 'edge_6', from: 'intermedi', to: 't2', arrow: true },
    { id: 'edge_7', from: 'ingresso', to: 'router', arrow: true, label: 'Ends at' },
    { id: 'edge_8', from: 'router', to: 'uscita', arrow: true, label: 'Relays the packet' },
  ];
  spec.beats = [
    'a1',
    'a2',
    'edge_4',
    't1',
    't2',
    'intermedi',
    'edge_5',
    'edge_6',
    'switch',
    'router',
    'ingresso',
    'edge_7',
    'uscita',
    'edge_8',
  ].map(target => ({ kind: 'reveal', target }));
  const viewport = diagramViewports.desktopWide;
  const cues = spec.beats.map((_, index) => index * 1000);
  const drawing = buildDiagram(spec, viewport, cues);
  expect(drawing.checks).toEqual([]);
  drawing.seek(spec.beats.length, true);
  expect(drawing.surface.children.some(node => node.textContent === 'Relays the packet')).toBe(
    true
  );

  const [left, top, width, height] = String(drawing.surface.attrs.viewBox).split(' ').map(Number);
  expect(width).toBeLessThanOrEqual(viewport.width);
  expect(height).toBeLessThanOrEqual(viewport.height);
  for (const { left: x, right, top: y, bottom } of drawing.surface.children.flatMap(node =>
    vectorBounds(node, false)
  )) {
    expect(x).toBeGreaterThanOrEqual(left);
    expect(right).toBeLessThanOrEqual(left + width);
    expect(y).toBeGreaterThanOrEqual(top);
    expect(bottom).toBeLessThanOrEqual(top + height);
  }
});

test('reuses the checked overview when a whiteboard cannot fit two wide reader sizes', () => {
  const spec = getBoard();
  spec.nodes[0].label = 'W'.repeat(48);
  const cues = spec.beats.map((_, index) => index * 1000);
  const inspect = diagramInspector(spec, cues, { allowCamera: true });
  const render = vi.spyOn(whiteboard, 'renderWhiteboardFrame');
  try {
    expect(inspect(diagramViewports.desktopInline).presentation).toBe('catalog');
    expect(inspect(diagramViewports.desktop).presentation).toBe('catalog');
    const widestReferenceFrames = render.mock.calls.filter(
      ([, canvas, , progress]) => canvas === diagramViewports.desktopWide && progress === 1
    );
    expect(widestReferenceFrames).toHaveLength(spec.beats.length);
  } finally {
    render.mockRestore();
  }
});

test('reports an intersection only after both crossing arrows appear', () => {
  const spec = getBoard();
  spec.nodes.push(
    { id: 'carla', label: 'Carla', shape: 'box' },
    { id: 'dario', label: 'Dario', shape: 'box' }
  );
  spec.links.push({ id: 'review', from: 'carla', to: 'dario', arrow: true });
  spec.beats = [...spec.nodes, ...spec.links].map(({ id }) => ({ kind: 'reveal', target: id }));
  const viewport = diagramViewports.briefDesktop;
  const placements = layoutWhiteboard(spec, viewport);
  for (const [id, at] of [
    ['ada', [25, 30]],
    ['bruno', [235, 130]],
    ['carla', [25, 130]],
    ['dario', [235, 30]],
  ] as const) {
    const box = placements.get(id);
    if (!box) throw new Error('Expected each endpoint');
    Object.assign(box, { at, width: 75, height: 40, headingHeight: 40, scale: 1, iconSize: 0 });
  }
  const early = renderDiagramFrame(spec, viewport, 4, 1, {}, placements);
  const late = renderDiagramFrame(spec, viewport, 5, 1, {}, placements);
  expect(early.crossings).toBe(0);
  expect(late.crossings).toBe(1);
});

test('separates parallel arrows between the same boxes', () => {
  const from = { left: 12, top: 20, right: 52, bottom: 60 };
  const to = { left: 112, top: 20, right: 152, bottom: 60 };
  const options = {
    stage: { left: 0, top: 0, right: 164, bottom: 80 },
    obstacles: [],
    arrow: true,
    allowOrthogonalDetour: true,
  };
  const first = connectorRoute(from, to, { ...options, existing: [] });
  if (!first) throw new Error('Expected the first arrow');
  const second = connectorRoute(from, to, { ...options, existing: [first] });
  expect(second).toEqual([
    [from.right, expect.any(Number)],
    [to.left, expect.any(Number)],
  ]);
  expect(second?.[0][1]).toBe(second?.[1][1]);
  expect(second?.[1]).not.toEqual(first[1]);
});

test('separates incoming arrowheads without crossing their wings', () => {
  const target = { left: 230, top: 50, right: 290, bottom: 90 };
  const options = {
    stage: { left: 0, top: 0, right: 320, bottom: 140 },
    obstacles: [],
    arrow: true,
    allowOrthogonalDetour: true,
  };
  const first = connectorRoute({ left: 20, top: 14, right: 80, bottom: 46 }, target, {
    ...options,
    existing: [],
  });
  if (!first) throw new Error('Expected the first arrow');
  const head = connectorArrowhead(first);
  const second = connectorRoute({ left: 20, top: 50, right: 80, bottom: 90 }, target, {
    ...options,
    existing: [first],
    existingArrowheads: [head],
  });
  if (!second) throw new Error('Expected the second arrow');
  expect(second.at(-1)).not.toEqual(first.at(-1));
  expect(countRouteCrossings([head, connectorArrowhead(second)])).toBe(0);
});

test('takes a free corridor when shifting a shared approach would cross another arrow', () => {
  const firstBox = { left: 150, top: 60, right: 180, bottom: 90 };
  const secondBox = { left: 210, top: 20, right: 240, bottom: 50 };
  const target = { left: 10, top: 140, right: 40, bottom: 170 };
  const blocker = { left: 110, top: 100, right: 140, bottom: 130 };
  const options = {
    stage: { left: 0, top: 0, right: 320, bottom: 185 },
    arrow: true,
    allowOrthogonalDetour: true,
  };
  const first = connectorRoute(firstBox, target, {
    ...options,
    obstacles: [secondBox, blocker],
    existing: [],
  });
  if (!first) throw new Error('Expected the first arrow');
  const second = connectorRoute(secondBox, target, {
    ...options,
    obstacles: [firstBox, blocker],
    existing: [first],
    existingArrowheads: [connectorArrowhead(first)],
  });
  if (!second) throw new Error('Expected the second arrow');
  expect(second.at(-1)).not.toEqual(first.at(-1));
  expect(countRouteCrossings([first, second])).toBe(0);
  expect([firstBox, blocker].some(box => routeTouchesBox(second, box, 0))).toBe(false);
});

test('routes around a box that is only in the way of the arrowhead', () => {
  const from = { left: 10, top: 40, right: 40, bottom: 60 };
  const to = { left: 130, top: 40, right: 160, bottom: 60 };
  const blocker = { left: 123, top: 54, right: 125, bottom: 56 };
  const stage = { left: 0, top: 0, right: 180, bottom: 100 };
  const straight = connectorRoute(from, to, { stage, obstacles: [], existing: [], arrow: true });
  if (!straight) throw new Error('Expected an unobstructed route');
  expect(routeTouchesBox(straight, blocker, 2)).toBe(false);
  expect(routeTouchesBox(connectorArrowhead(straight), blocker, 2)).toBe(true);
  const detour = connectorRoute(from, to, {
    stage,
    obstacles: [blocker],
    existing: [],
    arrow: true,
  });
  if (!detour) throw new Error('Expected a clear route around the box');
  expect(routeTouchesBox(detour, blocker, 2)).toBe(false);
  expect(routeTouchesBox(connectorArrowhead(detour), blocker, 2)).toBe(false);
  expect(connectorArrowhead(detour)[1]).toEqual([to.left, 50]);
});

test('routes through the open axis when the facing sides of two boxes are blocked', () => {
  const from = { left: 20, top: 80, right: 100, bottom: 130 };
  const to = { left: 180, top: 200, right: 260, bottom: 250 };
  const blocker = { left: 102, top: 80, right: 125, bottom: 133 };
  const route = connectorRoute(from, to, {
    stage: { left: 0, top: 0, right: 280, bottom: 270 },
    obstacles: [blocker],
    existing: [],
    arrow: true,
  });
  if (!route) throw new Error('Expected the connector to use the open vertical sides');
  expect(route[0][1]).toBe(from.bottom);
  expect(route.at(-1)?.[1]).toBe(to.top);
  expect(routeTouchesBox(route, blocker, 0)).toBe(false);
  expect(routeTouchesBox(connectorArrowhead(route), blocker, 0)).toBe(false);
});

test('winds an arrow between obstacles attached to opposite stage edges', () => {
  const from = { left: 20, top: 100, right: 80, bottom: 140 };
  const to = { left: 280, top: 100, right: 340, bottom: 140 };
  const obstacles = [
    { left: 110, top: 0, right: 160, bottom: 145 },
    { left: 200, top: 75, right: 245, bottom: 220 },
  ];
  const route = connectorRoute(from, to, {
    stage: { left: 0, top: 0, right: 360, bottom: 220 },
    obstacles,
    existing: [],
    arrow: true,
    allowOrthogonalDetour: true,
  });
  if (!route) throw new Error('Expected the connector to follow the open corridor');
  for (const obstacle of obstacles) {
    expect(routeTouchesBox(route, obstacle, 2)).toBe(false);
    expect(routeTouchesBox(connectorArrowhead(route), obstacle, 2)).toBe(false);
  }
  const [x, y] = route.at(-1) ?? [];
  expect(x === to.left || x === to.right || y === to.top || y === to.bottom).toBe(true);
  const [wing, tip] = connectorArrowhead(route);
  expect(Math.hypot(wing[0] - tip[0], wing[1] - tip[1])).toBeCloseTo(MIN_TEXT_GAP_PX);
});

test('draws a sketched connector with its endpoints anchored to the boxes', () => {
  const spec = getBoard();
  const viewport = diagramViewports.wideDesktop;
  const frame = renderDiagramFrame(spec, viewport, spec.beats.length - 1, 1);
  const shaft = frame.surface.children.find(node => node.data.diagramPart === 'arrow');
  if (!shaft) throw new Error('Expected the connector');
  const [segment] = vectorPath(shaft).getParts();
  const drifts = [0.25, 0.5, 0.75].map(fraction =>
    Math.abs(segment.getPointAtLength(segment.length * fraction).y - segment.start.y)
  );
  expect(segment.end.y).toBeCloseTo(segment.start.y, 0);
  expect(Math.max(...drifts)).toBeGreaterThan(0.01);
  expect(frame.problems).toEqual([]);
});

test('draws a saved fork inside its common region', () => {
  const spec = getBoard();
  spec.nodes.forEach(node => {
    node.parent = 'room';
  });
  spec.nodes.unshift({ id: 'room', label: 'Room', shape: 'region' });
  spec.nodes.push({ id: 'carla', label: 'Carla', shape: 'box', parent: 'room' });
  spec.links.push({ id: 'review', from: 'ada', to: 'carla', arrow: true });
  spec.beats = [...spec.nodes, ...spec.links].map(({ id }) => ({ kind: 'reveal', target: id }));
  for (const viewport of Object.values(diagramViewports)) {
    const frame = renderDiagramFrame(spec, viewport, spec.beats.length - 1, 1);
    expect(frame.problems).toEqual([]);
    expect(frame.surface.children.filter(node => node.data.diagramPart === 'arrow')).toHaveLength(
      2
    );
    const placements = layoutWhiteboard(spec, viewport);
    const ada = placements.get('ada');
    const bruno = placements.get('bruno');
    const carla = placements.get('carla');
    if (!ada || !bruno || !carla) throw new Error('Expected the contained fork');
    expect(bruno.at[1] + bruno.height).toBeLessThan(carla.at[1]);
    expect(ada.at[0] + ada.width).toBeLessThan(Math.min(bruno.at[0], carla.at[0]));
  }
});

test('keeps a contained duration visibly attached without crossing its region border', () => {
  const spec = getBoard();
  spec.nodes.forEach(node => {
    node.parent = 'queue';
  });
  spec.nodes.unshift({ id: 'queue', label: 'Queue', shape: 'region' });
  spec.links = [];
  spec.callouts = [{ id: 'duration', target: 'ada', label: 'Stored for 3 days', style: 'callout' }];
  spec.beats = [...spec.nodes, ...spec.callouts].map(({ id }) => ({ kind: 'reveal', target: id }));
  for (const viewport of Object.values(diagramViewports)) {
    const placements = layoutWhiteboard(spec, viewport);
    const region = placements.get('queue');
    const frame = renderDiagramFrame(spec, viewport, spec.beats.length - 1, 1, {}, placements);
    const stem = frame.surface.children.find(node => node.data.diagramPart === 'arrow');
    if (!region || !stem) throw new Error('Expected the notes to stay attached inside the region');
    const [left, top] = region.at;
    for (const part of vectorPath(stem).getParts()) {
      for (const { x, y } of [part.start, part.end]) {
        expect(x).toBeGreaterThan(left);
        expect(x).toBeLessThan(left + region.width);
        expect(y).toBeGreaterThan(top);
        expect(y).toBeLessThan(top + region.height);
      }
    }
    expect(frame.problems).toEqual([]);
  }
});

test('counts crossing connectors at a bend and allows shared terminal points', () => {
  const crossed = [
    [0, 0],
    [4, 2],
    [8, 0],
  ] as const;
  const throughBend = [
    [4, -1],
    [4, 5],
  ] as const;
  const sharedTip = [
    [8, 0],
    [10, 3],
  ] as const;
  expect(countRouteCrossings([crossed, throughBend, sharedTip])).toBe(1);
});

test('rejects a rendered connector blocked by a box even outside its text', () => {
  const spec = getBoard();
  spec.nodes.push({ id: 'blocker', label: 'Stop', shape: 'box' });
  spec.beats.splice(2, 0, { kind: 'reveal', target: 'blocker' });
  const viewport = diagramViewports.briefDesktop;
  const placements = layoutWhiteboard(spec, viewport);
  for (const [id, at] of [
    ['ada', [12, 72]],
    ['blocker', [126, 0]],
    ['bruno', [242, 72]],
  ] as const) {
    const node = placements.get(id);
    if (!node) throw new Error('Expected all three boxes');
    Object.assign(node, { at, width: 96, height: id === 'blocker' ? viewport.height : 84 });
  }
  const frame = renderDiagramFrame(spec, viewport, 3, 1, {}, placements);
  expect(frame.problems).toContain('connector-placement');
  expect(frame.surface.children.some(node => node.data.diagramPart === 'arrow')).toBe(false);
});

test('keeps a saved column readable when an arrow skips the middle box', () => {
  const spec = getBoard();
  spec.layout = 'column';
  spec.nodes.splice(1, 0, { id: 'carla', label: 'Carla', shape: 'box' });
  spec.beats.splice(1, 0, { kind: 'reveal', target: 'carla' });
  for (const viewport of Object.values(diagramViewports)) {
    const frame = renderDiagramFrame(spec, viewport, spec.beats.length - 1, 1);
    expect(frame.problems).toEqual([]);
    expect(frame.surface.children.filter(node => node.data.diagramPart === 'arrow')).toHaveLength(
      1
    );
  }
});

test('counts arrows that cross after projecting a small drawing to the stage', () => {
  const spec = DiagramSpecSchema.parse({
    kind: 'drawing',
    title: 'Crossing arrows',
    world: [0.00001, 0.00001],
    parts: [
      {
        id: 'up',
        kind: 'arrow',
        points: [
          [0, 0],
          [0.00001, 0.00001],
        ],
      },
      {
        id: 'down',
        kind: 'arrow',
        points: [
          [0, 0.00001],
          [0.00001, 0],
        ],
      },
    ],
    beats: [{ show: ['up', 'down'] }],
  });
  for (const viewport of Object.values(diagramViewports)) {
    const frame = renderDiagramFrame(spec, viewport, 0, 1);
    expect(frame.problems).toEqual([]);
    expect(frame.crossings).toBe(1);
  }
});

test('rejects a saved drawing off stage without constructing its ink', () => {
  const scene = GeometryDataSchema.parse({
    type: 'geometry',
    autoplay: true,
    narration: 'Raggi.',
    studioCues: [{ anchor: 'Raggi.' }],
    geometryStudio: {
      id: 'diagram',
      spec: {
        kind: 'drawing',
        title: 'Raggi',
        world: [0.1, 0.1],
        parts: [{ id: 'ray', kind: 'segment', from: [40, 35], to: [48, 48] }],
        beats: [{ show: ['ray'] }],
      },
    },
  });
  if (scene.geometryStudio.id !== 'diagram') throw new Error('Expected diagram');
  for (const viewport of Object.values(diagramViewports)) {
    const drawing = buildDiagram(scene.geometryStudio.spec, viewport, [0], 1000);
    expect(drawing.checks).toContain('overlap');
    expect([...descendants(drawing.surface)].some(node => node.tag === 'path')).toBe(false);
  }
});

test('renders the visible sweep of an arc whose full ellipse does not fit', () => {
  const spec = DiagramSpecSchema.parse({
    kind: 'drawing',
    title: 'Arc',
    world: [12, 6],
    parts: [{ id: 'arc', kind: 'arc', at: [6, 0], rx: 2, arc: [0.5, 2.5] }],
    beats: [{ show: ['arc'] }],
  });
  const frame = renderDiagramFrame(spec, diagramViewports.briefDesktop, 0, 1);
  expect(frame.problems).toEqual([]);
  expect([...descendants(frame.surface)].some(node => node.tag === 'path')).toBe(true);
});

test('starts a full-turn arc from its authored angle', () => {
  const spec = DiagramSpecSchema.parse({
    kind: 'drawing',
    title: 'Arc',
    world: [12, 6],
    parts: [{ id: 'arc', kind: 'arc', at: [6, 3], rx: 2, arc: [Math.PI, 3 * Math.PI] }],
    beats: [{ show: ['arc'] }],
  });
  const viewport = diagramViewports.briefDesktop;
  const frame = renderDiagramFrame(spec, viewport, 0, 0.5);
  const path = frame.surface.children.find(node => node.tag === 'path');
  const firstX = Number(String(path?.attrs.d).match(/^M\s*([\d.-]+)/u)?.[1]);
  expect(frame.problems).toEqual([]);
  expect(firstX).toBeLessThan(viewport.width / 2);
});

test('draws the clockwise half-turn of a saved arc that wraps across zero', () => {
  const spec = DiagramSpecSchema.parse({
    kind: 'drawing',
    title: 'Arc',
    world: [12, 6],
    parts: [{ id: 'arc', kind: 'arc', at: [6, 3], rx: 2, arc: [(3 * Math.PI) / 2, Math.PI / 2] }],
    beats: [{ show: ['arc'] }],
  });
  const viewport = diagramViewports.briefDesktop;
  const frame = renderDiagramFrame(spec, viewport, 0, 1);
  const path = frame.surface.children.find(node => node.tag === 'path');
  expect(frame.problems).toEqual([]);
  const coordinates =
    String(path?.attrs.d)
      .match(/-?\d+(?:\.\d+)?/gu)
      ?.map(Number) ?? [];
  const xs = coordinates.filter((_, index) => index % 2 === 0);
  const ys = coordinates.filter((_, index) => index % 2 === 1);
  const quarterHeight = viewport.height / 4;
  expect(Math.min(...xs)).toBeGreaterThan(viewport.width / 2 - quarterHeight / 2);
  expect(Math.max(...xs)).toBeGreaterThan(viewport.width / 2 + quarterHeight / 2);
  expect(ys[0]).toBeLessThan(viewport.height / 2 - quarterHeight / 2);
  expect(ys.at(-1)).toBeGreaterThan(viewport.height / 2 + quarterHeight / 2);
});

test('seeks a narrated drawing from the saved diagram contract', () => {
  const stored = {
    kind: 'drawing',
    title: 'Raggi',
    world: [12, 6],
    parts: [
      { id: 'ray', kind: 'ray', from: [2, 3], to: [8, 3], clip: { center: [8, 3], radius: 1 } },
      { id: 'sphere', kind: 'circle', at: [8, 3], rx: 1 },
      { id: 'caption', kind: 'label', at: [5, 2], text: 'Raggio' },
    ],
    beats: [{ show: ['sphere'] }, { show: ['ray', 'caption'] }],
  };
  const scene = GeometryDataSchema.parse({
    type: 'geometry',
    geometryStudio: { id: 'diagram', spec: stored },
    autoplay: true,
    narration: 'Sfere. Un raggio incontra la sfera.',
    studioCues: [{ anchor: 'Sfere.' }, { anchor: 'Un raggio' }],
  });
  expect(scene.geometryStudio.id).toBe('diagram');
  if (scene.geometryStudio.id !== 'diagram') throw new Error('Expected diagram');
  const drawing = buildDiagram(scene.geometryStudio.spec, phone, [0, 500], 1200);
  expect(drawing.checks).toEqual([]);
  expect(drawing.surface.attrs['aria-label']).not.toContain('Raggio');
  drawing.seek(1, true);
  expect(drawing.surface.attrs['aria-label']).toContain('Raggio');
  drawing.seek(0.1, true);
  expect(drawing.surface.attrs['aria-label']).not.toContain('Raggio');
});

test.each([
  { kind: 'point', at: [6, 3] },
  { kind: 'segment', from: [2, 2], to: [10, 4] },
  { kind: 'line', from: [3, 2], to: [9, 4] },
  { kind: 'rect', from: [3, 2], to: [9, 4], fill: 'tint' },
  { kind: 'ellipse', at: [6, 3], rx: 2, ry: 1 },
  { kind: 'arc', at: [6, 3], rx: 2, arc: [0, 3.14] },
  {
    kind: 'curve',
    points: [
      [2, 4],
      [6, 2],
      [10, 4],
    ],
  },
  {
    kind: 'polyline',
    points: [
      [2, 2],
      [6, 4],
      [10, 3],
    ],
  },
  {
    kind: 'triangle',
    points: [
      [4, 4],
      [6, 2],
      [8, 4],
    ],
  },
  {
    kind: 'polygon',
    points: [
      [3, 2],
      [9, 2],
      [8, 4],
      [4, 4],
    ],
  },
  {
    kind: 'tick',
    arms: [
      [2, 3],
      [6, 3],
      [10, 3],
    ],
  },
  {
    kind: 'angle',
    arms: [
      [3, 3],
      [6, 3],
      [8, 5],
    ],
  },
  {
    kind: 'parallel',
    arms: [
      [2, 3],
      [6, 3],
      [10, 3],
    ],
    other: [
      [2, 2],
      [10, 2],
    ],
  },
  {
    kind: 'perpendicular',
    arms: [
      [3, 3],
      [6, 3],
      [6, 5],
    ],
  },
  { kind: 'icon', keyword: 'printer', at: [6, 3] },
  { kind: 'tag', at: [6, 3], text: '3/4', emphasize: true },
  {
    kind: 'arrow',
    points: [
      [2, 3],
      [6, 3],
      [6, 5],
    ],
    travel: true,
  },
])('draws $kind through intermediate motion and a quiet pose', part => {
  const spec = DiagramSpecSchema.parse({
    kind: 'drawing',
    title: 'Diagram',
    world: [12, 6],
    parts: [{ ...part, id: 'mark' }],
    beats: [{ show: ['mark'] }],
  });
  const frame = renderDiagramFrame(spec, phone, 0, 0.5, {
    printer: [['path', { d: 'M 4 7 h 16' }]],
  });
  expect(frame.problems).toEqual([]);
  expect(frame.surface.children.some(child => child.tag !== 'title')).toBe(true);
  frame.pose(1);
  expect(frame.surface.children.some(child => child.tag !== 'title')).toBe(true);
});

test('skips a saved neutral icon without skipping a geometric point', () => {
  const spec = DiagramSpecSchema.parse({
    kind: 'drawing',
    title: 'Diagram',
    world: [12, 6],
    parts: [
      { id: 'mark', kind: 'point', at: [3, 3] },
      { id: 'neutral', kind: 'icon', keyword: 'point', at: [6, 3] },
    ],
    beats: [{ show: ['mark', 'neutral'] }],
  });
  if (spec.kind !== 'drawing') throw new Error('Expected a drawing');
  const pointOnly = { ...spec, parts: spec.parts.slice(0, 1), beats: [{ show: ['mark'] }] };
  const icons = { point: [['circle', { cx: '12', cy: '12', r: '2' }]] } as const;
  const legacy = renderDiagramFrame(spec, phone, 0, 1, icons);
  const expected = renderDiagramFrame(pointOnly, phone, 0, 1, icons);
  expect(legacy.problems).toEqual([]);
  expect(legacy.surface.children.some(child => child.tag === 'path')).toBe(true);
  expect(legacy.surface.children.some(child => child.tag === 'g')).toBe(false);
  expect(legacy.surface.children.map(child => child.attrs)).toEqual(
    expected.surface.children.map(child => child.attrs)
  );
});

test('uses the diagram fallback when the only drawing part is a saved neutral icon', () => {
  const spec = DiagramSpecSchema.parse({
    kind: 'drawing',
    title: 'Diagram',
    world: [12, 6],
    parts: [{ id: 'neutral', kind: 'icon', keyword: 'point', at: [6, 3] }],
    beats: [{ show: ['neutral'] }],
  });
  expect(isPlayableDiagram(spec)).toBe(false);
});

test('skips a tick with coincident endpoints and renders the rest of the drawing', () => {
  const arrow = {
    kind: 'arrow',
    id: 'arrow',
    points: [
      [2, 3],
      [10, 3],
    ],
  };
  const tick = {
    kind: 'tick',
    id: 'tick',
    arms: [
      [2, 3],
      [6, 3],
      [2, 3],
    ],
  };
  const drawing = { kind: 'drawing', title: 'Diagram', world: [12, 6] };
  const arrowOnly = DiagramSpecSchema.parse({
    ...drawing,
    parts: [arrow],
    beats: [{ show: ['arrow'] }],
  });
  const arrowAndTick = DiagramSpecSchema.parse({
    ...drawing,
    parts: [tick, arrow],
    beats: [{ show: ['tick', 'arrow'] }],
  });
  expect(Object.values(diagramViewportChecks(arrowAndTick))).toEqual(
    Object.values(diagramViewports).map(() => [])
  );
  const renderedPaths = (spec: DiagramSpec) =>
    renderDiagramFrame(spec, phone, 0, 1)
      .surface.children.filter(child => child.tag === 'path')
      .map(child => child.attrs.d);
  const arrowPaths = renderedPaths(arrowOnly);
  expect(arrowPaths.length).toBeGreaterThan(0);
  expect(renderedPaths(arrowAndTick)).toEqual(arrowPaths);
});

test('rejects a perpendicular mark with coincident endpoints', () => {
  const spec = DiagramSpecSchema.parse({
    kind: 'drawing',
    title: 'Diagram',
    world: [12, 6],
    parts: [
      {
        id: 'mark',
        kind: 'perpendicular',
        arms: [
          [2, 3],
          [5, 3],
          [2, 3],
        ],
      },
    ],
    beats: [{ show: ['mark'] }],
  });
  expect(Object.values(diagramViewportChecks(spec))).toEqual(
    Object.values(diagramViewports).map(() => ['label-association'])
  );
});

test('rejects a pair of perpendicular marks over nonperpendicular arms', () => {
  const spec = DiagramSpecSchema.parse({
    kind: 'drawing',
    title: 'Diagram',
    world: [12, 6],
    parts: [
      {
        id: 'mark',
        kind: 'perpendicular',
        arms: [
          [2, 3],
          [5, 3],
          [8, 5],
        ],
      },
    ],
    beats: [{ show: ['mark'] }],
  });
  expect(renderDiagramFrame(spec, phone, 0, 1).problems).toContain('label-association');
});
