import { cueTimes, type StudioNarrationCue } from '../lessonSceneAnimation';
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

function containsValue(quote: string, value: string) {
  const excerpt = normalize(quote);
  const literal = normalize(value);
  for (
    let start = excerpt.indexOf(literal);
    start >= 0;
    start = excerpt.indexOf(literal, start + 1)
  ) {
    const left = excerpt[start - 1] ?? '';
    const right = excerpt[start + literal.length] ?? '';
    // A stated suffix can match its full IPv4 value. The last digit still needs a boundary.
    const numericSuffix = /^[./]\d/u.test(literal);
    if (
      (!token.test(left) || numericSuffix) &&
      !token.test(right) &&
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
  return isQuoted(citation, source) && containsValue(citation.quote, literal);
}

function boardNode(node: BoardDraft['nodes'][number], source: DiagramSource) {
  const { name, address, ports, ...data } = node;
  if (/[\r\n]|(?:\d{1,3}\.){3}\d{1,3}/u.test(name.value)) return undefined;
  if (!isCited(name, source, name.value)) return undefined;
  if (address && !isCited(address, source, address.value)) return undefined;
  if (address && !containsValue(address.quote, name.value)) return undefined;
  for (const port of ports ?? []) {
    if (!isCited(port.address, source, port.address.value)) return undefined;
    if (!containsValue(port.address.quote, name.value)) return undefined;
  }
  return {
    ...data,
    label: address ? copy.nodeAddress(name.value, address.value) : name.value,
    ports: ports?.map(port => ({
      region: port.region,
      label: copy.portAddress(port.address.value),
    })),
  };
}

function compileBoard(spec: BoardDraft, source: DiagramSource): DiagramSpec | undefined {
  const { nodes, regions, links, packetDestination, ...data } = spec;
  if (regions.some(({ name }) => !isCited(name, source, name.value))) return undefined;
  if (links.some(({ evidence }) => !isQuoted(evidence, source))) return undefined;
  if (packetDestination && !isCited(packetDestination, source, packetDestination.value))
    return undefined;
  const compiled = nodes.map(node => boardNode(node, source));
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
      offset < 0 ||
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
