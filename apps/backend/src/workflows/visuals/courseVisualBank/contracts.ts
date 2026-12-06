import { ImageProvenanceSchema } from '@shared/lesson/imageProvenance';
import { ProjectAssetRefSchema } from '@shared/project/projectAssetRefSchema';
import * as z from 'zod';
import {
  LegacyWikipediaEditionSchema,
  WikipediaEditionSchema,
} from '../../../services/visuals/commonsImageSearch.js';
import { WorkflowExecutionDefaultsSchema } from '../../shared/config.js';

const text = z.string().min(1).regex(/\S/u);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const gridLayout = z.enum(['4x4', '4x3', '3x3']);
const fallback = z.enum(['none', 'simple_diagram']);
const target = z.object({
  courseId: text,
  planRevision: z.number().int().nonnegative(),
  projectId: text,
  targetLanguage: text,
  userId: text,
});
export const BankInputSchema = target.extend({
  lessons: z.array(
    z.object({
      lessonId: text,
      description: z.string(),
      keyConcepts: z.array(z.string()),
      guidingQuestions: z.array(z.string()),
      sourceUrls: z.array(z.string()),
      hasSourceImage: z.boolean(),
    })
  ),
});
export const BankConfigSchema = WorkflowExecutionDefaultsSchema.extend({
  imageModel: text,
  textProvider: z.enum(['openrouter', 'codex']),
});
const LegacyPlannerOutputSchema = z.object({
  briefs: z.array(
    z.object({
      lessonId: text,
      route: z.enum(['none', 'simple_diagram', 'commons', 'generated']),
      fallbackRoute: fallback,
      reason: text,
      subjectEn: z.string(),
      promptEn: z.string(),
      gridLayout,
      commonsQuery: z
        .object({
          subjectTarget: text,
          targetWiki: LegacyWikipediaEditionSchema.nullable(),
          query: text,
        })
        .nullable(),
    })
  ),
});
const legacyBrief = LegacyPlannerOutputSchema.shape.briefs.element;
const currentBrief = legacyBrief.extend({
  commonsQuery: legacyBrief.shape.commonsQuery
    .unwrap()
    .extend({ targetWiki: WikipediaEditionSchema.nullable() })
    .nullable(),
});
const plannerText = { subjectEn: text, promptEn: text };
const LocalizedPlannerOutputSchema = z.object({
  briefs: z.array(legacyBrief.extend({ subjectTarget: text.optional() })),
});
export const PlannerOutputSchema = z.object({
  briefs: z.array(currentBrief.extend({ subjectTarget: text.optional() })),
});
export const NewPlannerOutputSchema = z.object({
  briefs: z.array(PlannerOutputSchema.shape.briefs.element.extend(plannerText)),
});
export const plannerResponseSchema = (allowSimpleEdition: boolean) =>
  z.object({
    briefs: z.array(
      (allowSimpleEdition ? currentBrief : legacyBrief).extend({
        ...plannerText,
        subjectTarget: text,
      })
    ),
  });
export const plannerCheckpointSchema = (localized: boolean, allowSimpleEdition: boolean) => {
  if (allowSimpleEdition) return PlannerOutputSchema;
  return localized ? LocalizedPlannerOutputSchema : LegacyPlannerOutputSchema;
};
export const LunaVerdictSchema = z.union([
  z.object({
    verdict: z.literal('keep'),
    suggestedMedium: z.literal('generated'),
    reason: text,
    reasonCode: z.literal('approved'),
    bleedDetected: z.literal(false),
  }),
  z.object({
    verdict: z.literal('drop'),
    suggestedMedium: fallback,
    reason: text,
    reasonCode: z.enum(['accuracy', 'legibility', 'proportionality']),
    bleedDetected: z.literal(false),
  }),
  z.object({
    verdict: z.literal('drop'),
    suggestedMedium: fallback,
    reason: text,
    reasonCode: z.literal('bleed'),
    bleedDetected: z.literal(true),
  }),
]);
const dimensions = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
const approved = dimensions.extend({
  asset: ProjectAssetRefSchema,
  provenance: ImageProvenanceSchema,
});
export const AtlasReceiptSchema = dimensions.extend({
  assetRef: text,
  sha256,
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
});
const legacyEntry = legacyBrief.omit({ commonsQuery: true }).extend({
  briefId: text,
  targetLanguage: text,
  fallbackReason: z
    .enum([
      'source-image',
      'image-disabled',
      'image-missing-key',
      'commons-unavailable',
      'commons-failed',
      'atlas-failed',
      'panel-failed',
    ])
    .optional(),
  luna: LunaVerdictSchema.optional(),
});
const localizedEntry = legacyEntry.extend({ subjectTarget: text.optional() });

export function isImageUnavailable(reason: BankEntry['fallbackReason']) {
  return reason === 'image-disabled' || reason === 'image-missing-key';
}

export function hasRecoverableImageFallback(entry: BankEntry) {
  return (
    entry.route === 'generated' &&
    entry.status === 'dropped' &&
    entry.luna?.verdict !== 'drop' &&
    isImageUnavailable(entry.fallbackReason)
  );
}

export function courseVisualBankSchemas(localized = true) {
  const entryFields = localized ? localizedEntry : (legacyEntry as typeof localizedEntry);
  const pendingEntry = entryFields.extend({
    status: z.literal('pending'),
    route: z.literal('generated'),
  });
  const BankEntrySchema = z.discriminatedUnion('status', [
    entryFields.extend({ status: z.literal('ready'), approved }),
    entryFields.extend({ status: z.enum(['pending', 'dropped', 'failed']) }),
  ]);
  const owner = z.object({ assetId: sha256, nodeInstanceId: text });
  const PlanSchema = z.object({
    target,
    entries: z.array(BankEntrySchema),
    owners: z.array(owner),
  });
  const batch = z.object({ batchId: text, gridLayout, briefs: z.array(pendingEntry).min(1) });
  const PackedSchema = PlanSchema.extend({ batches: z.array(batch) });
  const BatchInputSchema = z.object({ target, batch });
  const BatchResultSchema = z.object({
    batchId: text,
    entries: z.array(BankEntrySchema),
    owners: z.array(owner),
  });
  const CommitInputSchema = PackedSchema.extend({ results: z.array(BatchResultSchema) });
  const CourseVisualBankSchema = z.object({
    courseId: text,
    planRevision: z.number().int().nonnegative(),
    entries: z.array(BankEntrySchema),
    atlasCleanup: z.array(z.object({ batchId: text, cleanup: z.literal('reclaimed') })),
  });
  return {
    batch,
    pendingEntry,
    BankEntrySchema,
    PlanSchema,
    PackedSchema,
    BatchInputSchema,
    BatchResultSchema,
    CommitInputSchema,
    CourseVisualBankSchema,
  };
}
export const {
  BankEntrySchema,
  PlanSchema,
  BatchInputSchema,
  BatchResultSchema,
  CommitInputSchema,
  CourseVisualBankSchema,
} = courseVisualBankSchemas();

const BankRecoverySchema = z.object({ entries: z.array(BankEntrySchema), complete: z.boolean() });
export type BankRecovery = z.infer<typeof BankRecoverySchema>;
export const RecoverableBankInputSchema = BankInputSchema.extend({
  recovery: BankRecoverySchema.optional(),
});
export type RecoverableBankInput = z.infer<typeof RecoverableBankInputSchema>;
export type BankEntry = z.infer<typeof BankEntrySchema>;
export type BankTarget = z.infer<typeof target>;
export type BankInput = z.infer<typeof BankInputSchema>;
export type BankStartInput = BankInput & { incarnationId: string };
export type BankConfig = z.infer<typeof BankConfigSchema>;
export type CourseVisualBank = z.infer<typeof CourseVisualBankSchema>;
export type AtlasReceipt = z.infer<typeof AtlasReceiptSchema>;
export type AtlasBatch = z.infer<typeof BatchInputSchema>['batch'];
export type PendingAtlasBrief = AtlasBatch['briefs'][number];
export type LunaVerdict = z.infer<typeof LunaVerdictSchema>;
export type PlannerBrief = z.infer<typeof PlannerOutputSchema>['briefs'][number];
export type ApprovedVisual = z.infer<typeof approved>;
