import {
  buildDiagram,
  diagramViewportChecks,
  diagramViewports,
  renderDiagramFrame,
} from '@shared/lessonStudios/diagram';
import { diagramInk } from '@shared/lessonStudios/diagramInk';
import { planDiagram } from '@shared/lessonStudios/diagramPlan';
import { type DiagramSpec, isPlayableDiagram } from '@shared/lessonStudios/diagramSpec';
import { findGeometryProblems } from '@shared/lessonStudios/geometry';
import { descendants, VectorNode } from '@shared/lessonStudios/vectorScene';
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
const cite = <T>(value: T, quote: string) => ({ source: 'section', value, quote });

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
  const draft = {
    spec: {
      ...strip,
      octets: strip.octets.map(value => cite(value, anchors[2])),
      beats: strip.beats.map(beat => ({ ...beat, prefix: cite(beat.prefix, narration) })),
    },
    anchors,
  };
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
  const section = `${narration} 192.168.10.0/24, 192.168.20.0/24, Stampante, Gateway lato locale 192.168.10.1, Gateway lato remoto 192.168.20.1. IP di destinazione 192.168.20.80.`;
  const spec = {
    ...routedPacket,
    nodes: routedPacket.nodes.map(({ label, ports, ...node }) => ({
      ...node,
      name: cite(label, section),
      regions: node.regions.map(region => ({
        region,
        evidence: { source: 'section', quote: section },
      })),
      ports: ports?.map(({ region, label }) => ({
        region,
        address: cite(label === '.10.1' ? '192.168.10.1' : '192.168.20.1', section),
      })),
    })),
    regions: routedPacket.regions.map(({ id, label }) => ({ id, name: cite(label, section) })),
    packetDestination: cite(routedPacket.packetDestination, section),
    links: routedPacket.links.map(link => ({
      ...link,
      evidence: { source: 'section', quote: section },
    })),
  };
  const draft = { spec, anchors };
  expect(planDiagram(draft, { section: narration, narration })).toBeUndefined();
  expect(planDiagram(draft, { section, narration })).toBeDefined();
  const broken = {
    ...spec,
    beats: [{ kind: 'packet', link: 'unknown' }, ...routedPacket.beats.slice(1)],
  };
  expect(planDiagram({ ...draft, spec: broken }, { section, narration })).toBeUndefined();
});

test('composes the device name and address from separate cited fields', () => {
  const narration = 'La stampante è sulla rete locale.';
  const section = `${narration}\n| Stampante | 192.168.10.50 |`;
  const example = {
    spec: {
      kind: 'board',
      title: 'Consegna locale',
      regions: [],
      nodes: [
        {
          id: 'printer',
          name: cite('Stampante', 'La stampante è sulla rete locale.'),
          address: cite('192.168.10.50', '| Stampante | 192.168.10.50 |'),
          glyph: 'printer',
          regions: [],
        },
      ],
      links: [],
      beats: [{ kind: 'focus', node: 'printer' }],
    },
    anchors: [narration],
  };
  const planned = planDiagram(example, { section, narration });
  expect(planned?.geometryStudio.spec).toMatchObject({
    nodes: [{ label: 'Stampante\n192.168.10.50' }],
  });
  expect(planDiagram(example, { section: narration, narration })).toBeUndefined();
  const unsupportedName = structuredClone(example);
  unsupportedName.spec.nodes[0].name.value = 'Stampante laser';
  expect(planDiagram(unsupportedName, { section, narration })).toBeUndefined();
  const unsupportedAddress = structuredClone(example);
  unsupportedAddress.spec.nodes[0].address.value = '192.168.10.51';
  expect(planDiagram(unsupportedAddress, { section, narration })).toBeUndefined();
});

test('rejects a link whose quote does not mention the receiver', () => {
  const narration = 'Il Client invia. Il Server riceve dal Client.';
  const spec = {
    kind: 'board',
    title: 'Consegna',
    regions: [],
    nodes: [
      { id: 'client', name: cite('Client', 'Il Client invia.'), glyph: 'client', regions: [] },
      {
        id: 'server',
        name: cite('Server', 'Il Server riceve dal Client.'),
        glyph: 'server',
        regions: [],
      },
    ],
    links: [
      {
        id: 'edge',
        from: 'client',
        to: 'server',
        evidence: { source: 'section', quote: 'Il Client invia.' },
      },
    ],
    beats: [{ kind: 'link', link: 'edge' }],
  };
  const source = { section: narration, narration };
  expect(planDiagram({ spec, anchors: [narration] }, source)).toBeUndefined();
  spec.links[0].evidence.quote = 'Il Server riceve dal Client.';
  expect(planDiagram({ spec, anchors: [narration] }, source)).toBeDefined();
});

test('does not treat a device name inside another name as a second endpoint', () => {
  const narration = 'Il server DNS risponde. Il server contatta il server DNS.';
  const spec = {
    kind: 'board',
    title: 'Risoluzione',
    regions: [],
    nodes: [
      { id: 'server', name: cite('server', narration), glyph: 'server', regions: [] },
      { id: 'dns', name: cite('server DNS', narration), glyph: 'server', regions: [] },
    ],
    links: [
      {
        id: 'edge',
        from: 'server',
        to: 'dns',
        evidence: { source: 'section', quote: 'Il server DNS risponde.' },
      },
    ],
    beats: [{ kind: 'link', link: 'edge' }],
  };
  const source = { section: narration, narration };
  expect(planDiagram({ spec, anchors: [narration] }, source)).toBeUndefined();
  spec.links[0].evidence.quote = 'Il server contatta il server DNS.';
  expect(planDiagram({ spec, anchors: [narration] }, source)).toBeDefined();
});

test('requires unique endpoint identifiers when devices have the same name', () => {
  const first = 'Il Server 192.168.10.1 risponde. Il Server esegue una verifica.';
  const pair = 'Il Server 192.168.10.1 invia al Server 192.168.10.2.';
  const source = { section: `${first} ${pair}`, narration: pair };
  const spec = {
    kind: 'board',
    title: 'Scambio',
    regions: [],
    nodes: ['192.168.10.1', '192.168.10.2'].map((address, index) => ({
      id: `server-${index}`,
      name: cite('Server', pair),
      address: cite(address, pair),
      glyph: 'server',
      regions: [],
    })),
    links: [
      {
        id: 'edge',
        from: 'server-0',
        to: 'server-1',
        evidence: { source: 'section', quote: first },
      },
    ],
    beats: [{ kind: 'link', link: 'edge' }],
  };
  expect(planDiagram({ spec, anchors: [pair] }, source)).toBeUndefined();
  spec.links[0].evidence.quote = pair;
  expect(planDiagram({ spec, anchors: [pair] }, source)).toBeDefined();
});

test('rejects node membership without a citation for both the member and the region', () => {
  const narration = 'Client appartiene alla LAN.';
  const spec = {
    kind: 'board',
    title: 'Rete locale',
    regions: [{ id: 'lan', name: cite('LAN', narration) }],
    nodes: [{ id: 'client', name: cite('Client', narration), glyph: 'client', regions: ['lan'] }],
    links: [],
    beats: [{ kind: 'focus', node: 'client' }],
  };
  const source = { section: narration, narration };
  expect(planDiagram({ spec, anchors: [narration] }, source)).toBeUndefined();
  const withEvidence = {
    ...spec,
    nodes: [
      {
        ...spec.nodes[0],
        regions: [{ region: 'lan', evidence: { source: 'section', quote: 'Client' } }],
      },
    ],
  };
  expect(planDiagram({ spec: withEvidence, anchors: [narration] }, source)).toBeUndefined();
  withEvidence.nodes[0].regions[0].evidence.quote = narration;
  expect(planDiagram({ spec: withEvidence, anchors: [narration] }, source)).toMatchObject({
    geometryStudio: { spec: { nodes: [{ regions: ['lan'] }] } },
  });
});

test('rejects interior IPv4 bytes as host octets', () => {
  const narration = 'Con /25 confronta 192.168.25.80 e 192.168.150.90.';
  const spec = {
    kind: 'bit-strip',
    title: 'Confronto',
    octets: [cite(25, narration), cite(150, narration)],
    beats: [{ prefix: cite(25, narration) }],
  };
  expect(
    planDiagram({ spec, anchors: [narration] }, { section: narration, narration })
  ).toBeUndefined();
});

test('grounds an address cited independently of its device name without admitting another address', () => {
  const narration = 'Per il servizio, il client passa dal gateway.';
  const section = `${narration} Sul primo tratto la destinazione IP è 192.168.20.80.`;
  const example = {
    spec: {
      kind: 'board',
      title: 'Percorso verso il servizio',
      regions: [],
      nodes: [
        {
          id: 'server',
          name: cite('servizio', narration),
          address: cite('192.168.20.80', 'la destinazione IP è 192.168.20.80'),
          glyph: 'server',
          regions: [],
        },
      ],
      links: [],
      beats: [{ kind: 'focus', node: 'server' }],
    },
    anchors: [narration],
  };
  expect(planDiagram(example, { section, narration })?.geometryStudio.spec).toMatchObject({
    nodes: [{ label: 'servizio\n192.168.20.80' }],
  });
  example.spec.nodes[0].address.value = '192.168.20.81';
  expect(planDiagram(example, { section, narration })).toBeUndefined();
});

test('preserves a verbatim command and a name split by source wrapping', () => {
  const narration = 'Esegui ping 192.168.10.1. Controlla la tabella in memoria centrale.';
  const section = 'Esegui ping 192.168.10.1. Controlla la tabella in memoria\ncentrale.';
  const draft = {
    spec: {
      kind: 'board',
      title: 'Verifiche',
      regions: [],
      nodes: [
        {
          id: 'ping',
          name: cite('ping 192.168.10.1', 'ping 192.168.10.1'),
          glyph: 'concept',
          regions: [],
        },
        {
          id: 'table',
          name: cite('tabella in memoria centrale', 'tabella in memoria\ncentrale'),
          glyph: 'concept',
          regions: [],
        },
      ],
      links: [],
      beats: [
        { kind: 'focus', node: 'ping' },
        { kind: 'focus', node: 'table' },
      ],
    },
    anchors: ['Esegui ping 192.168.10.1.', 'Controlla la tabella in memoria centrale.'],
  };
  expect(planDiagram(draft, { section, narration })?.geometryStudio.spec).toMatchObject({
    nodes: [{ label: 'ping 192.168.10.1' }, { label: 'tabella in memoria centrale' }],
  });
});

test('rejects two anchors in one spoken token and repeated bit states', () => {
  const narration = 'Da:/24→/25. Confronta .25 e .150. Poi leggi il confine.';
  const spec = {
    kind: 'bit-strip',
    title: 'Confronto',
    octets: [cite(25, narration), cite(150, narration)],
    beats: [{ prefix: cite(24, narration) }, { prefix: cite(25, narration) }],
  };
  const source = { section: narration, narration };
  expect(planDiagram({ spec, anchors: ['/24', '/25'] }, source)).toBeUndefined();
  expect(
    planDiagram(
      {
        spec: { ...spec, beats: [spec.beats[0], spec.beats[0]] },
        anchors: ['Da:/24→/25.', 'Poi leggi il confine.'],
      },
      source
    )
  ).toBeUndefined();
});

test('requires true IPv4 notation and a whole spoken anchor', () => {
  const narration = 'Il rapporto è 1/25. I numeri sono 1.25 e 1.150.';
  const spec = {
    kind: 'bit-strip',
    title: 'Confronto',
    octets: [cite(25, narration), cite(150, narration)],
    beats: [{ prefix: cite(25, narration) }],
  };
  expect(
    planDiagram({ spec, anchors: [narration] }, { section: narration, narration })
  ).toBeUndefined();
  const trueNarration = 'Con /25 confronta gli ultimi ottetti .25 e .150.';
  const trueSpec = {
    ...spec,
    octets: [cite(25, trueNarration), cite(150, trueNarration)],
    beats: [{ prefix: cite(25, trueNarration) }],
  };
  expect(
    planDiagram(
      { spec: trueSpec, anchors: ['ronta'] },
      { section: trueNarration, narration: trueNarration }
    )
  ).toBeUndefined();
});

test('rejects an inline diagram ending before its last cue', () => {
  const scene = {
    geometryStudio: { id: 'diagram', spec: { ...strip, beats: [strip.beats[0]] } },
    narration: 'Uno due tre /24.',
    studioCues: [{ anchor: '/24.' }],
    autoplay: true,
    durationMs: 500,
  };
  expect(findGeometryProblems(scene)).toEqual(['Every diagram cue needs time to play.']);
});

test('rejects persisted diagram references and cues that begin inside a spoken word', () => {
  const scene = {
    geometryStudio: { id: 'diagram', spec: { ...strip, beats: [strip.beats[0]] } },
    narration: 'Confronta /24.',
    studioCues: [{ anchor: 'ronta' }],
    autoplay: true,
  };
  expect(findGeometryProblems(scene)).toEqual(['Each diagram cue must start on a spoken word.']);
  expect(
    findGeometryProblems({
      ...scene,
      geometryStudio: { id: 'diagram', spec: { ...strip, beats: [{ prefix: 24, highlight: 25 }] } },
    })
  ).toEqual(['Invalid diagram references or beats.']);
});

test('settles the prefix before a short spoken cue ends', () => {
  const drawing = buildDiagram(strip, phone, [0, 250, 500], 750);
  drawing.seek(0.49);
  const prefix = [...descendants(drawing.surface)].find(node => node.textContent === '/25');
  expect(prefix?.opacity).toBe(1);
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

test('wraps a long dependency label and keeps the arrow and focus clear at phone sizes', () => {
  const labels = [
    'Earlier finish',
    'Next start',
    'Next start = maximum of the eligible earlier finish times plus one day',
  ];
  const lane = orderedLane('Dependencies', labels);
  const spec = {
    ...lane,
    beats: [...lane.beats, { kind: 'focus', node: 'node-2' }],
  } satisfies DiagramSpec;
  for (const viewport of [diagramViewports.compactPhoneInline, phone]) {
    for (let index = 0; index < spec.beats.length; index++) {
      const { surface, problems } = renderDiagramFrame(spec, viewport, index, 0.5);
      expect(problems).toEqual([]);
      expect(labelText(surface).map(label => label.replaceAll('\n', ' '))).toEqual(labels);
    }
  }
});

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
  const changingCell = () =>
    [...descendants(drawing.surface)]
      .filter(node => node.data.diagramPart === 'network-bit')
      .at(-1);
  expect(changingCell()?.number('width')).toBe(0);
  drawing.seek(1.2);
  expect(boundary()?.x).toBeGreaterThan(-8);
  expect(changingCell()?.number('width')).toBeGreaterThan(0);
  drawing.seek(1, true);
  expect(boundary()?.x).toBeCloseTo(0);
  drawing.seek(0);
  expect(boundary()?.children[0].attrs.d).toEqual(origin);
});

test('sketches an underline below the focused label without crossing the device', () => {
  const spec = orderedLane('Focus', ['I']);
  const focus = { ...spec, beats: [{ kind: 'focus', node: 'node-0' }] } satisfies DiagramSpec;
  const { surface, problems } = renderDiagramFrame(focus, phone, 0, 1);
  const underline = [...descendants(surface)].find(node => node.data.diagramPart === 'focus');
  expect(underline?.attrs.d).toBeDefined();
  expect(problems).toEqual([]);
});

const motionStage = { left: 0, top: 0, right: 100, bottom: 100 };

test('rejects a drawn focus ring that leaves the stage', () => {
  const paint = diagramInk(new VectorNode('root', {}, { width: 100, height: 100 }));
  paint.circleBit([12, 20], [28, 28]);
  expect(paint.motionOverlaps(motionStage)).toBe(true);
});

test('rejects a drawn arrowhead that reaches a label below the shaft', () => {
  const paint = diagramInk(new VectorNode('root', {}, { width: 100, height: 100 }));
  paint.arrow(
    [
      [20, 30],
      [80, 30],
    ],
    { carriesPacket: false, deviceIds: [] }
  );
  expect(paint.motionOverlaps(motionStage)).toBe(false);
  paint.label('I', [73, 44]);
  expect(paint.motionOverlaps(motionStage)).toBe(true);
});

test('still measures label ink when a device ID matches the label element ID', () => {
  const paint = diagramInk(new VectorNode('root', {}, { width: 100, height: 100 }));
  paint.label('I', [73, 44]);
  paint.arrow(
    [
      [20, 30],
      [80, 30],
    ],
    { carriesPacket: false, deviceIds: ['text-0'] }
  );
  expect(paint.motionOverlaps(motionStage)).toBe(true);
});

test('rejects a packet that sweeps through a label clear of the arrow', () => {
  const makeArrow = (carriesPacket: boolean) => {
    const paint = diagramInk(new VectorNode('root', {}, { width: 100, height: 100 }));
    paint.label('I', [50, 44]);
    paint.arrow(
      [
        [20, 30],
        [80, 30],
      ],
      { carriesPacket, deviceIds: [] }
    );
    return paint;
  };
  expect(makeArrow(false).motionOverlaps(motionStage)).toBe(false);
  const packet = makeArrow(true);
  for (const progress of [0, 0.5, 1]) {
    packet.pose(progress);
    expect(packet.motionOverlaps(motionStage)).toBe(true);
  }
});

test('checks the space between the old and new bit boundaries', () => {
  const paint = diagramInk(new VectorNode('root', {}, { width: 100, height: 100 }));
  paint.boundary(80, 10, 40, 20);
  expect(paint.motionOverlaps(motionStage)).toBe(false);
  paint.label('I', [50, 40]);
  for (const progress of [0, 0.5, 1]) {
    paint.pose(progress);
    expect(paint.motionOverlaps(motionStage)).toBe(true);
  }
});

test('routes a packet around an unrelated device and describes its recipient after the cue', () => {
  const spec = { ...packet, beats: packet.beats.slice(1) };
  const drawing = buildDiagram(spec, diagramViewports.wideDesktop, [500, 1500]);
  const token = () =>
    [...descendants(drawing.surface)].find(node => node.data.diagramPart === 'packet');
  const stageName = () => drawing.surface.attrs['aria-label'];
  expect(token()).toBeUndefined();
  expect(stageName()).not.toContain('MAC dst');
  drawing.seek(0.5);
  const initialY = token()?.number('cy');
  expect(stageName()).toContain('MAC dst Gateway');
  drawing.seek(0.6);
  expect(token()?.number('cy')).not.toBe(initialY);
  drawing.seek(1.5, true);
  expect(stageName()).toContain('MAC dst Server');
  expect(stageName()).toContain('IP dst 192.168.20.80');
});

test('rejects memberships the layout cannot represent and ambiguous packet recipients', () => {
  const groups = [
    topology.regions[0],
    { id: 'unrelated', label: 'Altra rete' },
    topology.regions[1],
  ];
  expect(isPlayableDiagram({ ...topology, regions: groups })).toBe(false);
  expect(
    isPlayableDiagram({
      ...topology,
      nodes: topology.nodes.map(node => (node.id === 'server' ? { ...node, regions: [] } : node)),
    })
  ).toBe(false);
  expect(
    isPlayableDiagram({
      ...packet,
      nodes: packet.nodes.map(node =>
        node.id === 'server' ? { ...node, label: 'Gateway' } : node
      ),
    })
  ).toBe(false);
});

test('rejects identical devices until their displayed addresses distinguish them', () => {
  const lane = orderedLane('Two servers', ['Server', 'Server']);
  const spec = {
    ...lane,
    nodes: lane.nodes.map(node => ({ ...node, glyph: 'server' as const })),
  } satisfies DiagramSpec;
  const scene = {
    geometryStudio: { id: 'diagram', spec },
    narration: 'Un server contatta il secondo.',
    studioCues: [{ anchor: 'Un server contatta' }],
    autoplay: true,
  };
  expect(findGeometryProblems(scene)).toEqual(['Invalid diagram references or beats.']);
  expect(renderDiagramFrame(spec, phone, 0, 1).problems).toContain('label-association');
  expect(
    findGeometryProblems({
      ...scene,
      geometryStudio: {
        id: 'diagram',
        spec: {
          ...spec,
          nodes: spec.nodes.map((node, index) => ({
            ...node,
            label: `Server\n192.168.10.${index + 1}`,
          })),
        },
      },
    })
  ).toEqual([]);
});
