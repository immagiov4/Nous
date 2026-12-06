import { createHash } from 'node:crypto';
import {
  getPlaybackFormulaMarkdown,
  type LessonPlaybackBlock,
  type PlaybackAudio,
  playbackSceneImageAssets,
  resolvePlaybackNarration,
} from '@shared/playback/lessonPlayback';
import { LessonPlaybackBlockSchema } from '@shared/playback/lessonPlaybackSchema';
import { hasPreparedVisualSections } from '@shared/playback/playbackVisualSections';
import { lessonSceneImageAsset, type ProjectLessonVisual } from '@shared/project/projectAsset';
import type { ProjectAssetWriter } from '../../projects/assets/projectAsset.js';
import {
  lessonPlaybackContent,
  lessonPlaybackVisuals,
  readLessonPlayback,
} from '../../projects/lessons/lessonPlayback.js';
import { findProjectLessonSection } from '../../projects/lessons/projectLesson.js';
import { getProjectStore } from '../../projects/persistence/projectStore.js';
import type { ProjectStore } from '../../projects/persistence/types.js';
import { readProjectLanguage } from '../../services/lesson-generation/lessonGenerationSources.js';
import {
  prepareLessonPlaybackBlock,
  prepareLessonPlaybackVisuals,
  usesAttachedPlaybackVisual,
  validatePlaybackSceneTypes,
} from '../../services/lessonPlayback/prepareLessonPlaybackBlock.js';
import { readLessonSpeechProvenance } from '../../services/speech/lessonSpeechSource.js';
import { ttsClient } from '../../services/speech/ttsClient.js';
import { resolveLessonVisualModelConfig } from '../../services/visuals/lessonVisualModelConfig.js';
import type {
  WorkflowSubstageDiagnostics,
  WorkflowSubstageName,
} from '../diagnostics/workflowSubstageDiagnostics.js';
import { failPermanently } from '../runtime/retryPolicy.js';
import { resolveLiveWorkflowModels } from '../shared/profiledWorkflowModels.js';
import type { AnnotateBankPanel, ReadLessonBank } from '../visuals/courseVisualBank/consumers.js';
import { isPlaybackBlockReady, isPlaybackVisualReady } from './lessonPlaybackApi.js';
import { bankImageAnnotationEnabled, readPlaybackBankState } from './lessonPlaybackBankState.js';
import { createLessonPlaybackPersistence } from './lessonPlaybackPersistence.js';
import { lessonPlaybackTargetKeys } from './lessonPlaybackTargets.js';
import type {
  LessonPlaybackInput,
  LessonPlaybackResult,
  LessonPlaybackServices,
  PlaybackPreparationPhase,
} from './lessonPlaybackWorkflow.js';

type PlaybackStepContext = Parameters<LessonPlaybackServices['preparePlayback']>[0];
type PlaybackVisualSource = Parameters<typeof usesAttachedPlaybackVisual>[0];

function canReusePreparation(
  input: LessonPlaybackInput,
  block: LessonPlaybackBlock,
  visualReady: (block: LessonPlaybackBlock) => boolean,
  phase?: PlaybackPreparationPhase
) {
  if (input.visualOnly) return phase === 'audio' || visualReady(block);
  return isPlaybackBlockReady(block, ttsClient.resolveVoice(input.model, input.voice), input.model);
}

async function queueVisualFollowup(
  { config, execution, input, services }: PlaybackStepContext,
  source: PlaybackVisualSource,
  hasBankDecision = false
) {
  const voice = ttsClient.resolveVoice(input.model, input.voice);
  const canStartAutomaticVisual = source.block.audio.some(
    audio => audio.model === input.model && audio.voice === voice
  );
  if (canStartAutomaticVisual && (hasBankDecision || !usesAttachedPlaybackVisual(source))) {
    if (!services.queueVisualPreparation)
      throw new Error('Playback visual preparation requires a workflow starter.');
    await services.queueVisualPreparation(input, config, execution.runId);
  }
  return { target: input, block: LessonPlaybackBlockSchema.parse(source.block) };
}

function visualPreparationSource(source: PlaybackVisualSource, preserveSavedAudio: boolean) {
  const { block } = source;
  const resolved = resolvePlaybackNarration(block);
  if (preserveSavedAudio && block.audio.length && !usesAttachedPlaybackVisual(source))
    return resolved;
  return {
    ...resolved,
    visuals: [],
    prepared: { ...block.prepared, scene: undefined, motion: [] },
  };
}

function prepareRecording(
  input: Parameters<typeof prepareLessonPlaybackBlock>[0],
  audioOnly: boolean
) {
  return audioOnly ? prepareLessonPlaybackBlock(input, true) : prepareLessonPlaybackBlock(input);
}

async function resolveRecordingAsset(
  audio: Awaited<ReturnType<typeof prepareRecording>>['audio'],
  stageAudio: NonNullable<Parameters<typeof prepareRecording>[0]['stageAudio']>
): Promise<PlaybackAudio> {
  if ('asset' in audio) return audio;
  // Old provider results carry the bytes and still need the original staging step.
  const { bytes, mediaType, ...metadata } = audio;
  return { ...metadata, asset: await stageAudio({ bytes, mediaType }) };
}

function newPlaybackImageAssetIds(
  block: LessonPlaybackBlock,
  prepared: LessonPlaybackBlock['prepared'],
  generatedVisuals: readonly ProjectLessonVisual[],
  bankAssetIds: readonly string[]
): string[] {
  const sourceScenes = [
    ...block.visuals.flatMap(visual => (visual.kind === 'scene' ? [visual.scene] : [])),
    ...generatedVisuals.flatMap(visual =>
      visual.render.kind === 'scene' ? [visual.render.scene] : []
    ),
  ];
  const saved = new Set([
    ...bankAssetIds,
    ...playbackSceneImageAssets(block.prepared).map(asset => asset.id),
  ]);
  for (const scene of sourceScenes) {
    const asset = lessonSceneImageAsset(scene);
    if (asset) saved.add(asset.id);
  }
  return [...new Set(playbackSceneImageAssets(prepared).map(asset => asset.id))].filter(
    id => !saved.has(id)
  );
}

/** Record completed stages alongside durable workflow claim and retry records. */
function playbackStageDiagnostics({
  attemptNumber,
  diagnostics,
  execution,
  signal,
}: PlaybackStepContext): WorkflowSubstageDiagnostics {
  return {
    observePlayback: diagnostics?.observePlayback,
    countPlaybackSceneAttempt: diagnostics?.countPlaybackSceneAttempt,
    async run<T>(stage: WorkflowSubstageName, operation: () => Promise<T>): Promise<T> {
      const before = process.memoryUsage();
      const startedAt = Date.now();
      const start = performance.now();
      let outcome = 'succeeded';
      try {
        return await (diagnostics?.run(stage, operation) ?? operation());
      } catch (error) {
        outcome = 'failed';
        throw error;
      } finally {
        const durationMs = performance.now() - start;
        const after = process.memoryUsage();
        console.info('[lesson-playback] Preparation stage', {
          ...execution,
          attemptNumber,
          stage,
          startedAt,
          durationMs,
          outcome: signal.aborted ? 'interrupted' : outcome,
          rssBytesBefore: before.rss,
          heapUsedBytesBefore: before.heapUsed,
          rssBytesAfter: after.rss,
          heapUsedBytesAfter: after.heapUsed,
        });
      }
    },
  };
}

async function readPlaybackTarget(
  projectStore: Pick<ProjectStore, 'loadProjectWithRevision'>,
  { input, signal }: PlaybackStepContext,
  diagnostics: ReturnType<typeof playbackStageDiagnostics>
) {
  const project = await diagnostics.run('load-project', () =>
    projectStore.loadProjectWithRevision(input.userId, input.projectId)
  );
  const section = project && findProjectLessonSection(project.snapshot, input.sectionId);
  const playback = section && readLessonPlayback(section);
  const block = playback?.blocks.find(candidate => candidate.id === input.blockId);
  if (
    !section ||
    !block ||
    project?.incarnationId !== input.incarnationId ||
    playback?.lessonKey !== input.lessonKey
  ) {
    throw failPermanently({
      code: 'lesson_playback_stale',
      message: 'The lesson changed before playback preparation.',
    });
  }
  signal.throwIfAborted();
  const lesson = {
    title: typeof section.title === 'string' ? section.title : '',
    description: typeof section.description === 'string' ? section.description : '',
    generatedVisuals: lessonPlaybackVisuals(section),
    sources: lessonPlaybackContent(section),
  };
  return { project, section, block, lesson };
}

function resolvePlaybackBankPanel(
  bank: { annotateBankPanel: AnnotateBankPanel },
  panels: Awaited<ReturnType<typeof readPlaybackBankState>>['bankPanels'],
  target: {
    input: LessonPlaybackInput;
    blockId: string;
    models: Awaited<ReturnType<typeof resolveLiveWorkflowModels>>;
    signal: AbortSignal;
    runId: string;
    supportsStaticImageAnnotations: boolean;
  }
) {
  let unavailable = false;
  const resolveScene = async (narration: string) => {
    let panelUnavailable = false;
    for (const entry of panels) {
      const result = await bank.annotateBankPanel({
        entry,
        consumerRunId: target.runId,
        narration,
        target: target.input,
        provider: resolveLessonVisualModelConfig(target.models).artifact.provider,
        signal: target.signal,
        supportsStaticImageAnnotations: target.supportsStaticImageAnnotations,
      });
      if (!result.scene) {
        panelUnavailable ||= 'unavailable' in result;
        continue;
      }
      console.info('[course-visual-bank] Playback reused panel', {
        runId: target.runId,
        projectId: target.input.projectId,
        sectionId: target.input.sectionId,
        blockId: target.blockId,
        assetId: entry.approved.asset.id,
      });
      return result.scene;
    }
    unavailable ||= panelUnavailable;
    return undefined;
  };
  return {
    resolveScene,
    markUnavailable: () => {
      unavailable = true;
    },
    get unavailable() {
      return unavailable;
    },
  };
}

async function prepareVisualOnly(
  target: LessonPlaybackInput,
  request: Parameters<typeof prepareLessonPlaybackVisuals>[0],
  options: {
    preserveSourceImage: boolean;
    replacesBankVisual: boolean;
    preserveSavedAudio: boolean;
    bankAssetIds: string[];
    evaluatedBankSignature?: string;
    bankEvaluation?: ReturnType<typeof resolvePlaybackBankPanel>;
    visualReady: (block: LessonPlaybackBlock) => boolean;
    nodeInstanceId: string;
  }
): Promise<LessonPlaybackResult> {
  const { block, lesson } = request;
  const prepared = await prepareLessonPlaybackVisuals(
    {
      ...request,
      block: options.preserveSourceImage
        ? resolvePlaybackNarration(block)
        : visualPreparationSource(request, options.preserveSavedAudio),
    },
    true
  );
  const usesSource = options.preserveSourceImage && usesAttachedPlaybackVisual(request);
  if (!options.visualReady({ ...block, prepared }) && !usesSource) {
    throw failPermanently({
      code: 'lesson_playback_scene_invalid',
      message: 'No usable passage visual was prepared.',
    });
  }
  const imageAssetIds = newPlaybackImageAssetIds(
    block,
    prepared,
    lesson.generatedVisuals ?? [],
    options.bankAssetIds
  );
  const bankPanelAssetIds = [
    ...new Set(
      playbackSceneImageAssets(prepared)
        .map(asset => asset.id)
        .filter(id => options.bankAssetIds.includes(id))
    ),
  ];
  return {
    target,
    ...(options.bankEvaluation?.unavailable && { bankEvaluationUnavailable: true as const }),
    ...(((options.replacesBankVisual && !options.bankEvaluation?.unavailable) ||
      request.bankFallbackForPassage ||
      bankPanelAssetIds.length) && {
      replaceBankVisual: true as const,
    }),
    ...(bankPanelAssetIds.length ? { bankPanelAssetIds } : {}),
    ...(imageAssetIds.length && { assetOwner: options.nodeInstanceId, imageAssetIds }),
    block: LessonPlaybackBlockSchema.parse({
      ...block,
      prepared: {
        ...prepared,
        evaluatedBankSignature: options.bankEvaluation?.unavailable
          ? undefined
          : options.evaluatedBankSignature,
      },
    }),
  };
}

export const createProductionLessonPlaybackServices = (
  assets: ProjectAssetWriter,
  projectStore: Pick<ProjectStore, 'loadProjectWithRevision'> = getProjectStore(),
  bank?: { readLessonBank: ReadLessonBank; annotateBankPanel: AnnotateBankPanel }
): LessonPlaybackServices => ({
  persistPlayback: createLessonPlaybackPersistence({ assets }),
  preparePlayback: async (
    context,
    allowedSceneTypes,
    supportsSpokenMath = true,
    supportsFencedCode = true,
    supportsUnlinkedFormulaSymbols = true,
    synchronizeAnimations = false,
    supportsVisualSections = true,
    supportsTextOnlyVisuals = true,
    supportsConceptLayout = true,
    allowedSceneRelationKinds,
    useOrderedSceneSelection = true,
    useClosedLoopSelection = true,
    allowedGeometryStudios,
    supportsBankGraphForms,
    prepareStudios = false,
    stackStageLimit,
    requireWhiteboardValue = false,
    phase,
    useVisualBank = false,
    supportsStaticImageAnnotations = false
  ) => {
    const { config, input, signal, execution, idempotencyKey, providerEffect } = context;
    const diagnostics = playbackStageDiagnostics(context);
    diagnostics.observePlayback?.({});
    const { project, section, block, lesson } = await readPlaybackTarget(
      projectStore,
      context,
      diagnostics
    );
    if (phase !== 'audio')
      validatePlaybackSceneTypes({
        block,
        lesson,
        allowedSceneRelationKinds,
        allowedSceneTypes,
        supportsUnlinkedFormulaSymbols,
        supportsConceptLayout,
        allowedGeometryStudios,
        supportsBankGraphForms,
      });
    const visualSources = supportsVisualSections ? lesson.sources : [];
    const visualReady = (candidate: LessonPlaybackBlock) =>
      isPlaybackVisualReady(candidate, visualSources) ||
      (!supportsTextOnlyVisuals &&
        Boolean(candidate.prepared && getPlaybackFormulaMarkdown(candidate, lesson.sources)) &&
        hasPreparedVisualSections(candidate, visualSources));
    const sourceImage = Array.isArray(section.imageRefs) && section.imageRefs.length > 0;
    const {
      bankPanels,
      bankFallbackForPassage,
      bankAssetIds,
      refreshBankVisual,
      evaluatedBankSignature,
      replacesBankVisual,
    } = await readPlaybackBankState({
      readLessonBank: useVisualBank ? bank?.readLessonBank : undefined,
      phase,
      block,
      input,
      project,
      sources: visualSources,
      generatedVisuals: section.generatedVisuals,
      sourceImage,
      useBankPanels: bankImageAnnotationEnabled(allowedGeometryStudios),
    });
    if (!refreshBankVisual && canReusePreparation(input, block, visualReady, phase)) {
      return { target: input, block: LessonPlaybackBlockSchema.parse(block) };
    }
    if (phase === 'visual-followup')
      return queueVisualFollowup(
        context,
        {
          block,
          lesson,
        },
        refreshBankVisual
      );
    if (!providerEffect) throw new Error('Playback preparation requires durable provider results.');
    const models = await resolveLiveWorkflowModels(config.liveModels);
    diagnostics.observePlayback?.({
      targets: await lessonPlaybackTargetKeys(models, input),
      ...(input.visualOnly ? {} : { ttsProviderCost: null }),
    });
    const stageAudio = ({
      bytes,
      mediaType,
    }: Pick<Parameters<ProjectAssetWriter['stage']>[0], 'bytes' | 'mediaType'>) =>
      diagnostics.run('stage-assets', () =>
        assets.stage({
          bytes,
          mediaType,
          idempotencyKey,
          ...execution,
          projectId: input.projectId,
          userId: input.userId,
          signal,
        })
      );
    const bankEvaluation =
      bank && bankPanels.length
        ? resolvePlaybackBankPanel(bank, bankPanels, {
            input,
            blockId: block.id,
            models,
            signal,
            runId: execution.runId,
            supportsStaticImageAnnotations,
          })
        : undefined;
    const preparationInput: Parameters<typeof prepareLessonPlaybackVisuals>[0] = {
      diagnostics,
      stageAudio,
      userId: input.userId,
      synchronizeAnimations,
      supportsVisualSections,
      supportsTextOnlyVisuals,
      allowedSceneRelationKinds,
      supportsConceptLayout,
      allowedGeometryStudios,
      supportsStaticImageAnnotations,
      supportsBankGraphForms,
      useOrderedSceneSelection,
      useClosedLoopSelection,
      stackStageLimit,
      requireWhiteboardValue,
      simpleDiagramsOnly: useVisualBank,
      bankFallbackForPassage,
      resolveBankScene: bankEvaluation?.resolveScene,
      isBankUnavailable: () => Boolean(bankEvaluation?.unavailable),
      onBankUnavailable: () => bankEvaluation?.markUnavailable(),
      allowedSceneTypes,
      ...(prepareStudios && {
        studioLanguage: readProjectLanguage(project.snapshot),
        ...(allowedGeometryStudios?.includes('image-annotate') && {
          stageStudioImage: raster =>
            diagnostics.run('stage-assets', () =>
              assets.stage({
                ...raster,
                idempotencyKey: JSON.stringify([
                  'playback-studio-image',
                  idempotencyKey,
                  raster.mediaType,
                  createHash('sha256').update(raster.bytes).digest('hex'),
                ]),
                ...execution,
                projectId: input.projectId,
                userId: input.userId,
                signal,
              })
            ),
        }),
      }),
      supportsSpokenMath,
      supportsFencedCode,
      supportsUnlinkedFormulaSymbols,
      block,
      lesson: {
        ...lesson,
        sourceProvenance: readLessonSpeechProvenance(project.snapshot, input.sectionId),
      },
      config: models,
      voice: input.voice,
      ttsModel: input.model,
      providerEffect,
      signal,
    };
    if (input.visualOnly) {
      return diagnostics.run('playback-visuals', () =>
        prepareVisualOnly(input, preparationInput, {
          preserveSourceImage: sourceImage && useVisualBank,
          replacesBankVisual: useVisualBank && replacesBankVisual,
          preserveSavedAudio: phase === 'visual',
          bankAssetIds,
          evaluatedBankSignature,
          bankEvaluation,
          visualReady,
          nodeInstanceId: execution.nodeInstanceId,
        })
      );
    }
    const prepared = await prepareRecording(preparationInput, phase === 'audio');
    const audio = await resolveRecordingAsset(prepared.audio, stageAudio);
    const imageAssetIds = newPlaybackImageAssetIds(
      block,
      prepared.prepared,
      lesson.generatedVisuals,
      bankAssetIds
    );
    return {
      target: input,
      assetOwner: execution.nodeInstanceId,
      ...(imageAssetIds.length && { imageAssetIds }),
      block: LessonPlaybackBlockSchema.parse({
        ...block,
        prepared: prepared.prepared,
        audio: [audio],
      }),
    };
  },
});
