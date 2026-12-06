import { createHash } from 'node:crypto';
import type { GeometryStudioId } from '@shared/lessonStudios/geometry';
import {
  type LessonPlaybackBlock,
  type PlaybackContentBlock,
  resolvePlaybackNarration,
} from '@shared/playback/lessonPlayback';
import { playbackVisualSections } from '@shared/playback/playbackVisualSections';
import { lessonSceneImageAsset } from '@shared/project/projectAsset';
import { readEnabledLessonStudios } from '../../config/modelConfig.js';
import {
  approvedBankPanels,
  bankPassageDecision,
  type ReadLessonBank,
} from '../visuals/courseVisualBank/consumers.js';

import type { BankEntry } from '../visuals/courseVisualBank/contracts.js';
import type { PlaybackPreparationPhase } from './lessonPlaybackWorkflow.js';

const sourceImageSignature = createHash('sha256').update('source-image').digest('hex');

export function bankImageAnnotationEnabled(
  allowedStudios: readonly GeometryStudioId[] | undefined
) {
  if (!allowedStudios?.includes('image-annotate')) return false;
  const enabled = readEnabledLessonStudios();
  return enabled === 'all' || enabled.has('image-annotate');
}

export async function readPlaybackBankState(options: {
  readLessonBank?: ReadLessonBank;
  block: LessonPlaybackBlock;
  input: Parameters<ReadLessonBank>[0];
  project: Parameters<ReadLessonBank>[1];
  sources: readonly PlaybackContentBlock[];
  sourceImage: boolean;
  useBankPanels?: boolean;
  phase?: PlaybackPreparationPhase;
}) {
  const { readLessonBank, sourceImage, input, project, sources, phase } = options;
  const { block } = options;
  const inspectBank = phase === 'visual' || phase === 'visual-followup';
  const entries =
    readLessonBank && !sourceImage && inspectBank ? await readLessonBank(input, project) : [];
  const bankPanels = options.useBankPanels === false ? [] : approvedBankPanels(entries);
  const bankAssetIds = bankPanels.map(entry => entry.approved.asset.id);

  const decisions = entries.length
    ? playbackBankDecisions(resolvePlaybackNarration(block), sources, entries)
    : [];
  const bankSignature =
    bankAssetIds.length || decisions.length
      ? createHash('sha256')
          .update(
            JSON.stringify([bankAssetIds, decisions.map(({ range, medium }) => [range, medium])])
          )
          .digest('hex')
      : undefined;
  const evaluatedBankSignature = sourceImage && inspectBank ? sourceImageSignature : bankSignature;
  const previousSignature = block.prepared?.evaluatedBankSignature;
  const refreshFallback = decisions.some(({ range, medium }) => {
    const matchesRange = (saved: typeof range) =>
      saved.start === range.start && saved.end === range.end;
    if (medium === 'none') return !block.prepared?.textOnlyRanges?.some(matchesRange);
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
      (Boolean(previousSignature) || refreshFallback || bankPanels.length > 0),
    bankFallbackForPassage: decisions.length
      ? (speech: string) => decisions.find(decision => decision.speech === speech)?.medium
      : undefined,
  };
}

function playbackBankDecisions(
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
    const decision = bankPassageDecision(entries, [speech]);
    return decision ? [{ range, speech, medium: decision.medium }] : [];
  });
}
