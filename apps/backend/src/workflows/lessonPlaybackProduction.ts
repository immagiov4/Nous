import {
  getPlaybackFormulaMarkdown,
  type LessonPlaybackBlock,
  resolvePlaybackNarration,
} from '@shared/lessonPlayback';
import { LessonPlaybackBlockSchema } from '@shared/lessonPlaybackSchema';
import { hasPreparedVisualSections } from '@shared/playbackVisualSections';
import {
  lessonPlaybackContent,
  lessonPlaybackVisuals,
  readLessonPlayback,
} from '../projects/lessonPlayback.js';
import type { ProjectAssetWriter } from '../projects/projectAsset.js';
import { findProjectLessonSection } from '../projects/projectLesson.js';
import { getProjectStore } from '../projects/projectStore.js';
import type { ProjectStore } from '../projects/types.js';
import {
  prepareLessonPlaybackBlock,
  prepareLessonPlaybackVisuals,
  validatePlaybackSceneTypes,
} from '../services/lessonPlayback/prepareLessonPlaybackBlock.js';
import { readLessonSpeechProvenance } from '../services/lessonSpeechSource.js';
import { ttsClient } from '../services/ttsClient.js';
import { isPlaybackBlockReady, isPlaybackVisualReady } from './lessonPlaybackApi.js';
import { createLessonPlaybackPersistence } from './lessonPlaybackPersistence.js';
import type { LessonPlaybackServices } from './lessonPlaybackWorkflow.js';
import { resolveLiveWorkflowModels } from './profiledWorkflowModels.js';
import { failPermanently } from './retryPolicy.js';
import type {
  WorkflowSubstageDiagnostics,
  WorkflowSubstageName,
} from './workflowSubstageDiagnostics.js';

type PlaybackStepContext = Parameters<LessonPlaybackServices['preparePlayback']>[0];

/** Record completed stages alongside durable workflow claim and retry records. */
function playbackStageDiagnostics({
  attemptNumber,
  diagnostics,
  execution,
  signal,
}: PlaybackStepContext): WorkflowSubstageDiagnostics {
  return {
    async run<T>(stage: WorkflowSubstageName, operation: () => Promise<T>): Promise<T> {
      const startedAt = Date.now();
      const start = performance.now();
      let outcome = 'succeeded';
      try {
        return await (diagnostics?.run(stage, operation) ?? operation());
      } catch (error) {
        outcome = 'failed';
        throw error;
      } finally {
        console.info('[lesson-playback] Preparation stage', {
          ...execution,
          attemptNumber,
          stage,
          startedAt,
          durationMs: performance.now() - start,
          outcome: signal.aborted ? 'interrupted' : outcome,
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
    supportsBankGraphForms
  ) => {
    const { config, input, signal, execution, idempotencyKey, providerEffect } = context;
    const project = await projectStore.loadProjectWithRevision(input.userId, input.projectId);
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
    if (
      input.visualOnly
        ? visualReady(block)
        : isPlaybackBlockReady(block, ttsClient.resolveVoice(input.model, input.voice), input.model)
    ) {
      return { target: input, block: LessonPlaybackBlockSchema.parse(block) };
    }
    if (!providerEffect) throw new Error('Playback preparation requires durable provider results.');
    const diagnostics = playbackStageDiagnostics(context);
    const preparationInput = {
      diagnostics,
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
      allowedSceneTypes,
      supportsSpokenMath,
      supportsFencedCode,
      supportsUnlinkedFormulaSymbols,
      block,
      lesson: {
        ...lesson,
        sourceProvenance: readLessonSpeechProvenance(project.snapshot, input.sectionId),
      },
      config: await resolveLiveWorkflowModels(config.liveModels),
      voice: input.voice,
      ttsModel: input.model,
      providerEffect,
      signal,
    };
    if (input.visualOnly) {
      const resolved = resolvePlaybackNarration(block);
      return diagnostics.run('playback-visuals', async () => {
        const prepared = await prepareLessonPlaybackVisuals(
          {
            ...preparationInput,
            block: {
              ...resolved,
              visuals: [],
              prepared: { ...block.prepared, scene: undefined, motion: [] },
            },
          },
          true
        );
        if (!visualReady({ ...block, prepared }))
          throw failPermanently({
            code: 'lesson_playback_scene_invalid',
            message: 'No usable passage visual was prepared.',
          });
        return { target: input, block: LessonPlaybackBlockSchema.parse({ ...block, prepared }) };
      });
    }
    const prepared = await prepareLessonPlaybackBlock(preparationInput);
    const { bytes, mediaType, ...audio } = prepared.audio;
    const asset = await diagnostics.run('stage-assets', () =>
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
    return {
      target: input,
      assetOwner: execution.nodeInstanceId,
      block: LessonPlaybackBlockSchema.parse({
        ...block,
        prepared: prepared.prepared,
        audio: [{ ...audio, asset }],
      }),
    };
  },
});
