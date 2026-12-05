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
  BankInputSchema,
  type BankRecovery,
  type BankStartInput,
  type CourseVisualBank,
  CourseVisualBankSchema,
  hasRecoverableImageFallback,
  RecoverableBankInputSchema,
} from './contracts.js';
import { COURSE_VISUAL_BANK_WORKFLOW_ID, DEFAULT_ATLAS_IMAGE_MODEL } from './workflow.js';

type Identity = Pick<
  BankStartInput,
  'courseId' | 'incarnationId' | 'planRevision' | 'projectId' | 'targetLanguage' | 'userId'
>;

export function createCourseVisualBankApi(
  registry: WorkflowRegistry,
  store: Pick<PostgresWorkflowStore, 'createRun' | 'getRunByRequestKey'>,
  recoveryOptions: {
    imageAvailability?: typeof openAIImageAvailability;
    readRecovery?: (run: WorkflowRun) => Promise<BankRecovery | undefined>;
  } = {}
) {
  const lookup = async (target: Identity) => {
    const { incarnationId } = target;
    const historicalIdentity = [target.projectId, target.courseId, target.planRevision];
    const identity = [incarnationId, ...historicalIdentity];
    const lookupRun = (key: string) =>
      store.getRunByRequestKey({
        requestKey: key,
        userId: target.userId,
        workflowId: COURSE_VISUAL_BANK_WORKFLOW_ID,
        project: { projectId: target.projectId, incarnationId },
      });

    let requestKey = JSON.stringify(identity);
    // Historical keys are only valid while their runs are still linked to this project.
    let run =
      (await lookupRun(requestKey)) ?? (await lookupRun(JSON.stringify(historicalIdentity)));
    let legacy: WorkflowRun | undefined;
    const english = /^(?:english|en(?:-[a-z0-9]+)*)$/iu.test(target.targetLanguage.trim());
    if (
      run?.status === 'completed' &&
      !english &&
      registry.resolve(COURSE_VISUAL_BANK_WORKFLOW_ID, run.definitionHash)?.compatibilityId ===
        'course-visual-bank-v1'
    ) {
      legacy = run;
      if (legacy.requestKey === requestKey) {
        requestKey = JSON.stringify([...identity, legacy.id]);
        run = await lookupRun(requestKey);
      } else {
        run = null;
      }
      run ??= await lookupRun(JSON.stringify([...historicalIdentity, 'localized-subjects']));
    }

    let output: CourseVisualBank | null = null;
    while (run) {
      if (run.status === 'completed') output = CourseVisualBankSchema.parse(run.output);
      requestKey = JSON.stringify([...identity, run.id]);
      const successor =
        (await lookupRun(requestKey)) ??
        (await lookupRun(JSON.stringify([...historicalIdentity, run.id])));
      if (!successor) break;
      run = successor;
    }
    return { requestKey, run, output, legacy };
  };
  const inspect = async (target: Identity) => {
    const { run, output } = await lookup(target);
    return { status: run?.status ?? 'missing', runId: run?.id, output };
  };
  return {
    async start(input: BankStartInput, modelProfileId?: string) {
      const { incarnationId, ...bankInput } = input;
      const plan = BankInputSchema.parse(bankInput);
      const {
        requestKey,
        run: existing,
        output,
        legacy,
      } = await lookup({
        ...plan,
        incarnationId,
      });
      const imageEnabled =
        (recoveryOptions.imageAvailability ?? openAIImageAvailability)() === 'enabled';
      const retryUnavailable =
        existing?.status === 'completed' &&
        imageEnabled &&
        output?.entries.some(hasRecoverableImageFallback);
      const retryTerminal =
        existing && ['failed', 'cancelled', 'expired'].includes(existing.status);
      if (existing && !retryTerminal && !retryUnavailable) return { created: false, run: existing };
      const inherited = existing && RecoverableBankInputSchema.parse(existing.input).recovery;
      const saved =
        existing && retryTerminal ? await recoveryOptions.readRecovery?.(existing) : undefined;
      const previous = retryUnavailable ? output?.entries : (inherited?.entries ?? output?.entries);
      const legacyRejections =
        legacy && !existing
          ? CourseVisualBankSchema.parse(legacy.output).entries.filter(
              entry => entry.status === 'dropped' && entry.luna?.verdict === 'drop'
            )
          : [];
      const entries = new Map((previous ?? legacyRejections).map(entry => [entry.briefId, entry]));
      for (const entry of saved?.entries ?? []) entries.set(entry.briefId, entry);
      const recovery =
        saved?.complete || entries.size > 0
          ? {
              entries: [...entries.values()],
              complete: Boolean(saved?.complete || inherited?.complete || output),
            }
          : undefined;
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
        store: { createRun: run => store.createRun(run, incarnationId) },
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
