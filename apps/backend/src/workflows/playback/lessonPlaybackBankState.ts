import { createHash } from 'node:crypto';
import {
  type LessonPlaybackBlock,
  type PlaybackContentBlock,
  playbackSceneImageAssets,
  resolvePlaybackNarration,
} from '@shared/playback/lessonPlayback';
import { playbackVisualSections } from '@shared/playback/playbackVisualSections';
import { lessonSceneImageAsset } from '@shared/project/projectAsset';
import {
  approvedBankPanels,
  lunaPassageDecision,
  type ReadLessonBank,
} from '../visuals/courseVisualBank/consumers.js';

import type { BankEntry } from '../visuals/courseVisualBank/contracts.js';
import type { PlaybackPreparationPhase } from './lessonPlaybackWorkflow.js';

export async function readPlaybackBankState(options: {
  readLessonBank?: ReadLessonBank;
  block: LessonPlaybackBlock;
  input: Parameters<ReadLessonBank>[0];
  project: Parameters<ReadLessonBank>[1];
  sources: readonly PlaybackContentBlock[];
  sourceImage: boolean;
  phase?: PlaybackPreparationPhase;
}) {
  const { readLessonBank, sourceImage, input, project, sources, phase } = options;
  const { block } = options;
  const inspectBank = phase === 'visual' || phase === 'visual-followup';
  const entries =
    readLessonBank && !sourceImage && inspectBank ? await readLessonBank(input, project) : [];
  const bankPanels = approvedBankPanels(entries);
  const bankAssetIds = bankPanels.map(entry => entry.approved.asset.id);
  const storedPanel = playbackSceneImageAssets(block.prepared).some(asset =>
    bankAssetIds.includes(asset.id)
  );

  const decisions = entries.some(
    entry => entry.status === 'dropped' && entry.luna?.verdict === 'drop'
  )
    ? playbackLunaDecisions(resolvePlaybackNarration(block), sources, entries)
    : [];
  const evaluatedBankSignature =
    bankAssetIds.length || decisions.length
      ? createHash('sha256')
          .update(
            JSON.stringify([bankAssetIds, decisions.map(({ range, medium }) => [range, medium])])
          )
          .digest('hex')
      : undefined;
  const previousSignature = block.prepared?.evaluatedBankSignature;
  const refreshFallback = decisions.some(({ range, medium }) => {
    const matchesRange = (saved: typeof range) =>
      saved.start === range.start && saved.end === range.end;
    if (block.prepared?.textOnlyRanges?.some(matchesRange)) return false;
    if (medium === 'none') return true;
    const sections = block.prepared?.sections;
    const savedScene = sections?.length
      ? sections.find(section => matchesRange(section.range))?.scene
      : block.prepared?.scene;
    return savedScene ? Boolean(lessonSceneImageAsset(savedScene)) : true;
  });
  return {
    bankPanels,
    bankAssetIds,
    evaluatedBankSignature,
    refreshBankVisual:
      evaluatedBankSignature !== undefined &&
      evaluatedBankSignature !== previousSignature &&
      (Boolean(previousSignature) || refreshFallback || (!storedPanel && bankPanels.length > 0)),
    bankFallbackForPassage: decisions.length
      ? (speech: string) => decisions.find(decision => decision.speech === speech)?.medium
      : undefined,
  };
}

function playbackLunaDecisions(
  block: LessonPlaybackBlock,
  sources: readonly PlaybackContentBlock[],
  entries: readonly BankEntry[]
) {
  const sections = playbackVisualSections(block, sources);
  const passages = sections.length
    ? sections.filter(section => !section.items)
    : [{ range: { start: 0, end: block.speech.length } }];
  return passages.flatMap(({ range }) => {
    const speech = block.speech.slice(range.start, range.end);
    const decision = lunaPassageDecision(entries, [speech]);
    return decision ? [{ range, speech, medium: decision.medium }] : [];
  });
}
