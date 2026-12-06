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
import { playbackPassageKey } from '../../projects/lessons/lessonPlayback.js';
import {
  approvedBankPanels,
  bankPassageDecision,
  type ReadLessonBank,
} from '../visuals/courseVisualBank/consumers.js';

import type { BankEntry } from '../visuals/courseVisualBank/contracts.js';
import type { PlaybackPreparationPhase } from './lessonPlaybackWorkflow.js';

const sourceImageSignature = createHash('sha256').update('source-image').digest('hex');
const emptyBankSignature = createHash('sha256').update('empty-bank').digest('hex');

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
  generatedVisuals: unknown;
  sourceImage: boolean;
  useBankPanels?: boolean;
  phase?: PlaybackPreparationPhase;
}) {
  const { readLessonBank, sourceImage, input, project, sources, phase } = options;
  const { block } = options;
  const inspectBank = phase === 'visual' || phase === 'visual-followup';
  const bank =
    readLessonBank && !sourceImage && inspectBank
      ? await readLessonBank(input, project)
      : undefined;
  const entries = bank?.entries ?? [];
  const bankCompleted = bank?.completed === true;
  const approvedPanels = approvedBankPanels(entries);
  const bankPanels = options.useBankPanels === false ? [] : approvedPanels;
  const bankAssetIds = bankPanels.map(entry => entry.approved.asset.id);

  const decisions = entries.length
    ? playbackBankDecisions(resolvePlaybackNarration(block), sources, entries)
    : [];
  const savedBankPanel =
    inspectBank &&
    (bank !== undefined || sourceImage) &&
    hasSavedBankPanel(block, options.generatedVisuals);
  const bankSignature = playbackBankSignature({
    completed: bankCompleted,
    savedBankPanel,
    hasApprovedPanels: approvedPanels.length > 0,
    bankAssetIds,
    decisions,
  });
  const evaluatedBankSignature = sourceImage && inspectBank ? sourceImageSignature : bankSignature;
  const previousSignature = block.prepared?.evaluatedBankSignature;
  const needsBankEvaluation =
    evaluatedBankSignature !== undefined && evaluatedBankSignature !== previousSignature;
  const replacesSavedPanel =
    needsBankEvaluation && savedBankPanel && (sourceImage || bankCompleted);
  const evaluatedVisualBank =
    previousSignature !== undefined && previousSignature !== emptyBankSignature;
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
  const refreshBankVisual =
    needsBankEvaluation &&
    (replacesSavedPanel || evaluatedVisualBank || refreshFallback || bankPanels.length > 0);
  return {
    bankPanels,
    bankAssetIds,
    evaluatedBankSignature,
    refreshBankVisual,
    replacesBankVisual: refreshBankVisual && (sourceImage || replacesSavedPanel),
    bankFallbackForPassage: decisions.length
      ? (speech: string) => decisions.find(decision => decision.speech === speech)?.medium
      : undefined,
  };
}

function playbackBankSignature({
  completed,
  savedBankPanel,
  hasApprovedPanels,
  bankAssetIds,
  decisions,
}: {
  completed: boolean;
  savedBankPanel: boolean;
  hasApprovedPanels: boolean;
  bankAssetIds: readonly string[];
  decisions: ReturnType<typeof playbackBankDecisions>;
}) {
  // A recovering bank can serve earlier entries, but only completion supersedes a saved panel.
  if (!completed && savedBankPanel) return undefined;
  if (bankAssetIds.length || decisions.length) {
    return createHash('sha256')
      .update(JSON.stringify([bankAssetIds, decisions.map(({ range, medium }) => [range, medium])]))
      .digest('hex');
  }
  return completed && savedBankPanel && !hasApprovedPanels ? emptyBankSignature : undefined;
}

function hasSavedBankPanel(block: LessonPlaybackBlock, visuals: unknown) {
  if (!Array.isArray(visuals) || !visuals.length) return false;
  const key = playbackPassageKey(block);
  return visuals.some(visual => visual?.playbackPassage?.key === key);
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
