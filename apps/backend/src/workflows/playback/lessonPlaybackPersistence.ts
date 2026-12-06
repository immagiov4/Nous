import {
  type LessonPlaybackBlock,
  playbackSceneImageAssets,
  resolvePlaybackNarration,
} from '@shared/playback/lessonPlayback';
import { isRetiredLessonScene, type LessonScene } from '@shared/playback/lessonScene';
import { hasPreparedVisualSections } from '@shared/playback/playbackVisualSections';
import { lessonSceneImageAsset, type ProjectLessonVisual } from '@shared/project/projectAsset';
import type { ProjectAssetWriter } from '../../projects/assets/projectAsset.js';
import {
  anchorPlaybackPanelRange,
  lessonPlaybackContent,
  playbackPassageKey,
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

function annotationIdentity(scene?: LessonScene) {
  if (scene?.type !== 'geometry' || scene.geometryStudio?.id !== 'image-annotate') return [];
  const { asset, spec } = scene.geometryStudio;
  return [asset.id, asset.hash, ...(spec.image.kind === 'generated' ? [] : [spec.image.source])];
}

function suppressRepeatedAnnotations(
  result: LessonPlaybackResult,
  savedBlocks: readonly LessonPlaybackBlock[]
): LessonPlaybackResult {
  const { block, bankPanelAssetIds = [], imageAssetIds = [] } = result;
  const { prepared } = block;
  const automaticImages = new Set([...bankPanelAssetIds, ...imageAssetIds]);
  if (!prepared || !automaticImages.size) return result;

  // Use the locked snapshot so two block preparations cannot both claim the same image.
  const shown = new Set(
    savedBlocks
      .filter(saved => saved.id !== block.id)
      .flatMap(({ prepared }) => [
        ...annotationIdentity(prepared?.scene),
        ...(prepared?.sections ?? []).flatMap(({ scene }) => annotationIdentity(scene)),
      ])
  );
  const repeats = (scene?: LessonScene) => {
    const identity = annotationIdentity(scene);
    return automaticImages.has(identity[0]) && identity.some(key => shown.has(key));
  };
  const removed =
    prepared.sections?.filter(section => repeats(section.scene)).map(section => section.range) ??
    [];
  if (!prepared.sections?.length && repeats(prepared.scene))
    removed.push({ start: 0, end: resolvePlaybackNarration(block).speech.length });
  if (!removed.length) return result;

  const sections = prepared.sections?.filter(section => !repeats(section.scene));
  console.info('[lesson-playback] Repeated image suppressed', {
    projectId: result.target.projectId,
    sectionId: result.target.sectionId,
    blockId: block.id,
    ranges: removed,
  });
  return {
    ...result,
    block: {
      ...block,
      prepared: {
        ...prepared,
        scene: sections?.[0]?.scene,
        sections,
        motion: [],
        textOnlyRanges: [...(prepared.textOnlyRanges ?? []), ...removed].sort(
          (left, right) => left.start - right.start
        ),
      },
    },
  };
}

function portableBankPanelPatch(
  section: LearningPlanNodeSnapshot,
  result: LessonPlaybackResult,
  createdAt: string
) {
  const { block, bankPanelAssetIds = [], replaceBankVisual } = result;
  const { prepared } = block;
  if (!prepared || (!bankPanelAssetIds.length && !replaceBankVisual)) return undefined;

  const savedVisuals = Array.isArray(section.generatedVisuals) ? section.generatedVisuals : [];
  const key = playbackPassageKey(block);
  const previous = savedVisuals.filter(visual => visual?.playbackPassage?.key === key);
  const scenes = prepared.sections?.length
    ? prepared.sections
    : [{ scene: prepared.scene, range: undefined }];
  const narration = resolvePlaybackNarration(block);
  const panels = scenes.flatMap(({ scene, range }): ProjectLessonVisual[] => {
    const asset = scene && lessonSceneImageAsset(scene);
    if (!scene || !asset || !bankPanelAssetIds.includes(asset.id)) return [];
    const sourceRange = range && anchorPlaybackPanelRange(narration, range);
    if (range && !sourceRange) return [];
    const start = sourceRange?.start;
    const location = start ? `${start.sourceBlockIndex}:${start.offset}` : 'whole';
    const id = `bank-panel:${key}:${location}`;
    return [
      {
        id,
        slotId: id,
        createdAt: previous.find(visual => visual.id === id)?.createdAt ?? createdAt,
        playbackPassage: { key, ...(sourceRange && { sourceRange }) },
        render: { kind: 'scene', scene },
      },
    ];
  });
  if (canonicalJson(previous) === canonicalJson(panels)) return undefined;
  return {
    generatedVisuals: [
      ...savedVisuals.filter(visual => visual?.playbackPassage?.key !== key),
      ...panels,
    ],
  };
}

export const buildLessonPlaybackCommitPatch = (
  project: LockedProjectSnapshot,
  incoming: LessonPlaybackResult,
  preserveCanonicalNarration = false
): Omit<ProjectPatch, 'updatedAt'> | null => {
  const { target } = incoming;
  const section = findProjectLessonSection(project.snapshot, target.sectionId);
  const playback = section && readLessonPlayback(section);
  const savedBlock = playback?.blocks.find(
    saved => saved.id === incoming.block.id && saved.speech === incoming.block.speech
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
  const result = suppressRepeatedAnnotations(incoming, playback.blocks);
  const { block } = result;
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
            preparedVisual &&
            (result.replaceBankVisual ||
              (hasIncomingVisual &&
                (!saved.prepared?.scene ||
                  isRetiredLessonScene(saved.prepared.scene) ||
                  needsSections)))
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
          if (
            prepared &&
            (result.bankEvaluationUnavailable || preparedVisual?.evaluatedBankSignature)
          ) {
            prepared = {
              ...prepared,
              evaluatedBankSignature: result.bankEvaluationUnavailable
                ? undefined
                : preparedVisual?.evaluatedBankSignature,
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
