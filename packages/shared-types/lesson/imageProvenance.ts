import * as z from 'zod';

export const AI_ILLUSTRATION_CREDIT = 'AI illustration' as const;

export const CommonsImageCreditSchema = z.object({
  title: z.string().min(1),
  author: z.string(),
  credit: z.string().optional(),
  attribution: z.string().optional(),
  license: z.string().min(1),
  licenseUrl: z
    .string()
    .regex(/^(?:https:\/\/creativecommons\.org\/(?:licenses|publicdomain)\/[\w/.-]+)?$/u),
  source: z.string().regex(/^https:\/\/commons\.wikimedia\.org\/wiki\/File:[^\s]+$/u),
});

export const GeneratedImageProvenanceSchema = z.object({
  kind: z.literal('generated'),
  provider: z.string().min(1).regex(/\S/u),
  model: z.string().min(1).regex(/\S/u),
  atlasId: z.string().min(1).regex(/\S/u).optional(),
  panelIndex: z.number().int().nonnegative().optional(),
  credit: z.literal(AI_ILLUSTRATION_CREDIT).optional(),
});

export const ImageProvenanceSchema = z.discriminatedUnion('kind', [
  CommonsImageCreditSchema.extend({ kind: z.literal('commons') }),
  GeneratedImageProvenanceSchema,
]);

export type ImageProvenance = z.input<typeof ImageProvenanceSchema>;
