import { fanOut, sequence, step, workflow } from '../../shared/definition.js';
import {
  type BankConfig,
  BankConfigSchema,
  type BankInput,
  BankInputSchema,
  courseVisualBankSchemas,
  plannerCheckpointSchema,
} from './contracts.js';
import { packBank, planBank } from './planning.js';
import { renderBatch } from './renderBatch.js';
import type { BankContext, CourseVisualBankServices } from './services.js';

export const COURSE_VISUAL_BANK_WORKFLOW_ID = 'course-visual-bank';
export const DEFAULT_ATLAS_IMAGE_MODEL = 'gpt-image-2.6-sunburst';

export function createCourseVisualBankSteps(localized = true) {
  const {
    PlanSchema,
    PackedSchema,
    BatchInputSchema,
    BatchResultSchema,
    CommitInputSchema,
    CourseVisualBankSchema,
  } = courseVisualBankSchemas(localized);
  const plan = step({
    id: 'plan-visual-briefs',
    inputSchema: BankInputSchema,
    outputSchema: PlanSchema,
    externalEffect: 'provider-with-postprocessing',
    run: (context: BankContext<BankInput>) =>
      planBank(context, {
        planner: plannerCheckpointSchema(localized),
        commons: PlanSchema.shape.entries.element,
      }),
  });
  const pack = step({
    id: 'pack-atlases',
    inputSchema: PlanSchema,
    outputSchema: PackedSchema,
    run: async (context: Parameters<typeof packBank>[0]) => packBank(context),
  });
  const atlas = step({
    id: 'render-and-review-atlas',
    inputSchema: BatchInputSchema,
    outputSchema: BatchResultSchema,
    externalEffect: 'provider-with-postprocessing',
    run: renderBatch,
  });
  const commit = step<
    typeof CommitInputSchema,
    typeof CourseVisualBankSchema,
    BankConfig,
    CourseVisualBankServices
  >({
    id: 'commit-visual-bank',
    inputSchema: CommitInputSchema,
    outputSchema: CourseVisualBankSchema,
    run: async ({ input }) => {
      const rendered = new Map(
        input.results.flatMap(batch => batch.entries.map(entry => [entry.briefId, entry] as const))
      );
      return {
        courseId: input.target.courseId,
        planRevision: input.target.planRevision,
        atlasCleanup: input.batches.map(({ batchId }) => ({
          batchId,
          cleanup: 'reclaimed' as const,
        })),
        entries: input.entries.map(entry => rendered.get(entry.briefId) ?? entry),
      };
    },
    commit: ({ execution, input, transaction, services }) =>
      services.commitBank({ state: input, runId: execution.runId, transaction }),
  });
  return { plan, pack, atlas, commit };
}

export function createCourseVisualBankWorkflow(executionDefaults: BankConfig, localized = true) {
  const { plan, pack, atlas, commit } = createCourseVisualBankSteps(localized);
  const { PackedSchema, BatchInputSchema, CommitInputSchema, CourseVisualBankSchema } =
    courseVisualBankSchemas(localized);
  const batches = fanOut({
    id: 'process-atlases',
    inputSchema: PackedSchema,
    itemSchema: BatchInputSchema,
    outputSchema: CommitInputSchema,
    failureMode: 'collect',
    inputs: ({ target, batches }) => batches.map(batch => ({ target, batch })),
    keyBy: ({ batch }) => batch.batchId,
    worker: atlas,
    fanIn: (results, input) => ({
      ...input,
      results: results.map(result =>
        result.status === 'completed'
          ? result.output
          : {
              batchId: result.input.batch.batchId,
              owners: [],
              entries: result.input.batch.briefs.map(brief => ({
                ...brief,
                status: 'failed' as const,
                fallbackReason: 'atlas-failed' as const,
              })),
            }
      ),
    }),
  });
  return workflow({
    id: COURSE_VISUAL_BANK_WORKFLOW_ID,
    compatibilityId: localized ? 'course-visual-bank-v2' : 'course-visual-bank-v1',
    inputSchema: BankInputSchema,
    outputSchema: CourseVisualBankSchema,
    configSchema: BankConfigSchema,
    executionDefaults,
    root: sequence({
      id: 'build-visual-bank',
      nodes: [plan, pack, batches, commit] as const,
    }),
  });
}
