import {
  getResolvedModelConfigForUser,
  resolveAiProviderForSlot,
  resolveImageModelConfig,
} from '../../../config/modelConfig.js';
import { openAIImageAvailability } from '../../../services/visuals/imageClient.js';
import type { PostgresWorkflowStore } from '../../persistence/postgresWorkflowStore.js';
import { startWorkflowRun } from '../../runtime/workflowStart.js';
import type { WorkflowRegistry } from '../../shared/definition.js';
import type { WorkflowRun } from '../../shared/types.js';
import {
  type BankInput,
  BankInputSchema,
  type BankRecovery,
  type BankTarget,
  type CourseVisualBank,
  CourseVisualBankSchema,
  RecoverableBankInputSchema,
} from './contracts.js';
import { COURSE_VISUAL_BANK_WORKFLOW_ID, DEFAULT_ATLAS_IMAGE_MODEL } from './workflow.js';

type Identity = Pick<
  BankTarget,
  'courseId' | 'planRevision' | 'projectId' | 'targetLanguage' | 'userId'
>;

export function createCourseVisualBankApi(
  registry: WorkflowRegistry,
  store: Pick<PostgresWorkflowStore, 'createRun' | 'getRunByRequestKey'>,
  recoveryOptions: {
    imageAvailability?: typeof openAIImageAvailability;
    readRecovery?: (run: WorkflowRun) => Promise<BankRecovery | undefined>;
  } = {}
) {
  const lookupRun = (target: Identity, key: string) =>
    store.getRunByRequestKey({
      requestKey: key,
      userId: target.userId,
      workflowId: COURSE_VISUAL_BANK_WORKFLOW_ID,
    });
  const lookupInitial = async (target: Identity) => {
    const identity = [target.projectId, target.courseId, target.planRevision];
    const key = JSON.stringify(identity);
    const run = await lookupRun(target, key);
    const english = /^(?:english|en(?:-[a-z0-9]+)*)$/iu.test(target.targetLanguage.trim());
    if (
      run?.status !== 'completed' ||
      english ||
      registry.resolve(COURSE_VISUAL_BANK_WORKFLOW_ID, run.definitionHash)?.compatibilityId !==
        'course-visual-bank-v1'
    )
      return { key, run };

    // The historical run owns its request key and cannot supply localized passage subjects.
    const localizedKey = JSON.stringify([...identity, 'localized-subjects']);
    return { key: localizedKey, run: await lookupRun(target, localizedKey) };
  };
  const lookup = async (target: Identity) => {
    let { key, run } = await lookupInitial(target);
    let output: CourseVisualBank | null = null;
    while (run) {
      if (run.status === 'completed') output = CourseVisualBankSchema.parse(run.output);
      const successorKey = JSON.stringify([
        target.projectId,
        target.courseId,
        target.planRevision,
        run.id,
      ]);
      const successor = await lookupRun(target, successorKey);
      if (!successor) break;
      key = successorKey;
      run = successor;
    }
    return { key, run, output };
  };
  const inspect = async (target: Identity) => {
    const { run, output } = await lookup(target);
    return { status: run?.status ?? 'missing', runId: run?.id, output };
  };
  return {
    async start(input: BankInput, modelProfileId?: string) {
      const plan = BankInputSchema.parse(input);
      const { key, run: existing, output } = await lookup(plan);
      const imageEnabled =
        (recoveryOptions.imageAvailability ?? openAIImageAvailability)() === 'enabled';
      const retryDisabled =
        existing?.status === 'completed' &&
        imageEnabled &&
        output?.entries.some(entry => entry.fallbackReason === 'image-disabled');
      const retryTerminal =
        existing && ['failed', 'cancelled', 'expired'].includes(existing.status);
      if (existing && !retryTerminal && !retryDisabled) return { created: false, run: existing };
      const inherited = existing && RecoverableBankInputSchema.parse(existing.input).recovery;
      const saved =
        existing && retryTerminal ? await recoveryOptions.readRecovery?.(existing) : undefined;
      const previous = retryDisabled
        ? (output?.entries ?? [])
        : (inherited?.entries ?? output?.entries ?? []);
      const entries = new Map(previous.map(entry => [entry.briefId, entry]));
      for (const entry of saved?.entries ?? []) entries.set(entry.briefId, entry);
      const recovery =
        saved?.complete || entries.size > 0
          ? {
              entries: [...entries.values()],
              complete: Boolean(saved?.complete || inherited?.complete || output),
            }
          : undefined;
      const requestKey = existing
        ? JSON.stringify([plan.projectId, plan.courseId, plan.planRevision, existing.id])
        : key;
      const models = await getResolvedModelConfigForUser({ modelProfileId });
      const image = resolveImageModelConfig(models);
      return startWorkflowRun({
        configOverride: {
          textProvider: resolveAiProviderForSlot(models, 'scene'),
          imageModel: image.provider === 'openai' ? image.model : DEFAULT_ATLAS_IMAGE_MODEL,
        },
        idempotencyInput: requestKey,
        dedupeKey: requestKey,
        input: { ...plan, recovery },
        projectId: plan.projectId,
        registry,
        requestKey,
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
