import { createHash } from 'node:crypto';
import type { TransactionSql } from 'postgres';
import type { z } from 'zod';
import type { StageProjectAssetInput } from '../../../projects/assets/projectAsset.js';
import type { GeneratedImageResult } from '../../../services/visuals/imageClient.js';
import { toWorkflowErrorDiagnostic } from '../../diagnostics/workflowErrorDiagnostics.js';
import {
  WorkflowCancellationRequestedError,
  WorkflowLeaseLostError,
} from '../../diagnostics/workflowErrors.js';
import {
  readRetryAfterMs,
  retryOperational,
  WorkflowStepError,
} from '../../runtime/retryPolicy.js';
import type { StepExecutionContext } from '../../shared/types.js';
import type {
  ApprovedVisual,
  AtlasBatch,
  AtlasReceipt,
  BankConfig,
  BankInput,
  BankTarget,
  CommitInputSchema,
  LunaVerdict,
  PlannerBrief,
} from './contracts.js';

interface AtlasScope {
  runId: string;
  batchId: string;
}

export interface BankDiagnostic {
  runId: string;
  courseId: string;
  event: string;
  route?: 'generated' | 'commons';
  batchId?: string;
  briefId?: string;
  panelIndex?: number;
  gridLayout?: AtlasBatch['gridLayout'];
  cropRect?: { x: number; y: number; width: number; height: number };
  requestedModel?: string;
  resolvedModel?: string;
  durationMs?: number;
  costProvenance?:
    | 'provider-reported'
    | 'estimated'
    | 'workflow-ai-usage'
    | 'unavailable'
    | 'reused';
  verdict?: LunaVerdict['verdict'];
  reason?: string;
  approvalRate?: number;
  cleanup?: 'pending' | 'none';
  reused?: boolean;
}

export interface CourseVisualBankServices {
  plan(
    input: BankInput,
    signal: AbortSignal,
    provider: BankConfig['textProvider'],
    allowSimpleEdition: boolean
  ): Promise<unknown>;
  imageAvailability(): 'enabled' | 'disabled' | 'missing-key';
  generateAtlas(input: {
    model: string;
    prompt: string;
    signal: AbortSignal;
  }): Promise<GeneratedImageResult>;
  resolveCommons(input: {
    brief: PlannerBrief;
    provider: BankConfig['textProvider'];
    target: BankTarget;
    stage: (
      image: Pick<GeneratedImageResult, 'bytes' | 'mediaType'>
    ) => Promise<ApprovedVisual['asset']>;
    signal: AbortSignal;
  }): Promise<ApprovedVisual | undefined>;
  review(input: {
    crop: Pick<GeneratedImageResult, 'bytes' | 'mediaType'>;
    brief: { subjectEn: string; promptEn: string };
    panelIndex: number;
    provider: BankConfig['textProvider'];
    targetLanguage: string;
    signal: AbortSignal;
  }): Promise<LunaVerdict>;
  readAtlasReceipt(input: AtlasScope): Promise<unknown>;
  readAtlasBytes(input: AtlasScope & { receipt: AtlasReceipt }): Promise<Uint8Array>;
  stageAtlas(
    input: AtlasScope & { receipt: AtlasReceipt; bytes: Uint8Array }
  ): Promise<AtlasReceipt>;
  stageCrop(input: StageProjectAssetInput): Promise<ApprovedVisual['asset']>;
  commitBankEntries?(input: {
    target: BankTarget;
    owners: z.infer<typeof CommitInputSchema>['owners'];
    runId: string;
    transaction: TransactionSql;
  }): Promise<void>;
  commitBank(input: {
    state: z.infer<typeof CommitInputSchema>;
    runId: string;
    transaction: TransactionSql;
  }): Promise<void>;
  observe(event: BankDiagnostic): void;
}

export type BankContext<Input> = StepExecutionContext<Input, BankConfig, CourseVisualBankServices>;

export const lunaVisualModel = (provider: BankConfig['textProvider']) => ({
  provider,
  model: provider === 'codex' ? 'gpt-6-luna' : 'openai/gpt-6-luna',
  reasoningEffort: 'low' as const,
});
export const atlasHash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export function stageBankCrop(
  context: BankContext<unknown>,
  target: BankTarget,
  briefId: string,
  crop: Pick<GeneratedImageResult, 'bytes' | 'mediaType'>
) {
  return context.services.stageCrop({
    ...crop,
    idempotencyKey: JSON.stringify([context.idempotencyKey, briefId]),
    ...context.execution,
    projectId: target.projectId,
    userId: target.userId,
    signal: context.signal,
  });
}

export function requireProviderEffect(context: BankContext<unknown>) {
  if (!context.providerEffect)
    throw new Error('Course visual bank requires provider effect storage.');
  return context.providerEffect;
}

export function retryBankFailure(error: unknown, signal: AbortSignal, code: string): never {
  signal.throwIfAborted();
  if (
    error instanceof WorkflowLeaseLostError ||
    error instanceof WorkflowCancellationRequestedError ||
    error instanceof WorkflowStepError
  ) {
    throw error;
  }
  const {
    type,
    status,
    code: providerCode,
  } = toWorkflowErrorDiagnostic(error, { includeContent: false });
  const retryAfterMs = readRetryAfterMs(error);
  throw retryOperational({
    code,
    message: 'A course visual bank step could not finish.',
    details: {
      diagnostic: {
        type,
        ...(status === undefined ? {} : { status }),
        ...(providerCode === undefined ? {} : { code: providerCode }),
      },
    },
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
}
