import * as z from 'zod';
import { studioEntityId as id } from './geometryStudioSpec';

const label = z.string().min(1).regex(/\S/u);
const prefix = z.int().min(0).max(32);
const octet = z.int().min(0).max(255);
const ipv4 = z
  .string()
  .regex(/^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u);
const glyph = z.enum(['client', 'printer', 'router', 'server', 'concept']);

const region = z.object({ id, label });
const node = z.object({
  id,
  label,
  glyph,
  regions: z.array(id),
  ports: z.array(z.object({ region: id, label })).optional(),
});
const link = z.object({ id, from: id, to: id });
const boardBeat = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('focus'), node: id }),
  z.object({ kind: z.literal('link'), link: id }),
  z.object({ kind: z.literal('packet'), link: id }),
]);

const DiagramBoardSchema = z.object({
  kind: z.literal('board'),
  title: label,
  regions: z.array(region),
  nodes: z.array(node).min(1),
  links: z.array(link),
  packetDestination: ipv4.optional(),
  beats: z.array(boardBeat).min(1),
});

const DiagramBitStripSchema = z.object({
  kind: z.literal('bit-strip'),
  title: label,
  octets: z.array(octet).length(2),
  beats: z.array(z.object({ prefix, highlight: z.int().min(24).max(31).optional() })).min(1),
});

export const DiagramSpecSchema = z.discriminatedUnion('kind', [
  DiagramBoardSchema,
  DiagramBitStripSchema,
]);
const citation = {
  source: z.enum(['section', 'narration']),
  quote: label,
};
const citedText = z.strictObject({ ...citation, value: label });
const citedAddress = z.strictObject({ ...citation, value: ipv4 });
const relationshipEvidence = z.strictObject(citation);
const DiagramBoardDraftSchema = z.strictObject({
  kind: z.literal('board'),
  title: label,
  regions: z.array(z.strictObject({ id, name: citedText })),
  nodes: z
    .array(
      z.strictObject({
        id,
        name: citedText,
        address: citedAddress.optional(),
        glyph,
        regions: z.array(z.strictObject({ region: id, evidence: relationshipEvidence })),
        ports: z.array(z.strictObject({ region: id, address: citedAddress })).optional(),
      })
    )
    .min(1),
  links: z.array(z.strictObject({ ...link.shape, evidence: relationshipEvidence })),
  packetDestination: citedAddress.optional(),
  beats: z.array(boardBeat).min(1),
});
const DiagramBitStripDraftSchema = z.strictObject({
  kind: z.literal('bit-strip'),
  title: label,
  octets: z.array(z.strictObject({ ...citation, value: octet })).length(2),
  beats: z
    .array(
      z.strictObject({
        prefix: z.strictObject({ ...citation, value: prefix }),
        highlight: z.int().min(24).max(31).optional(),
      })
    )
    .min(1),
});
export const DiagramDraftSchema = z.strictObject({
  spec: z.discriminatedUnion('kind', [DiagramBoardDraftSchema, DiagramBitStripDraftSchema]),
  anchors: z.array(label),
});
export type DiagramDraft = z.infer<typeof DiagramDraftSchema>;
export const DIAGRAM_STUDIO_ID = 'diagram';

export type DiagramSpec = z.infer<typeof DiagramSpecSchema>;
export type DiagramBoard = z.infer<typeof DiagramBoardSchema>;
export type DiagramBitStrip = z.infer<typeof DiagramBitStripSchema>;

export function octetBits(value: number) {
  return value.toString(2).padStart(8, '0');
}

function hasUniqueIds(entries: readonly { id: string }[]) {
  return new Set(entries.map(entry => entry.id)).size === entries.length;
}

export function hasDistinctDiagramNodes(nodes: DiagramBoard['nodes']) {
  const renderedIdentities = nodes.map(({ label, glyph }) => JSON.stringify([label, glyph]));
  return new Set(renderedIdentities).size === renderedIdentities.length;
}

function hasValidMembership(spec: DiagramBoard) {
  const regionPosition = new Map(spec.regions.map((region, index) => [region.id, index]));
  return spec.nodes.every(({ regions, ports }) => {
    if (regions.some(region => !regionPosition.has(region))) return false;
    if (regions.length === 0) return regionPosition.size === 0 && !ports?.length;
    if (regions.length > 2) return false;
    if (regions.length === 2) {
      const first = regionPosition.get(regions[0]) ?? 0;
      const last = regionPosition.get(regions[1]) ?? 0;
      if (Math.abs(first - last) !== 1) return false;
    }
    const portRegions = (ports ?? []).map(port => port.region);
    return (
      new Set(portRegions).size === portRegions.length &&
      portRegions.every(region => regions.includes(region))
    );
  });
}

function hasValidBoardReferences(spec: DiagramBoard) {
  if (![spec.regions, spec.nodes, spec.links].every(hasUniqueIds)) return false;
  if (!hasDistinctDiagramNodes(spec.nodes)) return false;
  if (!hasValidMembership(spec)) return false;
  const nodes = new Map(spec.nodes.map(node => [node.id, node]));
  const links = new Map(spec.links.map(link => [link.id, link]));
  if (spec.nodes.some(node => /[♯♭]/u.test(node.label))) return false;
  const directedPairs = spec.links.map(link => JSON.stringify([link.from, link.to]));
  if (new Set(directedPairs).size !== directedPairs.length) return false;
  if (
    spec.links.some(link => link.from === link.to || !nodes.has(link.from) || !nodes.has(link.to))
  )
    return false;
  if (
    spec.beats.some(beat => (beat.kind === 'focus' ? !nodes.has(beat.node) : !links.has(beat.link)))
  )
    return false;
  return hasValidPacketHops(spec, nodes, links);
}

function hasValidPacketHops(
  spec: DiagramBoard,
  nodes: ReadonlyMap<string, DiagramBoard['nodes'][number]>,
  links: ReadonlyMap<string, DiagramBoard['links'][number]>
) {
  let previousHop: string | undefined;
  const names = spec.nodes.map(node => node.label.split('\n', 1)[0]);
  for (const beat of spec.beats) {
    if (beat.kind !== 'packet') continue;
    const link = links.get(beat.link);
    if (!link || !spec.packetDestination || (previousHop && link.from !== previousHop))
      return false;
    const target = nodes.get(link.to);
    const sender = nodes.get(link.from);
    if (!target || !sender) return false;
    const name = target.label.split('\n', 1)[0];
    if (sender.label.split('\n', 1)[0] === name) return false;
    if (names.indexOf(name) !== names.lastIndexOf(name)) return false;
    previousHop = link.to;
  }
  return Boolean(spec.packetDestination) === Boolean(previousHop);
}

export function isPlayableDiagram(spec: DiagramSpec): boolean {
  if (spec.kind === 'board') {
    return (
      spec.beats.every((beat, index) => {
        const previous = spec.beats[index - 1];
        if (previous?.kind !== beat.kind) return true;
        return beat.kind === 'focus'
          ? previous.kind === 'focus' && previous.node !== beat.node
          : previous.kind !== 'focus' && previous.link !== beat.link;
      }) && hasValidBoardReferences(spec)
    );
  }
  const [left, right] = spec.octets.map(octetBits);
  return spec.beats.every(({ prefix, highlight }, index) => {
    const previous = spec.beats[index - 1];
    if (previous?.prefix === prefix && previous.highlight === highlight) return false;
    return (
      highlight === undefined ||
      (highlight === prefix - 1 && left[highlight - 24] !== right[highlight - 24])
    );
  });
}
