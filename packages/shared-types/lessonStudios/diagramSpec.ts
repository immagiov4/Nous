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
        regions: z.array(id),
        ports: z.array(z.strictObject({ region: id, address: citedAddress })).optional(),
      })
    )
    .min(1),
  links: z.array(z.strictObject({ ...link.shape, evidence: z.strictObject(citation) })),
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

function hasValidBoardReferences(spec: DiagramBoard) {
  if (![spec.regions, spec.nodes, spec.links].every(hasUniqueIds)) return false;
  const regions = new Set(spec.regions.map(region => region.id));
  const regionPosition = new Map(spec.regions.map((region, index) => [region.id, index]));
  const nodes = new Set(spec.nodes.map(node => node.id));
  const links = new Map(spec.links.map(link => [link.id, link]));
  if (
    spec.nodes.some(
      node =>
        node.regions.some(region => !regions.has(region)) ||
        (regions.size > 0 && node.regions.length === 0) ||
        node.regions.length > 2 ||
        (node.regions.length === 2 &&
          Math.abs(
            (regionPosition.get(node.regions[0]) ?? 0) - (regionPosition.get(node.regions[1]) ?? 0)
          ) !== 1) ||
        new Set(node.regions).size !== node.regions.length ||
        node.ports?.some(port => !node.regions.includes(port.region)) ||
        new Set(node.ports?.map(port => port.region)).size !== (node.ports?.length ?? 0)
    )
  )
    return false;
  if (
    spec.links.some(link => link.from === link.to || !nodes.has(link.from) || !nodes.has(link.to))
  )
    return false;
  let previousHop: string | undefined;
  const recipients = new Map<string, string>();
  for (const beat of spec.beats) {
    if (beat.kind === 'focus') {
      if (!nodes.has(beat.node)) return false;
      continue;
    }
    const link = links.get(beat.link);
    if (!link) return false;
    if (beat.kind === 'packet') {
      if (!spec.packetDestination || (previousHop && link.from !== previousHop)) return false;
      const target = spec.nodes.find(node => node.id === link.to);
      if (!target) return false;
      const name = target.label.split('\n', 1)[0];
      const other = recipients.get(name);
      if (other && other !== target.id) return false;
      recipients.set(name, target.id);
      previousHop = link.to;
    }
  }
  return Boolean(spec.packetDestination) === Boolean(previousHop);
}

export function isPlayableDiagram(spec: DiagramSpec): boolean {
  if (spec.kind === 'board') {
    return (
      spec.beats.every((beat, index) => {
        const previous = spec.beats[index - 1];
        if (!previous || previous.kind !== beat.kind) return true;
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
