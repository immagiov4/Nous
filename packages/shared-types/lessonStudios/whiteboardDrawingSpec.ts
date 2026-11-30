import * as z from 'zod';
import { studioEntityId as id, NEUTRAL_DIAGRAM_ICON } from './geometryStudioSpec';

const gridLimit = 48;
const MAX_PARTS = 32;
const MAX_BEATS = 12;
const MAX_VERTICES = 16;
const text = z.string().min(1).max(128);
const coordinate = z.number().min(-gridLimit).max(gridLimit);
const point = z.tuple([coordinate, coordinate]);
const radius = z.number().positive().max(gridLimit);
const points = z.array(point).min(2).max(MAX_VERTICES);
const fields = {
  id,
  color: z.enum(['ink', 'accent', 'quiet', 'focus']).optional(),
  fill: z.enum(['paper', 'tint', 'black', 'white']).optional(),
};
const part = z.discriminatedUnion('kind', [
  z.object({ ...fields, kind: z.literal('point'), at: point }),
  z.object({
    ...fields,
    kind: z.enum(['segment', 'line', 'ray', 'rect']),
    from: point,
    to: point,
    clip: z.object({ center: point, radius }).optional(),
  }),
  z.object({
    ...fields,
    kind: z.enum(['curve', 'polyline', 'arrow', 'triangle', 'polygon']),
    points,
    travel: z.boolean().optional(),
  }),
  z.object({
    ...fields,
    kind: z.enum(['circle', 'ellipse', 'arc']),
    at: point,
    rx: radius,
    ry: radius.optional(),
    arc: point.optional(),
  }),
  z.object({
    ...fields,
    kind: z.enum(['tick', 'parallel', 'perpendicular', 'angle']),
    arms: z.tuple([point, point, point]),
    other: z.tuple([point, point]).optional(),
  }),
  z.object({
    ...fields,
    kind: z.literal('icon'),
    at: point,
    keyword: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
    size: radius.optional(),
  }),
  z.object({
    ...fields,
    kind: z.enum(['label', 'tag']),
    at: point,
    text,
    prefer: z.enum(['above', 'below', 'left', 'right', 'center']).optional(),
    align: z.enum(['middle', 'start']).optional(),
    emphasize: z.boolean().optional(),
  }),
]);

export const WhiteboardDrawingSpecSchema = z.object({
  kind: z.literal('drawing'),
  title: text,
  world: z.tuple([radius, radius]),
  parts: z.array(part).min(1).max(MAX_PARTS),
  beats: z
    .array(
      z.object({
        show: z.array(id).min(1).max(MAX_PARTS),
        hide: z.array(id).max(MAX_PARTS).optional(),
      })
    )
    .min(1)
    .max(MAX_BEATS),
});

export type WhiteboardDrawingSpec = z.infer<typeof WhiteboardDrawingSpecSchema>;

export function drawingPartsAt(spec: WhiteboardDrawingSpec, index: number) {
  const visible = new Set<string>();
  for (const beat of spec.beats.slice(0, Math.max(0, index + 1))) {
    for (const hidden of beat.hide ?? []) visible.delete(hidden);
    for (const shown of beat.show) visible.add(shown);
  }
  return spec.parts.filter(part => visible.has(part.id));
}

export function isPlayableDrawing(spec: WhiteboardDrawingSpec) {
  const parts = new Set(spec.parts.map(part => part.id));
  const visible = new Set<string>();
  const appeared = new Set<string>();
  if (parts.size !== spec.parts.length) return false;
  for (const beat of spec.beats) {
    for (const id of beat.hide ?? []) {
      if (!visible.delete(id)) return false;
    }
    for (const id of beat.show) {
      if (!parts.has(id) || visible.has(id)) return false;
      visible.add(id);
      appeared.add(id);
    }
  }
  return (
    appeared.size === parts.size &&
    spec.parts.some(part => part.kind !== 'icon' || part.keyword !== NEUTRAL_DIAGRAM_ICON)
  );
}
