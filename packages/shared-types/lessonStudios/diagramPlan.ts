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

function containsBoundedValue(excerpt: string, literal: string, lower = 0, upper = excerpt.length) {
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
      return true;
  }
  return false;
}

function isQuoted({ source: field, quote }: Citation, source: DiagramSource) {
  return source[field].includes(quote);
}

function isCited(citation: Citation, source: DiagramSource, literal: string) {
  const text = source[citation.source];
  const quote = normalize(citation.quote);
  const value = normalize(literal);
  for (
    let start = text.indexOf(citation.quote);
    start >= 0;
    start = text.indexOf(citation.quote, start + 1)
  ) {
    const before = normalize(text.slice(0, start));
    const after = normalize(text.slice(start + citation.quote.length));
    if (
      containsBoundedValue(
        before + quote + after,
        value,
        before.length,
        before.length + quote.length
      )
    )
      return true;
  }
  return false;
}

function boardNode(
  node: BoardDraft['nodes'][number],
  source: DiagramSource,
  portLabels: ReadonlyMap<string, string>
) {
  const { name, address, ports, ...data } = node;
  if (/[\r\n]|(?:\d{1,3}\.){3}\d{1,3}/u.test(name.value)) return undefined;
  if (!isCited(name, source, name.value)) return undefined;
  if (address && !isCited(address, source, address.value)) return undefined;
  if (address && !isCited(address, source, name.value)) return undefined;
  for (const port of ports ?? []) {
    if (!isCited(port.address, source, port.address.value)) return undefined;
    if (!isCited(port.address, source, name.value)) return undefined;
  }
  return {
    ...data,
    label: address ? copy.nodeAddress(name.value, address.value) : name.value,
    ports: ports?.map(port => ({
      region: port.region,
      label: portLabels.get(port.address.value) ?? port.address.value,
    })),
  };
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
  if (regions.some(({ name }) => !isCited(name, source, name.value))) return undefined;
  if (links.some(({ evidence }) => !isQuoted(evidence, source))) return undefined;
  if (packetDestination && !isCited(packetDestination, source, packetDestination.value))
    return undefined;
  const portLabels = distinctPortLabels(nodes);
  const compiled = nodes.map(node => boardNode(node, source, portLabels));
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
  if (spec.octets.some(octet => !isCited(octet, source, copy.octet(octet.value)))) return undefined;
  if (spec.beats.some(({ prefix }) => !isCited(prefix, source, copy.prefix(prefix.value))))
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
