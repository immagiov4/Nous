import * as z from 'zod';
import { studioEntityId as id } from './geometryStudioSpec';

const text = z.string().min(1).regex(/\S/u);
const layout = z.enum(['row', 'column', 'grid', 'radial', 'nested', 'two-sides']);
const mark = z.enum(['circle', 'underline', 'cross-out', 'highlight']);
const shape = z.enum(['text', 'box', 'region']);
const icon = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);

const citation = {
  source: z.enum(['section', 'narration']),
  quote: text,
};
const citedText = z.strictObject({ ...citation, value: text });
const relationCitation = z.strictObject({
  ...citation,
  form: z.enum(['clause', 'row']),
  relation: text,
});

const node = z.object({
  id,
  label: text,
  icon: icon.optional(),
  shape,
  parent: id.optional(),
  layout: layout.optional(),
});
const connection = z.object({
  id,
  from: id,
  to: id,
  arrow: z.boolean(),
  label: text.optional(),
});
const note = z.object({
  id,
  target: id,
  label: text,
  style: z.enum(['callout', 'number']),
});
const beat = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('reveal'), target: id }),
  z.object({ kind: z.literal('emphasis'), target: id, mark }),
  z.object({ kind: z.literal('replace'), target: id, label: text }),
]);

export const WhiteboardSpecSchema = z.object({
  kind: z.literal('whiteboard'),
  title: text,
  layout,
  nodes: z.array(node).min(1),
  links: z.array(connection),
  callouts: z.array(note),
  beats: z.array(beat).min(1),
});

const nodeDraft = node
  .omit({ icon: true })
  .extend({
    label: citedText,
    iconConcept: text.optional(),
    membership: relationCitation.optional(),
  })
  .strict();
const connectionDraft = connection
  .extend({
    label: citedText.optional(),
    evidence: relationCitation,
  })
  .strict();
const noteDraft = note
  .extend({
    label: citedText,
    evidence: relationCitation,
  })
  .strict();
const actionDraft = z.discriminatedUnion('kind', [
  beat.options[0].strict(),
  beat.options[1].extend({ evidence: citedText.optional() }).strict(),
  beat.options[2].extend({ label: citedText, evidence: relationCitation }).strict(),
]);
export const WhiteboardDraftSchema = z.strictObject({
  spec: WhiteboardSpecSchema.extend({
    title: citedText,
    nodes: z.array(nodeDraft).min(1),
    links: z.array(connectionDraft),
    callouts: z.array(noteDraft),
    beats: z.array(actionDraft).min(1),
  }).strict(),
  cues: z.array(z.strictObject({ anchor: text, hold: text.optional() })),
});

export type WhiteboardSpec = z.infer<typeof WhiteboardSpecSchema>;
export type WhiteboardDraft = z.infer<typeof WhiteboardDraftSchema>;
export type WhiteboardNode = z.infer<typeof node>;
