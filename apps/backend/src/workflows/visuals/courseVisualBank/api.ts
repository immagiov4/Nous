import {
  getResolvedModelConfigForUser,
  resolveAiProviderForSlot,
  resolveImageModelConfig,
} from '../../../config/modelConfig.js';
import type { PostgresWorkflowStore } from '../../persistence/postgresWorkflowStore.js';
import { startWorkflowRun } from '../../runtime/workflowStart.js';
import type { WorkflowRegistry } from '../../shared/definition.js';
import {
  type BankInput,
  BankInputSchema,
  type BankTarget,
  type CourseVisualBank,
  CourseVisualBankSchema,
} from './contracts.js';
import { COURSE_VISUAL_BANK_WORKFLOW_ID, DEFAULT_ATLAS_IMAGE_MODEL } from './workflow.js';

type Identity = Pick<BankTarget, 'courseId' | 'planRevision' | 'projectId' | 'userId'>;
const requestKey = ({ projectId, courseId, planRevision }: Identity) =>
  JSON.stringify([projectId, courseId, planRevision]);

export function createCourseVisualBankApi(
  registry: WorkflowRegistry,
  store: Pick<PostgresWorkflowStore, 'createRun' | 'getRunByRequestKey'>
) {
  const lookup = (target: Identity) =>
    store.getRunByRequestKey({
      requestKey: requestKey(target),
      userId: target.userId,
      workflowId: COURSE_VISUAL_BANK_WORKFLOW_ID,
    });
  const inspect = async (target: Identity) => {
    const run = await lookup(target);
    return {
      status: run?.status ?? 'missing',
      runId: run?.id,
      output: run?.status === 'completed' ? CourseVisualBankSchema.parse(run.output) : null,
    };
  };
  return {
    async start(input: BankInput, modelProfileId?: string) {
      const plan = BankInputSchema.parse(input);
      const existing = await lookup(plan);
      if (existing) return { created: false, run: existing };
      const models = await getResolvedModelConfigForUser({ modelProfileId });
      const image = resolveImageModelConfig(models);
      const key = requestKey(plan);
      return startWorkflowRun({
        configOverride: {
          textProvider: resolveAiProviderForSlot(models, 'scene'),
          imageModel: image.provider === 'openai' ? image.model : DEFAULT_ATLAS_IMAGE_MODEL,
        },
        idempotencyInput: key,
        dedupeKey: key,
        input: plan,
        projectId: plan.projectId,
        registry,
        requestKey: key,
        store,
        userId: plan.userId,
        workflowId: COURSE_VISUAL_BANK_WORKFLOW_ID,
      });
    },
    lookup: inspect,
    async read(target: Identity): Promise<CourseVisualBank | null> {
      return (await inspect(target)).output;
    },
  };
}
