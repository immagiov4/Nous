import * as z from 'zod';
import {
  AI_ILLUSTRATION_CREDIT,
  CommonsImageCreditSchema,
  GeneratedImageProvenanceSchema,
} from '../lesson/imageProvenance';

export const IMAGE_CREDIT_FONT_PX = 11;
export const IMAGE_CREDIT_LINE_PX = 16;

const unit = z.number().min(0).max(1);
const point = z.tuple([unit, unit]);
const region = z.object({ x: unit, y: unit, w: unit.gt(0), h: unit.gt(0) });
const beats = z.array(
  z.object({
    at: z.string().regex(/^b[1-9]\d*$/u),
    label: z.string().min(1).regex(/\S/u).optional(),
    region: region.optional(),
    showOverlay: z.boolean().optional(),
  })
);

export const ImageAnnotationDraftSchema = z.object({
  title: z.string().min(1).regex(/\S/u),
  alt: z.string().min(1).regex(/\S/u),
  overlay: z
    .object({
      type: z.literal('vanishing-lines'),
      point,
      from: z.array(point).min(2),
    })
    .optional(),
  beats: beats.max(4),
});

export function isCommonsLink(value: string): boolean {
  const url = URL.parse(value);
  return Boolean(
    url?.origin === 'https://commons.wikimedia.org' &&
      !url.username &&
      !url.password &&
      url.pathname.startsWith('/wiki/File:')
  );
}

const imageDimensions = {
  width: z.number().int().positive(),
  height: z.number().int().positive(),
};

const commonsImageAnnotateSpec = ImageAnnotationDraftSchema.extend({
  image: CommonsImageCreditSchema.extend(imageDimensions),
});

/** Durable definitions before static illustrations require at least one beat. */
export const NonemptyImageAnnotationBeatsSchema = beats.min(1).max(4);
export const CommonsImageAnnotateStoredSpecSchema = commonsImageAnnotateSpec.extend({
  beats: NonemptyImageAnnotationBeatsSchema,
});

export const ImageAnnotateStoredSpecSchema = ImageAnnotationDraftSchema.extend({
  image: z.discriminatedUnion('kind', [
    commonsImageAnnotateSpec.shape.image.extend({
      kind: z.literal('commons').optional(),
    }),
    GeneratedImageProvenanceSchema.extend(imageDimensions),
  ]),
});

export const ImageAnnotationSchema = ImageAnnotateStoredSpecSchema.extend({
  image: ImageAnnotateStoredSpecSchema.shape.image.transform((image): ImageAnnotateSpec['image'] =>
    image.kind === 'generated' ? { ...image, credit: AI_ILLUSTRATION_CREDIT } : image
  ),
});

export function isValidImageAnnotation(spec: z.infer<typeof ImageAnnotateStoredSpecSchema>) {
  return spec.beats.every(beat => {
    const { region } = beat;
    return (
      (!beat.showOverlay || Boolean(spec.overlay)) &&
      (!region || (region.x + region.w <= 1.000001 && region.y + region.h <= 1.000001))
    );
  });
}

export const ImageAnnotateSpecSchema = ImageAnnotationSchema.refine(
  isValidImageAnnotation,
  'Annotations must stay in the image and reference available guides.'
);

export type ImageAnnotateSpec = z.infer<typeof ImageAnnotateStoredSpecSchema>;
