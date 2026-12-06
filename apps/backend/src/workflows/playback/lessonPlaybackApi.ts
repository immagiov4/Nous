import { randomUUID } from 'node:crypto';
import type { LessonPlaybackBlock, PlaybackContentBlock } from '@shared/playback/lessonPlayback';
import type { PlaybackDecision, PlaybackStall } from '@shared/playback/lessonPlaybackObservations';
import { isRetiredLessonScene } from '@shared/playback/lessonScene';
import { LessonSceneSchema, sceneGeometryStudioIds } from '@shared/playback/lessonSceneRegistry';
import { hasPreparedVisualSections } from '@shared/playback/playbackVisualSections';
import type { GlobalModelConfig, ModelProfileAssignment } from '../../config/modelConfig.js';

import {
  lessonPlaybackContent,
  readLessonPlayback,
} from '../../projects/lessons/lessonPlayback.js';
import { findProjectLessonSection } from '../../projects/lessons/projectLesson.js';
import type { ProjectStore } from '../../projects/persistence/types.js';
import { ttsClient } from '../../services/speech/ttsClient.js';
import { toWorkflowErrorDiagnostic } from '../diagnostics/workflowErrorDiagnostics.js';
import type { WorkflowTransientEventPublisher } from '../diagnostics/workflowObservability.js';
import { WorkflowRuntimeUnavailableError } from '../runtime/workflowRuntimeApi.js';
import {
  type StartWorkflowRunInput,
  startWorkflowRun,
  type WorkflowRunCreator,
} from '../runtime/workflowStart.js';
import type { WorkflowRegistry } from '../shared/definition.js';
import { snapshotProfiledLiveModels } from '../shared/profiledWorkflowModels.js';
import type { ReadLessonBank } from '../visuals/courseVisualBank/consumers.js';
import { bankImageAnnotationEnabled, readPlaybackBankState } from './lessonPlaybackBankState.js';
import {
  LESSON_PLAYBACK_WORKFLOW_ID,
  type PlaybackObservationStore,
  type PlaybackTarget,
} from './lessonPlaybackObservationContract.js';
import {
  type LessonPlaybackInput,
  LessonPlaybackPreparationInputSchema,
  type LessonPlaybackServices,
} from './lessonPlaybackWorkflow.js';

export class LessonPlaybackTargetError extends Error {}
export class LessonPlaybackStaleError extends Error {}
export class LessonPlaybackVoiceError extends Error {}

const currentGeometryStudios = sceneGeometryStudioIds(LessonSceneSchema);

type RecordedPlaybackResult = { block: LessonPlaybackBlock; voice: string; model: string };
type PendingPlaybackResult = {
  runId: string;
  blockId: string;
  voice: string;
  created: boolean;
  recorded?: RecordedPlaybackResult;
  visualOnly?: boolean;
  audioCheckpoint?: true;
};
export type PlaybackPreparationResult = RecordedPlaybackResult | PendingPlaybackResult;
export interface LessonPlaybackApi {
  reportStall(stall: PlaybackStall & PlaybackTarget): Promise<void>;
  get(
    target: PlaybackTarget
  ): Promise<{ lessonKey: string; blocks: readonly LessonPlaybackBlock[] }>;
  prepare(
    input: PlaybackTarget & {
      lessonKey: string;
      blockId: string;
      voice: string;
      visualOnly?: boolean;
      decision?: PlaybackDecision;
    } & ModelProfileAssignment
  ): Promise<PlaybackPreparationResult>;
}

export const isPlaybackBlockReady = (
  block: LessonPlaybackBlock,
  voice: string,
  model: string
): boolean =>
  Boolean(
    block.prepared && block.audio.some(audio => audio.voice === voice && audio.model === model)
  );

export const isPlaybackVisualReady = (
  block: LessonPlaybackBlock,
  sources: readonly PlaybackContentBlock[]
): boolean =>
  Boolean(
    (block.prepared?.textOnlyRanges?.length ||
      (block.prepared?.scene && !isRetiredLessonScene(block.prepared.scene))) &&
      hasPreparedVisualSections(block, sources)
  );

function preparationKeySuffix(
  recording: RecordedPlaybackResult,
  visualOnly: boolean | undefined
): string[] {
  const { block, model, voice } = recording;
  if (visualOnly) return ['visuals'];
  return block.audio.length && block.prepared ? [model, voice] : [];
}

const preparationKey = (input: LessonPlaybackInput, suffix: readonly string[]) =>
  JSON.stringify([
    LESSON_PLAYBACK_WORKFLOW_ID,
    input.projectId,
    input.incarnationId,
    input.sectionId,
    input.lessonKey,
    input.blockId,
    ...suffix,
  ]);

export const createLessonPlaybackVisualStarter =
  (
    dependencies: Pick<StartWorkflowRunInput, 'registry' | 'store' | 'publishTransientEvent'>
  ): NonNullable<LessonPlaybackServices['queueVisualPreparation']> =>
  async (input, config, parentRunId) => {
    await startWorkflowRun({
      ...dependencies,
      configOverride: { ...config },
      input: { ...input, visualOnly: true },
      dedupeKey: preparationKey(input, ['visuals']),
      projectId: input.projectId,
      requestKey: `lesson-playback-visuals:${parentRunId}`,
      userId: input.userId,
      workflowId: LESSON_PLAYBACK_WORKFLOW_ID,
    });
  };

function pendingPlayback(
  run: { id: string; input: unknown },
  created: boolean,
  recording: RecordedPlaybackResult
): PendingPlaybackResult {
  const active = LessonPlaybackPreparationInputSchema.parse(run.input);
  const { block, model, voice } = recording;
  return {
    runId: run.id,
    blockId: active.blockId,
    voice: active.voice,
    created,
    ...(active.visualOnly ? { visualOnly: true } : { audioCheckpoint: true }),
    ...(block.audio.some(audio => audio.voice === voice && audio.model === model)
      ? { recorded: recording }
      : {}),
  };
}

export const createLessonPlaybackApi = (dependencies: {
  projectReader: Pick<ProjectStore, 'loadProjectWithRevision'>;
  resolveTtsModel: () => Promise<string>;
  readLessonBank?: ReadLessonBank;
  resolveModels?: (assignment: ModelProfileAssignment) => Promise<GlobalModelConfig>;
  registry: WorkflowRegistry;
  store: WorkflowRunCreator;
  observations?: PlaybackObservationStore;
  publishTransientEvent?: WorkflowTransientEventPublisher;
  alignRecording?: (
    target: import('./lessonPlaybackWorkflow.js').LessonPlaybackInput,
    block: LessonPlaybackBlock
  ) => Promise<void>;
}): LessonPlaybackApi => {
  const load = async (target: PlaybackTarget) => {
    const project = await dependencies.projectReader.loadProjectWithRevision(
      target.userId,
      target.projectId
    );
    const section = project && findProjectLessonSection(project.snapshot, target.sectionId);
    if (!project || !section) throw new LessonPlaybackTargetError();
    return {
      project,
      sources: lessonPlaybackContent(section),
      generatedVisuals: section.generatedVisuals,
      sourceImage: Array.isArray(section.imageRefs) && section.imageRefs.length > 0,
      playback: readLessonPlayback(section),
    };
  };
  return {
    reportStall: async input => {
      const { project, playback } = await load(input);
      if (playback.lessonKey !== input.lessonKey) throw new LessonPlaybackStaleError();
      const block = playback.blocks[input.blockIndex];
      if (!block) throw new LessonPlaybackTargetError();
      await dependencies.observations?.recordStall({
        ...input,
        incarnationId: project.incarnationId,
        blockId: block.id,
      });
    },
    get: async target => {
      const { playback } = await load(target);
      return { lessonKey: playback.lessonKey, blocks: playback.blocks };
    },
    prepare: async ({ decision, ...input }) => {
      if (!ttsClient.getVoiceProfiles().some(profile => profile.id === input.voice)) {
        throw new LessonPlaybackVoiceError();
      }
      const { project, playback, sources, generatedVisuals, sourceImage } = await load(input);
      if (playback.lessonKey !== input.lessonKey) throw new LessonPlaybackStaleError();
      const block = playback.blocks.find(candidate => candidate.id === input.blockId);
      if (!block) throw new LessonPlaybackTargetError();
      const recordDecision = (runId?: string) => {
        if (!decision || playback.blocks[decision.blockIndex]?.id !== block.id) return;
        void dependencies.observations
          ?.recordDecision({
            ...decision,
            userId: input.userId,
            projectId: input.projectId,
            sectionId: input.sectionId,
            incarnationId: project.incarnationId,
            lessonKey: playback.lessonKey,
            blockId: block.id,
            runId,
          })
          .catch(error =>
            console.warn('[lesson-playback] Decision could not be stored.', {
              runId,
              diagnostic: toWorkflowErrorDiagnostic(error, { includeContent: false }),
            })
          );
      };
      const models = await dependencies.resolveModels?.(input);
      const model = models?.ttsModel ?? (await dependencies.resolveTtsModel());
      const voice = ttsClient.resolveVoice(model, input.voice);
      const recording = { block, voice, model };
      const ready = input.visualOnly
        ? isPlaybackVisualReady(block, sources)
        : isPlaybackBlockReady(block, voice, model);
      let visualOnly = input.visualOnly;
      if (ready) {
        const { refreshBankVisual } = await readPlaybackBankState({
          readLessonBank: dependencies.readLessonBank,
          input,
          project,
          block,
          sources,
          generatedVisuals,
          sourceImage,
          phase: 'visual',
          useBankPanels: bankImageAnnotationEnabled(currentGeometryStudios),
        });
        if (!input.visualOnly)
          void dependencies
            .alignRecording?.(
              { ...input, incarnationId: project.incarnationId, voice, model },
              block
            )
            .catch(error =>
              console.warn('[recording-alignment] Could not queue recording.', error)
            );
        if (!refreshBankVisual) {
          recordDecision();
          return recording;
        }
        visualOnly = true;
      }
      const workflowInput = {
        ...input,
        ...(visualOnly && { visualOnly }),
        incarnationId: project.incarnationId,
        model,
      };
      const { run, created } = await startWorkflowRun({
        ...(models?.modelProfile
          ? { configOverride: { liveModels: snapshotProfiledLiveModels(models) } }
          : {}),
        input: workflowInput,
        // Share the initial narration, then prepare recordings independently of earlier visual work.
        dedupeKey: preparationKey(workflowInput, preparationKeySuffix(recording, visualOnly)),
        projectId: input.projectId,
        requestKey: randomUUID(),
        userId: input.userId,
        workflowId: LESSON_PLAYBACK_WORKFLOW_ID,
        registry: dependencies.registry,
        store: dependencies.store,
        publishTransientEvent: dependencies.publishTransientEvent,
      });
      recordDecision(run.id);
      return pendingPlayback(run, created, recording);
    },
  };
};

const unavailable = async (): Promise<never> => {
  throw new WorkflowRuntimeUnavailableError();
};
export const unavailableLessonPlaybackApi: LessonPlaybackApi = {
  get: unavailable,
  prepare: unavailable,
  reportStall: unavailable,
};
