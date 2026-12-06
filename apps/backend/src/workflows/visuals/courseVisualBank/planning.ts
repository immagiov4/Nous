import type { z } from 'zod';
import { failPermanently } from '../../runtime/retryPolicy.js';
import { ATLAS_GRID } from './atlas.js';
import {
  type BankEntry,
  type BankInput,
  hasRecoverableImageFallback,
  NewPlannerOutputSchema,
  type PendingAtlasBrief,
  PlannerOutputSchema,
  type PlanSchema,
  type RecoverableBankInput,
} from './contracts.js';
import {
  type BankContext,
  requireProviderEffect,
  retryBankFailure,
  stageBankCrop,
} from './services.js';

function orderedBriefs(input: BankInput, output: unknown) {
  const { briefs } = PlannerOutputSchema.parse(output);
  const byLesson = new Map<string, typeof briefs>();
  const lessonIds = new Set(input.lessons.map(lesson => lesson.lessonId));
  for (const brief of briefs) {
    const lessonBriefs = byLesson.get(brief.lessonId) ?? [];
    if (!lessonIds.has(brief.lessonId) || lessonBriefs.length === 2) {
      throw failPermanently({
        code: 'invalid_course_visual_briefs',
        message: 'Visual briefs do not match the course plan.',
      });
    }
    lessonBriefs.push(brief);
    byLesson.set(brief.lessonId, lessonBriefs);
  }
  return input.lessons.flatMap(lesson =>
    (byLesson.get(lesson.lessonId) ?? []).map(({ commonsQuery, ...brief }, index) => ({
      hasSourceImage: lesson.hasSourceImage,
      brief: { ...brief, commonsQuery },
      entry: {
        ...brief,
        briefId: JSON.stringify([brief.lessonId, index]),
        targetLanguage: input.targetLanguage,
        status: 'pending' as const,
      },
    }))
  );
}

export async function planBank(
  context: BankContext<RecoverableBankInput>,
  schemas: {
    planner: z.ZodType<z.infer<typeof PlannerOutputSchema>>;
    allowSimpleEdition: boolean;
    commons: typeof PlanSchema.shape.entries.element;
  }
): Promise<z.infer<typeof PlanSchema>> {
  const { input, services, signal, execution, config } = context;
  const { lessons, recovery, ...target } = input;
  if (recovery?.complete) {
    return { target, entries: recovery.entries.map(resetUnavailableImage), owners: [] };
  }
  const recoveredEntries = new Map(recovery?.entries.map(entry => [entry.briefId, entry]));
  const providerEffect = requireProviderEffect(context);
  if (new Set(lessons.map(lesson => lesson.lessonId)).size !== lessons.length) {
    throw failPermanently({
      code: 'duplicate_course_visual_lesson',
      message: 'Each lesson in the course plan must have a unique ID.',
    });
  }
  const response = await providerEffect.run({
    key: 'plan',
    operation: async () => {
      try {
        return NewPlannerOutputSchema.parse(
          lessons.length === 0
            ? { briefs: [] }
            : schemas.planner.parse(
                await services.plan(
                  { ...target, lessons },
                  signal,
                  config.textProvider,
                  schemas.allowSimpleEdition
                )
              )
        );
      } catch (error) {
        return retryBankFailure(error, signal, 'course_visual_planner_failed');
      }
    },
    outputSchema: schemas.planner,
  });
  const entries: BankEntry[] = [];
  for (const { hasSourceImage, brief, entry } of orderedBriefs(input, response)) {
    if (hasSourceImage) {
      entries.push({
        ...entry,
        route: 'none',
        status: 'dropped',
        fallbackRoute: 'none',
        fallbackReason: 'source-image',
      });
      continue;
    }
    const recovered = recoveredEntries.get(entry.briefId);
    if (recovered?.route === entry.route && recovered.subjectEn === entry.subjectEn) {
      entries.push(resetUnavailableImage(recovered));
      continue;
    }
    if (brief.route === 'commons') {
      entries.push(
        await providerEffect.run({
          key: `commons:${entry.briefId}`,
          outputSchema: schemas.commons,
          operation: async (): Promise<BankEntry> => {
            const startedAt = performance.now();
            const diagnostic = {
              runId: execution.runId,
              courseId: target.courseId,
              briefId: entry.briefId,
              route: 'commons' as const,
            };
            try {
              const approved = await services.resolveCommons({
                brief,
                target,
                provider: config.textProvider,
                stage: crop => stageBankCrop(context, target, entry.briefId, crop),
                signal,
              });
              services.observe({
                ...diagnostic,
                event: 'commons-resolved',
                durationMs: performance.now() - startedAt,
                ...(approved ? {} : { reason: 'commons-unavailable' }),
              });
              return approved
                ? { ...entry, approved, status: 'ready' }
                : { ...entry, status: 'dropped', fallbackReason: 'commons-unavailable' };
            } catch {
              signal.throwIfAborted();
              services.observe({
                ...diagnostic,
                event: 'commons-failed',
                durationMs: performance.now() - startedAt,
                reason: 'commons-failed',
              });
              return { ...entry, status: 'failed', fallbackReason: 'commons-failed' };
            }
          },
        })
      );
    } else {
      entries.push(brief.route === 'generated' ? entry : { ...entry, status: 'dropped' });
    }
  }
  return {
    target,
    entries,
    owners: entries.flatMap(entry =>
      entry.status === 'ready' &&
      !recovery?.entries.some(
        saved => saved.status === 'ready' && saved.approved.asset.id === entry.approved.asset.id
      )
        ? [{ assetId: entry.approved.asset.id, nodeInstanceId: execution.nodeInstanceId }]
        : []
    ),
  };
}

function resetUnavailableImage(entry: BankEntry): BankEntry {
  return hasRecoverableImageFallback(entry)
    ? { ...entry, status: 'pending', fallbackReason: undefined }
    : entry;
}

export function packBank({ input, services }: BankContext<z.infer<typeof PlanSchema>>) {
  const availability = services.imageAvailability();
  const gridLayout = '4x4';
  const { columns, rows } = ATLAS_GRID[gridLayout];
  const batches: {
    batchId: string;
    gridLayout: BankEntry['gridLayout'];
    briefs: PendingAtlasBrief[];
  }[] = [];
  const entries = input.entries.map((entry): BankEntry => {
    if (entry.route !== 'generated' || entry.status !== 'pending') return entry;
    if (availability !== 'enabled') {
      return {
        ...entry,
        status: 'dropped',
        fallbackReason: availability === 'disabled' ? 'image-disabled' : 'image-missing-key',
      };
    }
    const last = batches.at(-1);
    const pending = { ...entry, gridLayout, status: 'pending', route: 'generated' } as const;
    if (last && last.briefs.length < columns * rows) {
      last.briefs.push(pending);
    } else {
      batches.push({
        batchId: String(batches.length + 1),
        gridLayout,
        briefs: [pending],
      });
    }
    return pending;
  });
  return { ...input, entries, batches };
}
