import { cueTimes, type StudioNarrationCue, studioCueStartsWord } from '../lessonSceneAnimation';
import { diagramCopy as copy } from './diagram.copy.it';
import {
  DIAGRAM_STUDIO_ID,
  type DiagramDraft,
  DiagramDraftSchema,
  type DiagramSpec,
  isPlayableDiagram,
} from './diagramSpec';

const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase('it');
const token = /[\p{L}\p{N}_]/u;
type DiagramSource = { section: string; narration: string };
type Citation = { source: keyof DiagramSource; quote: string };
type BoardDraft = Extract<DiagramDraft['spec'], { kind: 'board' }>;

function followsAddress(text: string, start: number, literal: string) {
  if (!/^[./]\d/u.test(literal)) return false;
  const address = text.slice(0, start).match(/(?:^|[^\p{L}\p{N}_.])((?:\d{1,3}\.)+\d{1,3})$/u)?.[1];
  const parts = address?.split('.') ?? [];
  return (
    parts.length === (literal.startsWith('.') ? 3 : 4) && parts.every(part => Number(part) <= 255)
  );
}

function boundedValueOffset(excerpt: string, literal: string, lower: number, upper: number) {
  for (
    let start = excerpt.indexOf(literal, lower);
    start >= 0 && start + literal.length <= upper;
    start = excerpt.indexOf(literal, start + 1)
  ) {
    const left = excerpt[start - 1] ?? '';
    const right = excerpt[start + literal.length] ?? '';
    // A stated suffix can match its full IPv4 value. The last digit still needs a boundary.
    if (
      (!token.test(left) || followsAddress(excerpt, start, literal)) &&
      !token.test(right) &&
      !(/^\d/u.test(literal) && left === '.' && /\d/u.test(excerpt[start - 2] ?? '')) &&
      (!/\d$/u.test(literal) || !/^\.\d/u.test(excerpt.slice(start + literal.length)))
    )
      return start;
  }
  return -1;
}

function areCited(citation: Citation, source: DiagramSource, literal: string, other?: string) {
  const text = source[citation.source];
  const quote = normalize(citation.quote);
  const value = normalize(literal);
  const otherValue = other === undefined ? undefined : normalize(other);
  for (
    let start = text.indexOf(citation.quote);
    start >= 0;
    start = text.indexOf(citation.quote, start + 1)
  ) {
    const before = normalize(text.slice(0, start));
    const after = normalize(text.slice(start + citation.quote.length));
    const excerpt = before + quote + after;
    const lower = before.length;
    const upper = lower + quote.length;
    const first = boundedValueOffset(excerpt, value, lower, upper);
    if (first < 0) continue;
    if (otherValue === undefined) return true;
    const second = boundedValueOffset(excerpt, otherValue, lower, upper);
    if (second < 0) continue;
    if (boundedValueOffset(excerpt, otherValue, first + value.length, upper) >= 0) return true;
    if (boundedValueOffset(excerpt, value, second + otherValue.length, upper) >= 0) return true;
  }
  return false;
}

function boardNode(
  node: BoardDraft['nodes'][number],
  source: DiagramSource,
  relationship: { node: string | undefined; regions: ReadonlyMap<string, string | undefined> },
  portLabels: ReadonlyMap<string, string>
) {
  const { name, address, ports, regions, ...data } = node;
  if (/[\r\n]|(?:\d{1,3}\.){3}\d{1,3}/u.test(name.value)) return undefined;
  if (!areCited(name, source, name.value)) return undefined;
  if (address && !areCited(address, source, address.value, name.value)) return undefined;
  for (const { region, evidence } of regions) {
    const regionName = relationship.regions.get(region);
    if (
      !regionName ||
      !relationship.node ||
      !areCited(evidence, source, relationship.node, regionName)
    )
      return undefined;
  }
  for (const port of ports ?? []) {
    if (!areCited(port.address, source, port.address.value, name.value)) return undefined;
  }
  return {
    ...data,
    label: address ? copy.nodeAddress(name.value, address.value) : name.value,
    regions: regions.map(({ region }) => region),
    ports: ports?.map(port => ({
      region: port.region,
      label: portLabels.get(port.address.value) ?? port.address.value,
    })),
  };
}

function uniqueReferences(values: readonly (string | undefined)[]) {
  const unique = new Set<string>();
  const repeats = new Set<string>();
  for (const value of values) {
    if (value === undefined) continue;
    const key = normalize(value);
    if (unique.has(key)) repeats.add(key);
    unique.add(key);
  }
  return (value: string | undefined) =>
    value === undefined || repeats.has(normalize(value)) ? undefined : value;
}

function nodeReferences(nodes: BoardDraft['nodes']) {
  const uniqueName = uniqueReferences(nodes.map(node => node.name.value));
  const uniqueAddress = uniqueReferences(nodes.map(node => node.address?.value));
  return new Map(
    nodes.map(({ id, name, address }) => [
      id,
      uniqueName(name.value) ?? uniqueAddress(address?.value),
    ])
  );
}

function distinctPortLabels(nodes: BoardDraft['nodes']) {
  const addresses = [
    ...new Set(nodes.flatMap(node => node.ports?.map(port => port.address.value) ?? [])),
  ];
  const suffixes = addresses.map(copy.portAddress);
  return new Map(
    addresses.map((address, index) => {
      const suffix = suffixes[index];
      return [
        address,
        suffixes.indexOf(suffix) === suffixes.lastIndexOf(suffix) ? suffix : address,
      ];
    })
  );
}

function compileBoard(spec: BoardDraft, source: DiagramSource): DiagramSpec | undefined {
  const { nodes, regions, links, packetDestination, ...data } = spec;
  if (regions.some(({ name }) => !areCited(name, source, name.value))) return undefined;
  const nodeNames = nodeReferences(nodes);
  for (const link of links) {
    const from = nodeNames.get(link.from);
    const to = nodeNames.get(link.to);
    if (!from || !to || !areCited(link.evidence, source, from, to)) return undefined;
  }
  if (packetDestination && !areCited(packetDestination, source, packetDestination.value))
    return undefined;
  const portLabels = distinctPortLabels(nodes);
  const uniqueRegion = uniqueReferences(regions.map(({ name }) => name.value));
  const regionNames = new Map(regions.map(({ id, name }) => [id, uniqueRegion(name.value)]));
  const compiled = nodes.map(node =>
    boardNode(node, source, { node: nodeNames.get(node.id), regions: regionNames }, portLabels)
  );
  if (compiled.some(node => !node)) return undefined;
  return {
    ...data,
    regions: regions.map(({ id, name }) => ({ id, label: name.value })),
    nodes: compiled.filter(node => node !== undefined),
    links: links.map(({ id, from, to }) => ({ id, from, to })),
    packetDestination: packetDestination?.value,
  };
}

function compileSpec(spec: DiagramDraft['spec'], source: DiagramSource): DiagramSpec | undefined {
  if (spec.kind === 'board') return compileBoard(spec, source);
  if (spec.octets.some(octet => !areCited(octet, source, copy.octet(octet.value))))
    return undefined;
  if (spec.beats.some(({ prefix }) => !areCited(prefix, source, copy.prefix(prefix.value))))
    return undefined;
  return {
    ...spec,
    octets: spec.octets.map(octet => octet.value),
    beats: spec.beats.map(({ prefix, highlight }) => ({ prefix: prefix.value, highlight })),
  };
}

function anchorsInOrder(anchors: readonly string[], narration: string) {
  const cues: StudioNarrationCue[] = [];
  let end = 0;
  for (const anchor of anchors) {
    const offset = narration.indexOf(anchor, end);
    if (
      !studioCueStartsWord(narration, offset) ||
      narration.indexOf(anchor) !== offset ||
      narration.indexOf(anchor, offset + 1) >= 0
    )
      return undefined;
    cues.push({ anchor });
    end = offset + anchor.length;
  }
  const times = cueTimes(narration, cues);
  if (times.some((time, index) => index > 0 && time <= times[index - 1])) return undefined;
  return cues;
}

/** Compile a fully cited draft to one action per exact, increasing spoken anchor. */
export function planDiagram(draft: unknown, source: DiagramSource) {
  const result = DiagramDraftSchema.safeParse(draft);
  if (!result.success) return undefined;
  const { anchors } = result.data;
  const spec = compileSpec(result.data.spec, source);
  if (!spec) return undefined;
  if (spec.beats.length !== anchors.length || !isPlayableDiagram(spec)) return undefined;
  const studioCues = anchorsInOrder(anchors, source.narration);
  if (!studioCues) return undefined;
  return {
    type: 'geometry' as const,
    geometryStudio: { id: DIAGRAM_STUDIO_ID, spec } as const,
    studioCues,
    narration: source.narration,
  };
}
