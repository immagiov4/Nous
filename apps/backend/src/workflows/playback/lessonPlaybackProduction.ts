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
  usesAttachedNonScenePlaybackVisual,
  validatePlaybackSceneTypes,
} from '../../services/lessonPlayback/prepareLessonPlaybackBlock.js';
import { readLessonSpeechProvenance } from '../../services/speech/lessonSpeechSource.js';
import { ttsClient } from '../../services/speech/ttsClient.js';
import type {
  WorkflowSubstageDiagnostics,
  WorkflowSubstageName,
} from '../diagnostics/workflowSubstageDiagnostics.js';
import { failPermanently } from '../runtime/retryPolicy.js';
import { resolveLiveWorkflowModels } from '../shared/profiledWorkflowModels.js';
import { isPlaybackBlockReady, isPlaybackVisualReady } from './lessonPlaybackApi.js';
import { createLessonPlaybackPersistence } from './lessonPlaybackPersistence.js';
import { lessonPlaybackTargetKeys } from './lessonPlaybackTargets.js';
import type {
  LessonPlaybackInput,
  LessonPlaybackServices,
  PlaybackPreparationPhase,
} from './lessonPlaybackWorkflow.js';

type PlaybackStepContext = Parameters<LessonPlaybackServices['preparePlayback']>[0];
type PlaybackVisualSource = Parameters<typeof usesAttachedNonScenePlaybackVisual>[0];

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
  source: PlaybackVisualSource
) {
  const voice = ttsClient.resolveVoice(input.model, input.voice);
  const canStartAutomaticVisual = source.block.audio.some(
    audio => audio.model === input.model && audio.voice === voice
  );
  if (canStartAutomaticVisual && !usesAttachedNonScenePlaybackVisual(source)) {
    if (!services.queueVisualPreparation)
      throw new Error('Playback visual preparation requires a workflow starter.');
    await services.queueVisualPreparation(input, config, execution.runId);
  }
  return { target: input, block: LessonPlaybackBlockSchema.parse(source.block) };
}

function visualPreparationSource(source: PlaybackVisualSource, preserveSavedAudio: boolean) {
  const { block } = source;
  const resolved = resolvePlaybackNarration(block);
  if (preserveSavedAudio && block.audio.length && !usesAttachedNonScenePlaybackVisual(source))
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
  generatedVisuals: readonly ProjectLessonVisual[]
): string[] {
  const sourceScenes = [
    ...block.visuals.flatMap(visual => (visual.kind === 'scene' ? [visual.scene] : [])),
    ...generatedVisuals.flatMap(visual =>
      visual.render.kind === 'scene' ? [visual.render.scene] : []
    ),
  ];
  const saved = new Set(playbackSceneImageAssets(block.prepared).map(asset => asset.id));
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

export const createProductionLessonPlaybackServices = (
  assets: ProjectAssetWriter,
  projectStore: Pick<ProjectStore, 'loadProjectWithRevision'> = getProjectStore()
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
    phase
  ) => {
    const { config, input, signal, execution, idempotencyKey, providerEffect } = context;
    const diagnostics = playbackStageDiagnostics(context);
    diagnostics.observePlayback?.({});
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
    if (canReusePreparation(input, block, visualReady, phase)) {
      return { target: input, block: LessonPlaybackBlockSchema.parse(block) };
    }
    if (phase === 'visual-followup') return queueVisualFollowup(context, { block, lesson });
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
      supportsBankGraphForms,
      useOrderedSceneSelection,
      useClosedLoopSelection,
      stackStageLimit,
      requireWhiteboardValue,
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
      return diagnostics.run('playback-visuals', async () => {
        const prepared = await prepareLessonPlaybackVisuals(
          {
            ...preparationInput,
            block: visualPreparationSource(preparationInput, phase === 'visual'),
          },
          true
        );
        if (!visualReady({ ...block, prepared })) {
          throw failPermanently({
            code: 'lesson_playback_scene_invalid',
            message: 'No usable passage visual was prepared.',
          });
        }
        const imageAssetIds = newPlaybackImageAssetIds(block, prepared, lesson.generatedVisuals);
        return {
          target: input,
          ...(imageAssetIds.length && { assetOwner: execution.nodeInstanceId, imageAssetIds }),
          block: LessonPlaybackBlockSchema.parse({ ...block, prepared }),
        };
      });
    }
    const prepared = await prepareRecording(preparationInput, phase === 'audio');
    const audio = await resolveRecordingAsset(prepared.audio, stageAudio);
    const imageAssetIds = newPlaybackImageAssetIds(
      block,
      prepared.prepared,
      lesson.generatedVisuals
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
