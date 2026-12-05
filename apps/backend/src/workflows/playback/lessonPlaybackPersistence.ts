import { ImageProvenanceSchema } from '@shared/lesson/imageProvenance';
import {
  type LessonPlaybackBlock,
  playbackSceneImageAssets,
  resolvePlaybackNarration,
} from '@shared/playback/lessonPlayback';
import { isRetiredLessonScene } from '@shared/playback/lessonScene';
import { hasPreparedVisualSections } from '@shared/playback/playbackVisualSections';
import { isValidProjectLessonVisual, type ProjectLessonVisual } from '@shared/project/projectAsset';
import type { ProjectAssetWriter } from '../../projects/assets/projectAsset.js';
import {
  lessonPlaybackContent,
  readLessonPlayback,
} from '../../projects/lessons/lessonPlayback.js';
import { findProjectLessonSection } from '../../projects/lessons/projectLesson.js';
import {
  type LockedProjectSnapshot,
  patchProjectInTransaction,
} from '../../projects/persistence/projectTransaction.js';
import type { LearningPlanNodeSnapshot, ProjectPatch } from '../../projects/persistence/types.js';
import { timestampIso } from '../../utils/time.js';
import {
  appendProjectRevisionNotification,
  LESSON_PROJECT_REVISION_EVENT,
} from '../runtime/projectRevisionNotifications.js';
import { failPermanently } from '../runtime/retryPolicy.js';
import { canonicalJson } from '../shared/schemaFingerprint.js';
import type { LessonPlaybackResult, LessonPlaybackServices } from './lessonPlaybackWorkflow.js';

function portableBankPanels(
  prepared: LessonPlaybackBlock['prepared'],
  assetIds: readonly string[],
  createdAt: string,
  savedVisuals: readonly unknown[]
): ProjectLessonVisual[] {
  const retained = new Set(
    savedVisuals.filter(isValidProjectLessonVisual).flatMap(visual => {
      if (visual.render?.kind === 'image') return [visual.render.asset.id];
      const studio =
        visual.render?.kind === 'scene' ? visual.render.scene.geometryStudio : undefined;
      return studio?.id === 'image-annotate' ? [studio.asset.id] : [];
    })
  );
  const scenes = [prepared?.scene, ...(prepared?.sections?.map(section => section.scene) ?? [])];
  const panels: ProjectLessonVisual[] = [];
  for (const scene of scenes) {
    const studio = scene?.geometryStudio;
    if (
      !scene ||
      studio?.id !== 'image-annotate' ||
      !assetIds.includes(studio.asset.id) ||
      retained.has(studio.asset.id)
    )
      continue;
    const provenance = ImageProvenanceSchema.parse(studio.spec.image);
    const id = `bank-panel:${studio.asset.id}`;
    panels.push({
      id,
      slotId: id,
      createdAt,
      ...(scene.title ? { title: scene.title } : {}),
      render: { kind: 'image', asset: studio.asset, provenance },
    });
    retained.add(studio.asset.id);
  }
  return panels;
}

function portableBankPanelPatch(
  section: LearningPlanNodeSnapshot,
  result: LessonPlaybackResult,
  createdAt: string
) {
  if (!result.bankPanelAssetIds?.length) return undefined;
  const savedVisuals = Array.isArray(section.generatedVisuals) ? section.generatedVisuals : [];
  const bankPanels = portableBankPanels(
    result.block.prepared,
    result.bankPanelAssetIds,
    createdAt,
    savedVisuals
  );
  return bankPanels.length ? { generatedVisuals: [...savedVisuals, ...bankPanels] } : undefined;
}

export const buildLessonPlaybackCommitPatch = (
  project: LockedProjectSnapshot,
  result: LessonPlaybackResult,
  preserveCanonicalNarration = false
): Omit<ProjectPatch, 'updatedAt'> | null => {
  const { target, block } = result;
  const section = findProjectLessonSection(project.snapshot, target.sectionId);
  const playback = section && readLessonPlayback(section);
  const savedBlock = playback?.blocks.find(
    saved => saved.id === block.id && saved.speech === block.speech
  );
  if (
    !section ||
    project.incarnationId !== target.incarnationId ||
    project.snapshot.id !== target.projectId ||
    playback?.lessonKey !== target.lessonKey ||
    !savedBlock
  ) {
    throw failPermanently({
      code: 'lesson_playback_stale',
      message: 'The lesson changed during playback preparation.',
    });
  }
  // Structural checkpoints encode a visual-only result with sections and no staged audio.
  const visualOnly = target.visualOnly || (!result.assetOwner && Boolean(block.prepared?.sections));
  if (!result.assetOwner && !visualOnly) return null;
  if (visualOnly && !block.prepared)
    throw new Error('A visual preparation must contain prepared scene data.');
  const preparedVisual = block.prepared;
  const narrationChanged = preserveCanonicalNarration && hasDifferentNarration(savedBlock, block);
  const portablePatch = portableBankPanelPatch(section, result, project.snapshot.updatedAt);
  const sameVisual =
    preserveCanonicalNarration &&
    visualOnly &&
    canonicalJson(savedBlock.prepared ?? null) === canonicalJson(preparedVisual ?? null);
  if (
    preserveCanonicalNarration &&
    visualOnly &&
    (narrationChanged || (!portablePatch && sameVisual))
  ) {
    return null;
  }
  if (narrationChanged && savedBlock.audio.length)
    throw failPermanently({
      code: 'lesson_playback_stale',
      message: 'The saved narration changed during playback preparation.',
    });
  return {
    section: {
      sectionId: target.sectionId,
      ...portablePatch,
      playback: {
        ...playback,
        blocks: playback.blocks.map(saved => {
          if (saved.id !== block.id) return saved;
          if (narrationChanged) return { ...saved, prepared: block.prepared, audio: block.audio };
          let prepared = saved.prepared ?? block.prepared;
          const needsSections =
            preparedVisual?.sections &&
            !hasPreparedVisualSections(saved, lessonPlaybackContent(section));
          const hasIncomingVisual =
            preparedVisual &&
            (preparedVisual.textOnlyRanges?.length ||
              (preparedVisual.scene && !isRetiredLessonScene(preparedVisual.scene)));
          if (
            hasIncomingVisual &&
            (result.replaceBankVisual ||
              !saved.prepared?.scene ||
              isRetiredLessonScene(saved.prepared.scene) ||
              needsSections)
          ) {
            prepared = {
              ...(saved.prepared ?? preparedVisual),
              scene: preparedVisual.scene,
              motion: preparedVisual.motion,
              textOnlyRanges: preparedVisual.textOnlyRanges,
              ...(result.replaceBankVisual || preparedVisual.sections
                ? { sections: preparedVisual.sections }
                : {}),
            };
          }
          if (prepared && preparedVisual?.evaluatedBankSignature) {
            prepared = {
              ...prepared,
              evaluatedBankSignature: preparedVisual.evaluatedBankSignature,
            };
          }
          return {
            ...saved,
            prepared,
            audio: visualOnly
              ? saved.audio
              : [
                  ...saved.audio.filter(
                    audio =>
                      !block.audio.some(
                        next => next.voice === audio.voice && next.model === audio.model
                      )
                  ),
                  ...block.audio,
                ],
          };
        }),
      },
    },
  };
};

function hasDifferentNarration(saved: LessonPlaybackBlock, incoming: LessonPlaybackBlock): boolean {
  return resolvePlaybackNarration(saved).speech !== resolvePlaybackNarration(incoming).speech;
}

export const createLessonPlaybackPersistence =
  (dependencies: {
    assets: Pick<ProjectAssetWriter, 'adoptNodeAssets'>;
    patchProject?: typeof patchProjectInTransaction;
    appendRevision?: typeof appendProjectRevisionNotification;
  }): LessonPlaybackServices['persistPlayback'] =>
  async ({ diagnostics, execution, input, transaction }, preserveCanonicalNarration) => {
    diagnostics?.observePlayback?.({});
    const run = <Result>(
      name: Parameters<NonNullable<typeof diagnostics>['run']>[0],
      operation: () => Promise<Result>
    ) => diagnostics?.run(name, operation) ?? operation();
    const { target } = input;
    const adoptAssets = (nodeInstanceId: string, assetIds: readonly string[]) =>
      run('playback-adopt-assets', () =>
        dependencies.assets.adoptNodeAssets(transaction, {
          assetIds,
          nodeInstanceId,
          projectId: target.projectId,
          runId: execution.runId,
          userId: target.userId,
        })
      );
    const { assetOwner, imageAssetIds } = input;
    const audioAssetIds = target.visualOnly ? [] : input.block.audio.map(audio => audio.asset.id);
    if (assetOwner && !target.visualOnly && !imageAssetIds?.length)
      await adoptAssets(assetOwner, audioAssetIds);
    const saved = await (dependencies.patchProject ?? patchProjectInTransaction)(transaction, {
      buildPatch: project =>
        buildLessonPlaybackCommitPatch(project, input, preserveCanonicalNarration),
      ...(assetOwner &&
        imageAssetIds?.length && {
          beforeRevisionWrite: async snapshot => {
            const section = findProjectLessonSection(snapshot, target.sectionId);
            const block = section?.playback?.blocks.find(saved => saved.id === input.block.id);
            const retained = new Set(
              playbackSceneImageAssets(block?.prepared).map(asset => asset.id)
            );
            await adoptAssets(assetOwner, [
              ...audioAssetIds,
              ...imageAssetIds.filter(id => retained.has(id)),
            ]);
          },
        }),
      observe: (phase, operation) => run(`playback-project-${phase}`, operation),
      playbackWrite: true,
      projectId: target.projectId,
      updatedAt: timestampIso(),
      userId: target.userId,
    });
    if (!saved.projectChanged) return;
    if (saved.meta.revision === undefined)
      throw new Error('The playback project revision is missing.');
    const revision = saved.meta.revision;
    await run('playback-revision-event', () =>
      (dependencies.appendRevision ?? appendProjectRevisionNotification)(transaction, {
        eventType: LESSON_PROJECT_REVISION_EVENT,
        projectId: target.projectId,
        revision,
        runId: execution.runId,
      })
    );
  };
