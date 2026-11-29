import { checkAlgorithmGeometry } from '@shared/lessonStudios/algorithmLayout';
import {
  buildDiagram,
  diagramViewportChecks,
  diagramViewports,
  renderDiagramFrame,
} from '@shared/lessonStudios/diagram';
import { citeDiagramText } from '@shared/lessonStudios/diagramEvidence';
import { planDiagram } from '@shared/lessonStudios/diagramPlan';
import {
  type DiagramDraft,
  type DiagramSpec,
  isPlayableDiagram,
} from '@shared/lessonStudios/diagramSpec';
import { findGeometryProblems } from '@shared/lessonStudios/geometry';
import { descendants } from '@shared/lessonStudios/vectorScene';
import { expect, test } from 'vitest';
import { resolveTablerOutlineKeywords } from '../../../src/services/lessonScenes/lessonSceneIcons.js';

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
      { id: 'ada', shape: 'box', label: cite('Ada'), iconKeyword: 'user' },
      { id: 'bruno', shape: 'box', label: cite('Bruno'), iconKeyword: 'person' },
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

test('composes a stated relationship and a generic icon fallback', () => {
  expect(getBoard().nodes).toMatchObject([
    { label: 'Ada', icon: 'user' },
    { label: 'Bruno', icon: 'point' },
  ]);
  expect(getBoard().links).toMatchObject([{ from: 'ada', to: 'bruno' }]);
});

test('looks up unrelated outline keywords in the complete catalog', async () => {
  const icons = await resolveTablerOutlineKeywords([
    'umbrella',
    'camera',
    'chess knight',
    'invalid keyword unknown',
  ]);
  expect([...icons]).toEqual([
    ['umbrella', 'umbrella'],
    ['camera', 'camera'],
    ['chess knight', 'chess-knight'],
  ]);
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

function timingScene(paused: string, anchors: string[], durationMs: number) {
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

test.each([
  ['before the first cue', 30, 0, ['Prima.', 'Seconda.', 'Terza.']],
  ['between cues', 0, 25, ['Prima.', 'Seconda.', 'Terza.']],
  ['after the last cue', 0, 0, ['Prima.', 'Seconda.', 'Terza.']],
] as const)('rejects a dead stage %s', (_when, before, between, anchors) => {
  const words = ' una parola che continua'.repeat(8);
  const text = `${' pausa'.repeat(before)} Prima.${' pausa'.repeat(between)} Seconda. Terza.${words}`;
  expect(checkAlgorithmGeometry(timingScene(text, [...anchors], 20_000), phone)).toContain(
    'dead-stage'
  );
});

test('accepts timely cues and a short settling interval', () => {
  expect(
    checkAlgorithmGeometry(
      timingScene('Prima. Seconda. Terza.', ['Prima.', 'Seconda.', 'Terza.'], 1_000),
      phone
    )
  ).toEqual([]);
});
