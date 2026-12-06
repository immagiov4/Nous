import { randomUUID } from 'node:crypto';
import { loadImage } from '@napi-rs/canvas';
import { AI_ILLUSTRATION_CREDIT } from '@shared/lesson/imageProvenance';
import * as z from 'zod';

import { ImageProviderHttpError } from '../../../services/visuals/imageClient.js';
import { executeWorkflowCheckpointWithRetry } from '../../runtime/workflowCheckpointRetry.js';
import { atlasPrompt, cropRectangle, encodeAtlasCrop } from './atlas.js';
import {
  AtlasReceiptSchema,
  type BankEntry,
  type BatchInputSchema,
  type BatchResultSchema,
  LunaVerdictSchema,
  type PendingAtlasBrief,
} from './contracts.js';
import {
  atlasHash,
  type BankContext,
  lunaVisualModel,
  requireProviderEffect,
  retryBankFailure,
  stageBankCrop,
} from './services.js';

const unavailableAtlas = z.object({ unavailable: z.enum(['image-disabled', 'image-missing-key']) });
const atlasEffectSchema = z.union([AtlasReceiptSchema, unavailableAtlas]);
const atlasDispatchSchema = z.union([z.object({ dispatchId: z.uuid() }), unavailableAtlas]);
const atlasRejectionSchema = z.object({ status: z.int() });
const atlasMeteringSchema = AtlasReceiptSchema.extend({ imageBase64: z.base64().optional() });

type BatchContext = BankContext<z.infer<typeof BatchInputSchema>>;

class AtlasDispatchUncertainError extends Error {}

function batchDiagnostics(context: BatchContext) {
  const { batch, target } = context.input;
  return {
    batchId: batch.batchId,
    courseId: target.courseId,
    gridLayout: batch.gridLayout,
    route: 'generated' as const,
    runId: context.execution.runId,
  };
}

async function generateAtlasForDispatch(
  context: BatchContext,
  providerEffect: ReturnType<typeof requireProviderEffect>,
  dispatchId: string
) {
  const { config, input, services, signal } = context;
  try {
    return await services.generateAtlas({
      model: config.imageModel,
      prompt: atlasPrompt(input.batch, input.target.targetLanguage),
      signal,
    });
  } catch (error) {
    if (error instanceof ImageProviderHttpError && error.definitelyRejected) {
      await providerEffect.run({
        key: `atlas-rejection:${dispatchId}`,
        outputSchema: atlasRejectionSchema,
        operation: async () => ({ status: error.status }),
      });
    }
    throw error;
  }
}

async function obtainAtlas(context: BatchContext) {
  const { config, services, signal } = context;
  const base = batchDiagnostics(context);
  const scope = { runId: base.runId, batchId: base.batchId };
  const startedAt = performance.now();
  let calledProvider = false;
  let costProvenance: 'provider-reported' | 'estimated' | 'unavailable' = 'unavailable';
  const providerEffect = requireProviderEffect(context);
  const receipt = await providerEffect.run({
    key: 'generate-atlas',
    outputSchema: atlasEffectSchema,
    operation: async () => {
      const staged = await services.readAtlasReceipt(scope);
      if (staged !== undefined) return AtlasReceiptSchema.parse(staged);
      signal.throwIfAborted();
      // Only the attempt that durably claimed the dispatch may call OpenAI.
      const dispatchId = randomUUID();
      let dispatchKey = 'dispatch-atlas';
      for (;;) {
        const dispatch = await providerEffect.run({
          key: dispatchKey,
          outputSchema: atlasDispatchSchema,
          operation: async (): Promise<z.infer<typeof atlasDispatchSchema>> => {
            const availability = services.imageAvailability();
            return availability === 'enabled'
              ? { dispatchId }
              : {
                  unavailable: availability === 'disabled' ? 'image-disabled' : 'image-missing-key',
                };
          },
        });
        if ('unavailable' in dispatch) return dispatch;
        const metered = await providerEffect
          .run({
            key: `atlas-metering:${dispatch.dispatchId}`,
            outputSchema: atlasMeteringSchema,
            operation: async () => {
              if (dispatch.dispatchId !== dispatchId) throw new AtlasDispatchUncertainError();
              signal.throwIfAborted();
              calledProvider = true;
              const image = await generateAtlasForDispatch(context, providerEffect, dispatchId);
              if (image.meteredUsage?.providerCost !== undefined)
                costProvenance = 'provider-reported';
              else if (image.meteredUsage?.costSource === 'estimated') costProvenance = 'estimated';
              const bytes = Buffer.from(image.bytes);
              const { width, height } = await loadImage(bytes);
              // Keep the response recoverable with its usage until the atlas step finishes.
              return {
                assetRef: JSON.stringify([scope.runId, scope.batchId]),
                sha256: atlasHash(bytes),
                mediaType: image.mediaType,
                width,
                height,
                imageBase64: bytes.toString('base64'),
              };
            },
          })
          .catch(error => {
            if (error instanceof AtlasDispatchUncertainError) return undefined;
            throw error;
          });
        if (metered?.imageBase64) {
          const { imageBase64, ...receipt } = metered;
          signal.throwIfAborted();
          const bytes = Buffer.from(imageBase64, 'base64');
          return executeWorkflowCheckpointWithRetry(
            () => services.stageAtlas({ ...scope, bytes, receipt }),
            signal
          );
        }
        const staged = await services.readAtlasReceipt(scope);
        if (staged !== undefined) return AtlasReceiptSchema.parse(staged);
        await providerEffect.run({
          key: `atlas-rejection:${dispatch.dispatchId}`,
          outputSchema: atlasRejectionSchema,
          operation: async () => {
            throw new AtlasDispatchUncertainError();
          },
        });
        // A persisted rejection lets retries compete for the same successor reservation.
        dispatchKey = `dispatch-atlas:${dispatch.dispatchId}`;
      }
    },
  });
  if ('unavailable' in receipt) {
    services.observe({
      ...base,
      event: 'atlas-skipped',
      cleanup: 'none',
      reason: receipt.unavailable,
    });
    return receipt;
  }
  const reused = !calledProvider;
  services.observe({
    ...base,
    event: 'atlas-staged',
    cleanup: 'pending',
    reused,
    requestedModel: config.imageModel,
    resolvedModel: config.imageModel,
    durationMs: performance.now() - startedAt,
    costProvenance: reused ? 'reused' : costProvenance,
  });
  const bytes = await services.readAtlasBytes({ ...scope, receipt });
  if (atlasHash(bytes) !== receipt.sha256) throw new Error('Staged atlas checksum mismatch.');
  signal.throwIfAborted();
  const atlas = await loadImage(Buffer.from(bytes));
  if (atlas.width !== receipt.width || atlas.height !== receipt.height) {
    throw new Error('Staged atlas dimensions do not match its receipt.');
  }
  return { atlas };
}

async function reviewPanel(
  context: BatchContext,
  atlas: Awaited<ReturnType<typeof loadImage>>,
  brief: PendingAtlasBrief,
  panelIndex: number
): Promise<BankEntry> {
  const { config, input, services, signal } = context;
  const startedAt = performance.now();
  const cropRect = cropRectangle(atlas, input.batch.gridLayout, panelIndex);
  const diagnostic = {
    ...batchDiagnostics(context),
    briefId: brief.briefId,
    panelIndex,
    cropRect,
    requestedModel: lunaVisualModel(config.textProvider).model,
    resolvedModel: lunaVisualModel(config.textProvider).model,
  };
  try {
    signal.throwIfAborted();
    const crop = await encodeAtlasCrop(atlas, cropRect);
    let calledProvider = false;
    const luna = await requireProviderEffect(context).run({
      key: `review:${panelIndex}`,
      outputSchema: LunaVerdictSchema,
      operation: async () => {
        calledProvider = true;
        return LunaVerdictSchema.parse(
          await services.review({
            crop,
            brief,
            panelIndex,
            provider: config.textProvider,
            targetLanguage: brief.targetLanguage,
            signal,
          })
        );
      },
    });
    services.observe({
      ...diagnostic,
      event: 'panel-reviewed',
      durationMs: performance.now() - startedAt,
      costProvenance: calledProvider ? 'workflow-ai-usage' : 'reused',
      verdict: luna.verdict,
      reason: luna.reasonCode,
    });
    if (luna.verdict === 'drop') {
      return { ...brief, status: 'dropped', luna, fallbackRoute: luna.suggestedMedium };
    }
    const asset = await stageBankCrop(context, input.target, brief.briefId, crop);
    return {
      ...brief,
      status: 'ready',
      luna,
      approved: {
        asset,
        width: crop.width,
        height: crop.height,
        provenance: {
          kind: 'generated',
          provider: 'openai',
          model: config.imageModel,
          atlasId: JSON.stringify([context.execution.runId, input.batch.batchId]),
          panelIndex,
          credit: AI_ILLUSTRATION_CREDIT,
        },
      },
    };
  } catch (error) {
    services.observe({
      ...diagnostic,
      event: 'panel-failed',
      reason: signal.aborted ? 'interrupted' : 'panel-failed',
      durationMs: performance.now() - startedAt,
    });
    if (signal.aborted || context.attemptNumber < config.maxAttempts)
      retryBankFailure(error, signal, 'course_visual_atlas_failed');
    return { ...brief, status: 'failed', fallbackReason: 'panel-failed' };
  }
}

export async function renderBatch(
  context: BatchContext
): Promise<z.infer<typeof BatchResultSchema>> {
  const { input, services, signal, config, execution } = context;
  const { batch } = input;
  const base = batchDiagnostics(context);
  const startedAt = performance.now();
  services.observe({
    ...base,
    event: 'atlas-started',
    cleanup: 'pending',
    requestedModel: config.imageModel,
  });
  try {
    const staged = await obtainAtlas(context);
    const entries: BankEntry[] = [];
    if ('unavailable' in staged) {
      return {
        batchId: batch.batchId,
        owners: [],
        entries: batch.briefs.map(brief => ({
          ...brief,
          status: 'dropped',
          fallbackReason: staged.unavailable,
        })),
      };
    }
    for (const [panelIndex, brief] of batch.briefs.entries()) {
      entries.push(await reviewPanel(context, staged.atlas, brief, panelIndex));
    }
    const owners = entries.flatMap(entry =>
      entry.status === 'ready'
        ? [{ assetId: entry.approved.asset.id, nodeInstanceId: execution.nodeInstanceId }]
        : []
    );
    services.observe({
      ...base,
      event: 'atlas-reviewed',
      approvalRate: owners.length / entries.length,
      durationMs: performance.now() - startedAt,
      cleanup: 'pending',
    });
    return { batchId: batch.batchId, entries, owners };
  } catch (error) {
    const dispatchUncertain = error instanceof AtlasDispatchUncertainError;
    const failureReason = signal.aborted ? 'interrupted' : 'atlas-failed';
    services.observe({
      ...base,
      event: 'atlas-failed',
      reason: dispatchUncertain ? 'atlas-dispatch-uncertain' : failureReason,
      durationMs: performance.now() - startedAt,
      cleanup: 'pending',
    });
    if (signal.aborted || (!dispatchUncertain && context.attemptNumber < config.maxAttempts))
      retryBankFailure(error, signal, 'course_visual_atlas_failed');
    return {
      batchId: batch.batchId,
      owners: [],
      entries: batch.briefs.map(brief => ({
        ...brief,
        status: 'failed',
        fallbackReason: 'atlas-failed',
      })),
    };
  }
}
