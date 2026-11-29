import {
  buildDiagram,
  diagramViewportChecks,
  diagramViewports,
  renderDiagramFrame,
} from '@shared/lessonStudios/diagram';
import { planDiagram } from '@shared/lessonStudios/diagramPlan';
import type { DiagramSpec } from '@shared/lessonStudios/diagramSpec';
import { descendants } from '@shared/lessonStudios/vectorScene';
import { expect, test } from 'vitest';

const phone = { width: 274, height: 139.19 };
const desktop = { width: 403, height: 204.72 };
const routedPacket = {
  kind: 'board',
  title: 'Consegna del pacchetto',
  regions: [
    { id: 'local', label: '192.168.10.0/24' },
    { id: 'remote', label: '192.168.20.0/24' },
  ],
  nodes: [
    { id: 'client', label: 'Client', glyph: 'client', regions: ['local'] },
    { id: 'printer', label: 'Stampante', glyph: 'printer', regions: ['local'] },
    {
      id: 'gateway',
      label: 'Gateway',
      glyph: 'router',
      regions: ['local', 'remote'],
      ports: [
        { region: 'local', label: '.10.1' },
        { region: 'remote', label: '.20.1' },
      ],
    },
    { id: 'server', label: 'Server', glyph: 'server', regions: ['remote'] },
  ],
  links: [
    { id: 'printer', from: 'client', to: 'printer' },
    { id: 'first', from: 'client', to: 'gateway' },
    { id: 'second', from: 'gateway', to: 'server' },
  ],
  packetDestination: '192.168.20.80',
  beats: [
    { kind: 'focus', node: 'printer' },
    { kind: 'packet', link: 'first' },
    { kind: 'packet', link: 'second' },
  ],
} satisfies DiagramSpec;

const strip = {
  kind: 'bit-strip',
  title: 'Confine della sottorete',
  octets: [25, 150],
  beats: [{ prefix: 24 }, { prefix: 25 }, { prefix: 25, highlight: 24 }],
} satisfies DiagramSpec;

const labelText = (root: ReturnType<typeof renderDiagramFrame>['surface']) =>
  [...descendants(root)].filter(node => node.label).map(node => node.textContent);
const evidenceFrom = (quote: string) => [{ source: 'section', quote }];

const topology = {
  ...routedPacket,
  packetDestination: undefined,
  beats: [
    { kind: 'focus', node: 'client' },
    { kind: 'link', link: 'printer' },
    { kind: 'link', link: 'second' },
  ],
} satisfies DiagramSpec;

const packet = {
  ...routedPacket,
  regions: [],
  nodes: routedPacket.nodes.map(node => ({ ...node, regions: [], ports: undefined })),
} satisfies DiagramSpec;

test.each([
  desktop,
  phone,
])('draws both router port labels and a stable destination across packet hops (%j)', viewport => {
  const groupView = renderDiagramFrame(topology, viewport, 2, 1);
  const first = renderDiagramFrame(packet, viewport, 1, 1);
  const second = renderDiagramFrame(packet, viewport, 2, 1);
  const boxes = [...descendants(groupView.surface)]
    .filter(node => node.label)
    .map(node => ({
      label: node.textContent,
      x: node.number('x'),
      y: node.number('y'),
      bounds: node.glyphs().bounds,
    }));
  expect(groupView.problems, JSON.stringify(boxes)).toEqual([]);
  expect(labelText(groupView.surface)).toEqual(expect.arrayContaining(['.10.1', '.20.1']));
  expect(first.problems).toEqual([]);
  expect(second.problems).toEqual([]);
  expect(labelText(first.surface)).toEqual(
    expect.arrayContaining(['IP dst 192.168.20.80', 'MAC dst Gateway'])
  );
  expect(labelText(second.surface)).toEqual(
    expect.arrayContaining(['IP dst 192.168.20.80', 'MAC dst Server'])
  );
  expect(labelText(second.surface)).not.toContain('MAC dst Gateway');
  expect([...descendants(second.surface)].some(node => node.data.diagramPart === 'packet')).toBe(
    true
  );
});

test('matches the narrated IPv4 mask and paints the actual two octets', () => {
  const narration =
    'Con /24 c’è lo stesso blocco. Con /25 cambia un bit. In .25 vale zero, in .150 vale uno.';
  const anchors = [
    'Con /24 c’è lo stesso blocco.',
    'Con /25 cambia un bit.',
    'In .25 vale zero, in .150 vale uno.',
  ];
  const draft = { spec: strip, anchors, evidence: evidenceFrom(narration) };
  const candidate = planDiagram(draft, { section: narration, narration });
  expect(candidate?.studioCues.map(cue => cue.anchor)).toEqual(anchors);
  expect(
    planDiagram({ ...draft, anchors: [...anchors].reverse() }, { section: narration, narration })
  ).toBeUndefined();
  const frame = renderDiagramFrame(strip, phone, 2, 1);
  expect(frame.problems).toEqual([]);
  expect(labelText(frame.surface)).toEqual(expect.arrayContaining(['.25', '.150', '/25']));
  const bits = [...descendants(frame.surface)]
    .filter(node => node.data.diagramPart === 'bit-value')
    .map(node => node.textContent);
  expect(bits.join('')).toBe('0001100110010110');
  expect(
    [...descendants(frame.surface)].filter(node => node.data.diagramPart === 'decisive-bit')
  ).toHaveLength(2);
});

test('rejects packets referring to a missing edge and values absent from the lesson', () => {
  const narration = 'Il client cerca il MAC locale. Il gateway inoltra. Il server riceve.';
  const anchors = ['Il client cerca il MAC locale.', 'Il gateway inoltra.', 'Il server riceve.'];
  const draft = { spec: routedPacket, anchors };
  expect(
    planDiagram({ ...draft, evidence: evidenceFrom(narration) }, { section: narration, narration })
  ).toBeUndefined();
  const section = `${narration} 192.168.10.0/24, 192.168.20.0/24, Stampante, 192.168.10.1, 192.168.20.1, 192.168.20.80.`;
  expect(
    planDiagram({ ...draft, evidence: evidenceFrom(section) }, { section, narration })
  ).toBeDefined();
  expect(
    planDiagram({ ...draft, evidence: evidenceFrom(narration) }, { section, narration })
  ).toBeUndefined();
  expect(
    planDiagram(
      { ...draft, evidence: evidenceFrom(`${section} nuova citazione`) },
      { section, narration }
    )
  ).toBeUndefined();
  const broken = {
    ...routedPacket,
    beats: [{ kind: 'packet', link: 'unknown' }, ...routedPacket.beats.slice(1)],
  };
  expect(
    planDiagram({ ...draft, spec: broken, evidence: evidenceFrom(section) }, { section, narration })
  ).toBeUndefined();
});

function orderedLane(title: string, labels: string[]) {
  return {
    kind: 'board',
    title,
    regions: [],
    nodes: labels.map((label, index) => ({
      id: `node-${index}`,
      label,
      glyph: 'concept',
      regions: [],
    })),
    links: labels.slice(1).map((_, index) => ({
      id: `link-${index}`,
      from: `node-${index}`,
      to: `node-${index + 1}`,
    })),
    beats: labels.slice(1).map((_, index) => ({ kind: 'link', link: `link-${index}` })),
  } satisfies DiagramSpec;
}

const containment = {
  ...orderedLane('Gerarchia delle memorie', ['Registri', 'Cache', 'RAM']),
  regions: [
    { id: 'processor', label: 'Processore' },
    { id: 'memory', label: 'Memoria centrale' },
  ],
  nodes: [
    { id: 'node-0', label: 'Registri', glyph: 'concept', regions: ['processor'] },
    { id: 'node-1', label: 'Cache', glyph: 'concept', regions: ['processor'] },
    { id: 'node-2', label: 'RAM', glyph: 'concept', regions: ['memory'] },
  ],
} satisfies DiagramSpec;

test.each([
  topology,
  strip,
  packet,
  orderedLane('Dal nome al servizio', ['servizio.test', 'Record A', 'HTTP /prova']),
  orderedLane('Cambio di contesto', ['CPU', 'PCB', 'Scheduler']),
  containment,
])('keeps labels and paths at every required viewport for $title', spec => {
  const checks = diagramViewportChecks(spec);
  const failures = Object.entries(checks).filter(([, problems]) => problems.length > 0);
  const details = failures.map(([name]) => {
    const viewport = diagramViewports[name as keyof typeof diagramViewports];
    const surface = renderDiagramFrame(spec, viewport, 1, 1).surface;
    return [...descendants(surface)]
      .filter(node => node.label)
      .map(node => [node.textContent, node.number('x'), node.number('y'), node.glyphs().bounds]);
  });
  expect(Object.keys(checks)).toEqual(Object.keys(diagramViewports));
  expect(failures, JSON.stringify(details)).toEqual([]);
});

test('moves the bit boundary at the spoken cue and restores it on rewind', () => {
  const drawing = buildDiagram(strip, phone, [0, 1_000, 2_000]);
  const boundary = () =>
    [...descendants(drawing.surface)].find(node => node.data.diagramPart === 'boundary');
  const origin = boundary()?.children[0].attrs.d;
  drawing.seek(1);
  expect(boundary()?.children[0].attrs.d).not.toEqual(origin);
  expect(boundary()?.x).toBeLessThan(0);
  drawing.seek(1.2);
  expect(boundary()?.x).toBeGreaterThan(-8);
  drawing.seek(1, true);
  expect(boundary()?.x).toBeCloseTo(0);
  drawing.seek(0);
  expect(boundary()?.children[0].attrs.d).toEqual(origin);
});
