import { projectMarkdownRenderingControls } from '@shared/text/markdownControlCharacters';
import { decodeString } from 'micromark-util-decode-string';
import {
  findInlineLabelEnd,
  findInlineLinkDestinationEnd,
  getMarkdownImageRanges,
  getMarkdownLinkDestinationRanges,
  getMarkdownReferenceDefinitionRanges,
  getMarkdownReferenceLinkLabelRanges,
  isMarkdownPlaceholderLiteralInsideCode,
  type MarkdownAnalysis,
  type MarkdownProjectionRange,
  type MarkdownRange,
  parseMarkdownAnalysis,
  projectMarkdownMathRange,
  readCompleteMarkdownPlaceholderRange,
} from './codeRanges.ts';
import { getRawHtmlTagRanges } from './html.ts';

/**
 * Shared text-projection helpers used by highlight-selection and
 * section-annotation modules. Both build a "visible projection" from
 * Markdown content — stripping syntax, math, links, and images — then
 * use fuzzy matching to locate user-selected text spans in the source.
 */

export interface VisibleProjection {
  insertedBoundarySourceIndexes: number[];
  sourceEnds: number[];
  sourceIndexes: number[];
  text: string;
}

export interface TextMatch {
  index: number;
  text: string;
}

export interface LooseProjection {
  sourceEnds: number[];
  sourceIndexes: number[];
  text: string;
}

const PARAGRAPH_BREAK_REGEX = /\n(?:[ \t]*\n)+/gu;
const MARKDOWN_TOKENS = ['***', '___', '**', '__', '~~', '`', '*', '_', '$'];
const INLINE_FORMAT_DELIMITERS = ['***', '___', '**', '__', '~~', '*', '_'];
const CHARACTER_REFERENCE_AT_START_REGEX =
  /^&(?:#(?:\d{1,7}|[xX][\dA-Fa-f]{1,6})|[A-Za-z][A-Za-z0-9]{1,31});/u;
const WORD_BOUNDARY_CHARACTER_REGEX = /^[\p{L}\p{N}]$/u;
const BLOCK_MARKER_AT_START_REGEX = /^[ \t]{0,3}(?:#{1,6}|>|-|\*|\+|\d+\.)[ \t]+/u;
const CODE_DELIMITER_AT_START_REGEX = /^`+/u;

export const getHiddenInlineBoundaryRanges = (
  content: string,
  analysis: MarkdownAnalysis
): MarkdownRange[] => {
  const ranges = [...getMarkdownImageRanges(content, analysis), ...analysis.inlineBoundaryRanges]
    .sort((left, right) => left.start - right.start || left.end - right.end)
    .map(range => ({ ...range }));
  const merged: MarkdownRange[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push(range);
    }
  }
  return merged;
};

const indexLongestRangeByStart = (ranges: readonly MarkdownRange[]): Map<number, MarkdownRange> => {
  const rangesByStart = new Map<number, MarkdownRange>();
  for (const range of ranges) {
    const currentRange = rangesByStart.get(range.start);
    if (!currentRange || range.end > currentRange.end) {
      rangesByStart.set(range.start, range);
    }
  }
  return rangesByStart;
};

export const escapeRegex = (value: string) =>
  value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

export const normalizeWhitespace = (value: string) => value.replaceAll(/\s+/g, ' ').trim();

export const buildContextRegex = (value: string) =>
  escapeRegex(normalizeWhitespace(value)).replaceAll(/\s+/g, String.raw`\s+`);

const normalizeLooseCharacter = (value: string): string =>
  value
    .normalize('NFD')
    .replaceAll(/[\u0300-\u036f]/g, '')
    .replaceAll(/[\u2018\u2019]/g, "'")
    .replaceAll(/[\u201C\u201D]/g, '"')
    .toLowerCase();

export const normalizeLooseText = (value: string): string =>
  normalizeLooseCharacter(value)
    .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();

interface VisibleProjectionState {
  literalSource: Uint8Array;
  activeCodeDelimiter: string | null;
  atLineStart: boolean;
  boundaryRangesByStart: Map<number, MarkdownRange>;
  characters: string[];
  content: string;
  escapedFenceOpenerRangesByStart: Map<number, MarkdownRange>;
  hiddenRangesByStart: Map<number, MarkdownRange>;
  index: number;
  insertedBoundarySourceIndexes: number[];
  linkDestinationRangesByStart: Map<number, MarkdownRange>;
  mathRangesByStart: Map<number, MarkdownRange>;
  pendingBoundarySourceIndex: number | null;
  rawHtmlTagRanges: MarkdownRange[];
  sourceEnds: number[];
  sourceIndexes: number[];
  tableSyntaxRangesByStart: Map<number, MarkdownProjectionRange>;
}

const isLiteralSource = (state: VisibleProjectionState): boolean =>
  state.literalSource[state.index] === 1;

const pushVisibleCharacter = (
  state: VisibleProjectionState,
  character: string,
  sourceIndex: number,
  sourceEnd = sourceIndex + 1
): void => {
  if (state.pendingBoundarySourceIndex !== null) {
    if (
      WORD_BOUNDARY_CHARACTER_REGEX.test(state.characters.at(-1) ?? '') &&
      WORD_BOUNDARY_CHARACTER_REGEX.test(character)
    ) {
      state.characters.push(' ');
      state.insertedBoundarySourceIndexes.push(state.pendingBoundarySourceIndex);
      state.sourceIndexes.push(state.pendingBoundarySourceIndex);
      state.sourceEnds.push(state.pendingBoundarySourceIndex);
    }
    state.pendingBoundarySourceIndex = null;
  }
  state.characters.push(character);
  state.sourceIndexes.push(sourceIndex);
  state.sourceEnds.push(sourceEnd);
};

const skipHiddenProjectionRange = (state: VisibleProjectionState): boolean => {
  const hiddenRange = state.hiddenRangesByStart.get(state.index);
  if (!hiddenRange) return false;

  const boundaryRange = state.boundaryRangesByStart.get(state.index);
  if (boundaryRange) {
    state.pendingBoundarySourceIndex =
      boundaryRange.end < state.content.length
        ? boundaryRange.end
        : Math.max(0, boundaryRange.start - 1);
  }
  state.index = Math.max(hiddenRange.end, boundaryRange?.end ?? hiddenRange.end);
  return true;
};

const skipBlockMarker = (state: VisibleProjectionState): boolean => {
  if (!state.atLineStart) return false;
  const markerMatch = BLOCK_MARKER_AT_START_REGEX.exec(state.content.slice(state.index));
  if (!markerMatch) return false;

  state.index += markerMatch[0].length;
  state.atLineStart = false;
  return true;
};

const projectEscapedFenceOpener = (state: VisibleProjectionState): boolean => {
  const range = state.escapedFenceOpenerRangesByStart.get(state.index);
  if (!range) return false;

  for (let sourceIndex = range.start; sourceIndex < range.end; sourceIndex += 1) {
    pushVisibleCharacter(state, state.content[sourceIndex], sourceIndex);
  }
  state.atLineStart = false;
  state.index = range.end;
  return true;
};

const projectMathRange = (state: VisibleProjectionState): boolean => {
  const range = state.mathRangesByStart.get(state.index);
  if (!range) return false;

  const projection = projectMarkdownMathRange(state.content, range);
  projection.text.split('').forEach((character, projectionIndex) => {
    pushVisibleCharacter(
      state,
      character,
      projection.sourceIndexes[projectionIndex] ?? range.start
    );
  });
  state.atLineStart = false;
  state.index = range.end;
  return true;
};

const projectLineBreak = (state: VisibleProjectionState): boolean => {
  const character = state.content[state.index];
  if (character === '\r') {
    if (state.content[state.index + 1] !== '\n') {
      pushVisibleCharacter(state, '\n', state.index);
      state.atLineStart = true;
    }
    state.index += 1;
    return true;
  }
  if (character !== '\n') return false;

  pushVisibleCharacter(state, '\n', state.index);
  state.atLineStart = true;
  state.index += 1;
  return true;
};

const projectActiveCode = (state: VisibleProjectionState): boolean => {
  if (!state.activeCodeDelimiter) return false;
  if (state.content.startsWith(state.activeCodeDelimiter, state.index)) {
    state.index += state.activeCodeDelimiter.length;
    state.activeCodeDelimiter = null;
    return true;
  }

  const placeholderRange = readCompleteMarkdownPlaceholderRange(state.content, state.index);
  if (
    placeholderRange &&
    !isMarkdownPlaceholderLiteralInsideCode(state.content, placeholderRange.start)
  ) {
    state.index = placeholderRange.end;
    return true;
  }

  pushVisibleCharacter(state, state.content[state.index], state.index);
  state.atLineStart = false;
  state.index += 1;
  return true;
};

const openInlineCode = (state: VisibleProjectionState): boolean => {
  if (state.content[state.index] !== '`' || isLiteralSource(state)) return false;
  const delimiterLength =
    CODE_DELIMITER_AT_START_REGEX.exec(state.content.slice(state.index))?.[0].length ?? 1;
  state.activeCodeDelimiter = '`'.repeat(delimiterLength);
  state.index += delimiterLength;
  return true;
};

const skipMarkdownPlaceholder = (state: VisibleProjectionState): boolean => {
  const range = readCompleteMarkdownPlaceholderRange(state.content, state.index);
  if (!range) return false;
  state.index = range.end;
  return true;
};

const projectCharacterReference = (state: VisibleProjectionState): boolean => {
  if (state.content[state.index] !== '&') return false;
  const reference = CHARACTER_REFERENCE_AT_START_REGEX.exec(state.content.slice(state.index))?.[0];
  if (!reference) return false;

  const referenceEnd = state.index + reference.length;
  const isInsideRawHtmlTag = state.rawHtmlTagRanges.some(
    range => state.index >= range.start && referenceEnd <= range.end
  );
  if (isInsideRawHtmlTag) return false;

  const decodedReference = decodeString(reference);
  if (decodedReference === reference) return false;
  for (const character of decodedReference.split('')) {
    pushVisibleCharacter(state, character, state.index, referenceEnd);
  }
  state.atLineStart = false;
  state.index = referenceEnd;
  return true;
};

const projectMalformedImageLabel = (state: VisibleProjectionState): boolean => {
  if (state.content[state.index] !== '!' || state.content[state.index + 1] !== '[') return false;
  const labelEnd = findInlineLabelEnd(state.content, state.index + 1);
  if (labelEnd === -1) return false;

  const labelStart = state.index;
  for (let sourceIndex = labelStart; sourceIndex <= labelEnd; sourceIndex += 1) {
    pushVisibleCharacter(state, state.content[sourceIndex], sourceIndex);
  }
  state.atLineStart = false;
  state.index = labelEnd + 1;
  return true;
};

const skipLinkBracket = (state: VisibleProjectionState): boolean => {
  const character = state.content[state.index];
  if ((character !== '[' && character !== ']') || isLiteralSource(state)) return false;
  if (character === ']' && state.content[state.index + 1] === '(') {
    const destinationRange = state.linkDestinationRangesByStart.get(state.index + 1);
    if (destinationRange) {
      state.index = destinationRange.end;
      return true;
    }
  }
  state.index += 1;
  return true;
};

const projectEscapedCharacter = (state: VisibleProjectionState): boolean => {
  if (
    state.content[state.index] !== '\\' ||
    state.index + 1 >= state.content.length ||
    isLiteralSource(state)
  )
    return false;
  pushVisibleCharacter(state, state.content[state.index + 1], state.index + 1);
  state.atLineStart = false;
  state.index += 2;
  return true;
};

const skipMarkdownToken = (state: VisibleProjectionState): boolean => {
  const token = MARKDOWN_TOKENS.find(candidate => state.content.startsWith(candidate, state.index));
  if (!token || isLiteralSource(state)) return false;
  state.index += token.length;
  return true;
};

const projectTableSyntaxRange = (state: VisibleProjectionState): boolean => {
  const tableSyntax = state.tableSyntaxRangesByStart.get(state.index);
  if (!tableSyntax) return false;
  if (tableSyntax.replacement) {
    pushVisibleCharacter(state, tableSyntax.replacement, tableSyntax.start, tableSyntax.start);
  }
  state.index = tableSyntax.end;
  state.atLineStart = false;
  return true;
};

const advanceVisibleProjection = (state: VisibleProjectionState): void => {
  if (projectTableSyntaxRange(state)) return;
  if (skipHiddenProjectionRange(state)) return;
  if (skipBlockMarker(state)) return;
  if (projectEscapedFenceOpener(state)) return;
  if (projectMathRange(state)) return;
  if (projectLineBreak(state)) return;
  if (projectActiveCode(state)) return;
  if (openInlineCode(state)) return;
  if (skipMarkdownPlaceholder(state)) return;
  if (projectCharacterReference(state)) return;
  if (projectMalformedImageLabel(state)) return;
  if (skipLinkBracket(state)) return;
  if (projectEscapedCharacter(state)) return;
  if (skipMarkdownToken(state)) return;

  pushVisibleCharacter(state, state.content[state.index], state.index);
  state.atLineStart = false;
  state.index += 1;
};

export const buildVisibleProjection = (
  content: string,
  analysis?: MarkdownAnalysis,
  tableSyntaxRanges: readonly MarkdownProjectionRange[] = [],
  literalSourceRanges: readonly MarkdownRange[] = []
): VisibleProjection => {
  const controls = projectMarkdownRenderingControls(content);
  const offsets = controls.sourceOffsets;
  if (offsets) {
    const mapRange = <Range extends MarkdownRange>(range: Range): Range => ({
      ...range,
      start: offsets.findIndex(offset => offset >= range.start),
      end: offsets.findIndex(offset => offset >= range.end),
    });
    const projection = buildVisibleProjection(
      controls.content,
      undefined,
      tableSyntaxRanges.map(mapRange),
      literalSourceRanges.map(mapRange)
    );
    return {
      text: projection.text,
      insertedBoundarySourceIndexes: projection.insertedBoundarySourceIndexes.map(
        offset => offsets[offset]
      ),
      sourceIndexes: projection.sourceIndexes.map(offset => offsets[offset]),
      sourceEnds: projection.sourceEnds.map((end, index) =>
        end === projection.sourceIndexes[index] ? offsets[end] : offsets[end - 1] + 1
      ),
    };
  }
  analysis ??= parseMarkdownAnalysis(content);
  const literalSource = new Uint8Array(content.length);
  for (const range of literalSourceRanges) literalSource.fill(1, range.start, range.end);
  const state: VisibleProjectionState = {
    literalSource,
    activeCodeDelimiter: null,
    atLineStart: true,
    boundaryRangesByStart: indexLongestRangeByStart(
      getHiddenInlineBoundaryRanges(content, analysis)
    ),
    characters: [],
    content,
    escapedFenceOpenerRangesByStart: indexLongestRangeByStart(analysis.escapedFenceOpenerRanges),
    hiddenRangesByStart: indexLongestRangeByStart([
      ...getMarkdownImageRanges(content, analysis),
      ...getMarkdownLinkDestinationRanges(content, analysis),
      ...getMarkdownReferenceDefinitionRanges(content, analysis),
      ...getMarkdownReferenceLinkLabelRanges(content, analysis),
      ...analysis.htmlSyntaxRanges,
      ...analysis.rendererNormalizedIndentRanges,
      ...analysis.structuralRanges,
    ]),
    index: 0,
    insertedBoundarySourceIndexes: [],
    linkDestinationRangesByStart: indexLongestRangeByStart(analysis.linkDestinationRanges),
    mathRangesByStart: indexLongestRangeByStart(analysis.mathRanges),
    pendingBoundarySourceIndex: null,
    rawHtmlTagRanges: getRawHtmlTagRanges(content),
    sourceEnds: [],
    sourceIndexes: [],
    tableSyntaxRangesByStart: new Map(tableSyntaxRanges.map(range => [range.start, range])),
  };

  while (state.index < content.length) {
    advanceVisibleProjection(state);
  }

  return {
    insertedBoundarySourceIndexes: state.insertedBoundarySourceIndexes,
    sourceEnds: state.sourceEnds,
    text: state.characters.join(''),
    sourceIndexes: state.sourceIndexes,
  };
};

export const buildLooseProjection = (
  content: string,
  visibleProjection: VisibleProjection = buildVisibleProjection(content)
): LooseProjection => {
  const characters: string[] = [];
  const sourceEnds: number[] = [];
  const sourceIndexes: number[] = [];

  visibleProjection.text.split('').forEach((character, index) => {
    const normalizedCharacter = normalizeLooseCharacter(character);
    if (/^[\p{L}\p{N}]$/u.test(normalizedCharacter)) {
      characters.push(normalizedCharacter);
      sourceIndexes.push(visibleProjection.sourceIndexes[index]);
      sourceEnds.push(visibleProjection.sourceEnds[index]);
      return;
    }

    if (/\s/u.test(character)) {
      if (characters.at(-1) !== ' ') {
        characters.push(' ');
        sourceIndexes.push(visibleProjection.sourceIndexes[index]);
        sourceEnds.push(visibleProjection.sourceEnds[index]);
      }
      return;
    }

    if (characters.at(-1) !== ' ') {
      characters.push(' ');
      sourceIndexes.push(visibleProjection.sourceIndexes[index]);
      sourceEnds.push(visibleProjection.sourceEnds[index]);
    }
  });

  return {
    sourceEnds,
    text: characters.join('').trim(),
    sourceIndexes,
  };
};

export const buildSourceLooseProjection = (content: string): LooseProjection => {
  const characters: string[] = [];
  const sourceEnds: number[] = [];
  const sourceIndexes: number[] = [];

  content.split('').forEach((character, index) => {
    const normalizedCharacter = normalizeLooseCharacter(character);
    if (/^[\p{L}\p{N}]$/u.test(normalizedCharacter)) {
      characters.push(normalizedCharacter);
      sourceIndexes.push(index);
      sourceEnds.push(index + 1);
      return;
    }

    if (characters.at(-1) !== ' ') {
      characters.push(' ');
      sourceIndexes.push(index);
      sourceEnds.push(index + 1);
    }
  });

  return {
    sourceEnds,
    text: characters.join('').trim(),
    sourceIndexes,
  };
};

interface ExactMatchSelectionOptions {
  contextualMatches: RegExpMatchArray[];
  eligibleMatches: RegExpMatchArray[];
  matchesInsidePreferredRange: RegExpMatchArray[];
  preferredRange?: MarkdownRange;
  preferredStart?: number;
  requireContextMatch: boolean;
  selectionMatches: RegExpMatchArray[];
}

const selectExactMatch = ({
  contextualMatches,
  eligibleMatches,
  matchesInsidePreferredRange,
  preferredRange,
  preferredStart,
  requireContextMatch,
  selectionMatches,
}: ExactMatchSelectionOptions): RegExpMatchArray | undefined => {
  if (preferredStart !== undefined) {
    const preferredMatch = eligibleMatches.find(candidate => candidate.index === preferredStart);
    if (preferredMatch) return preferredMatch;
  }
  if (preferredRange) {
    return matchesInsidePreferredRange.length === 1 ? matchesInsidePreferredRange[0] : undefined;
  }
  if (requireContextMatch) {
    return contextualMatches.length === 1 ? contextualMatches[0] : undefined;
  }
  return contextualMatches[0] || selectionMatches[0];
};

export const resolveExactMatch = (
  text: string,
  selectedText: string,
  contextBefore?: string,
  contextAfter?: string,
  requireContextMatch = false,
  preferredStart?: number,
  preferredRange?: MarkdownRange
): TextMatch | undefined => {
  const normalizedSelectionPattern = buildContextRegex(selectedText);
  const exactSelectionRegex = new RegExp(normalizedSelectionPattern, 'gu');
  const normalizedBefore = normalizeWhitespace(contextBefore || '');
  const normalizedAfter = normalizeWhitespace(contextAfter || '');
  const selectionMatches = [...text.matchAll(exactSelectionRegex)];

  const contextualMatches = selectionMatches.filter(candidate => {
    const candidateIndex = candidate.index ?? 0;
    const beforeSlice = normalizeWhitespace(
      text.slice(Math.max(0, candidateIndex - 64), candidateIndex)
    );
    const afterSlice = normalizeWhitespace(
      text.slice(candidateIndex + candidate[0].length, candidateIndex + candidate[0].length + 64)
    );

    const beforeOk =
      !normalizedBefore ||
      beforeSlice.endsWith(normalizedBefore) ||
      normalizedBefore.endsWith(beforeSlice);
    const afterOk =
      !normalizedAfter ||
      afterSlice.startsWith(normalizedAfter) ||
      normalizedAfter.startsWith(afterSlice);
    return beforeOk && afterOk;
  });
  const eligibleMatches = requireContextMatch ? contextualMatches : selectionMatches;
  const matchesInsidePreferredRange = preferredRange
    ? eligibleMatches.filter(candidate => {
        const start = candidate.index ?? 0;
        return start >= preferredRange.start && start + candidate[0].length <= preferredRange.end;
      })
    : [];
  const match = selectExactMatch({
    contextualMatches,
    eligibleMatches,
    matchesInsidePreferredRange,
    preferredRange,
    preferredStart,
    requireContextMatch,
    selectionMatches,
  });

  if (!match) {
    return undefined;
  }

  return {
    index: match.index ?? 0,
    text: match[0],
  };
};

export const buildSourceSegments = (
  projection: VisibleProjection | LooseProjection,
  matchStart: number,
  matchLength: number
): MarkdownRange[] => {
  if (matchLength <= 0) {
    return [];
  }

  const segments: MarkdownRange[] = [];
  for (let index = matchStart; index < matchStart + matchLength; index += 1) {
    const start = projection.sourceIndexes[index];
    const end = projection.sourceEnds[index] ?? start + 1;
    if (end <= start) continue;

    const previous = segments.at(-1);
    if (previous && start <= previous.end) {
      previous.end = Math.max(previous.end, end);
      continue;
    }
    segments.push({ start, end });
  }
  return segments;
};

const splitSegmentOnParagraphBreaks = (
  content: string,
  segment: MarkdownRange
): MarkdownRange[] => {
  const segmentText = content.slice(segment.start, segment.end);
  const fragments: MarkdownRange[] = [];
  let cursor = segment.start;

  for (const match of segmentText.matchAll(PARAGRAPH_BREAK_REGEX)) {
    const breakStart = segment.start + (match.index ?? 0);
    const breakEnd = breakStart + match[0].length;

    if (cursor < breakStart) {
      fragments.push({ start: cursor, end: breakStart });
    }

    cursor = breakEnd;
  }

  if (cursor < segment.end) {
    fragments.push({ start: cursor, end: segment.end });
  }

  return fragments;
};

const isWhitespaceCharacter = (character: string | undefined): boolean => character?.trim() === '';

export const trimSegmentWhitespace = (
  content: string,
  segment: MarkdownRange
): MarkdownRange | null => {
  let start = segment.start;
  let end = segment.end;

  while (start < end && isWhitespaceCharacter(content[start])) {
    start += 1;
  }

  while (end > start && isWhitespaceCharacter(content[end - 1])) {
    end -= 1;
  }

  return start < end ? { start, end } : null;
};

const excludeProtectedRanges = (
  segment: MarkdownRange,
  protectedRanges: MarkdownRange[]
): MarkdownRange[] => {
  let fragments: MarkdownRange[] = [segment];

  protectedRanges.forEach(protectedRange => {
    fragments = fragments.flatMap(fragment => {
      if (protectedRange.end <= fragment.start || protectedRange.start >= fragment.end) {
        return [fragment];
      }

      const nextFragments: MarkdownRange[] = [];
      if (protectedRange.start > fragment.start) {
        nextFragments.push({ start: fragment.start, end: protectedRange.start });
      }
      if (protectedRange.end < fragment.end) {
        nextFragments.push({ start: protectedRange.end, end: fragment.end });
      }

      return nextFragments;
    });
  });

  return fragments;
};

const markdownRangesOverlap = (left: MarkdownRange, right: MarkdownRange): boolean =>
  left.start < right.end && left.end > right.start;

interface InlineMarkdownSyntaxBalance {
  formatDelimiterCounts: Map<string, number>;
  linkDepth: number;
}

const parseInlineMarkdownSyntax = (
  value: string,
  balance: InlineMarkdownSyntaxBalance
): boolean => {
  let index = 0;

  while (index < value.length) {
    if (value[index] === '\n' || value[index] === '\r') {
      return false;
    }

    if (/\s/u.test(value[index])) {
      index += 1;
      continue;
    }

    if (value[index] === '[') {
      balance.linkDepth += 1;
      index += 1;
      continue;
    }

    if (value.startsWith('](', index)) {
      const destinationEnd = findInlineLinkDestinationEnd(value, index + 1);
      if (destinationEnd === -1) {
        return false;
      }

      balance.linkDepth -= 1;
      index = destinationEnd + 1;
      continue;
    }

    if (value[index] === '\\') {
      index += 1;
      continue;
    }

    const delimiter = INLINE_FORMAT_DELIMITERS.find(candidate =>
      value.startsWith(candidate, index)
    );
    if (!delimiter) {
      return false;
    }

    balance.formatDelimiterCounts.set(
      delimiter,
      (balance.formatDelimiterCounts.get(delimiter) || 0) + 1
    );
    index += delimiter.length;
  }

  return true;
};

const expandInlineMarkdownStart = (content: string, start: number): number => {
  let expandedStart = start;

  while (expandedStart > 0) {
    if (content[expandedStart - 1] === '[') {
      expandedStart -= 1;
      continue;
    }

    const delimiter = INLINE_FORMAT_DELIMITERS.find(
      candidate =>
        expandedStart >= candidate.length &&
        content.slice(expandedStart - candidate.length, expandedStart) === candidate
    );
    if (!delimiter) {
      break;
    }

    expandedStart -= delimiter.length;
  }

  return expandedStart;
};

const expandInlineMarkdownEnd = (content: string, end: number): number => {
  let expandedEnd = end;

  while (expandedEnd < content.length) {
    if (content.startsWith('](', expandedEnd)) {
      const destinationEnd = findInlineLinkDestinationEnd(content, expandedEnd + 1);
      if (destinationEnd === -1) {
        break;
      }

      expandedEnd = destinationEnd + 1;
      continue;
    }

    const delimiter = INLINE_FORMAT_DELIMITERS.find(candidate =>
      content.startsWith(candidate, expandedEnd)
    );
    if (!delimiter) {
      break;
    }

    expandedEnd += delimiter.length;
  }

  return expandedEnd;
};

const canBridgeInlineMarkdownGap = (
  content: string,
  left: MarkdownRange,
  right: MarkdownRange
): boolean => {
  const gap = { start: left.end, end: right.start };
  return parseInlineMarkdownSyntax(content.slice(gap.start, gap.end), {
    formatDelimiterCounts: new Map(),
    linkDepth: 0,
  });
};

const mergeInlineMarkdownRun = (content: string, segments: MarkdownRange[]): MarkdownRange[] => {
  const firstSegment = segments[0];
  const lastSegment = segments.at(-1) as MarkdownRange;
  const start = expandInlineMarkdownStart(content, firstSegment.start);
  const end = expandInlineMarkdownEnd(content, lastSegment.end);
  const balance: InlineMarkdownSyntaxBalance = {
    formatDelimiterCounts: new Map(),
    linkDepth: 0,
  };
  const syntaxRanges = [
    { start, end: firstSegment.start },
    ...segments.slice(0, -1).map((segment, index) => ({
      start: segment.end,
      end: segments[index + 1].start,
    })),
    { start: lastSegment.end, end },
  ];
  const hasValidSyntax = syntaxRanges.every(range =>
    parseInlineMarkdownSyntax(content.slice(range.start, range.end), balance)
  );
  const hasBalancedFormatting = Array.from(balance.formatDelimiterCounts.values()).every(
    count => count % 2 === 0
  );

  return hasValidSyntax && balance.linkDepth === 0 && hasBalancedFormatting
    ? [{ start, end }]
    : segments;
};

const mergeInlineMarkdownSegments = (
  content: string,
  segments: MarkdownRange[]
): MarkdownRange[] => {
  if (segments.length === 0) {
    return [];
  }

  const runs: MarkdownRange[][] = [[segments[0]]];

  for (let index = 1; index < segments.length; index += 1) {
    const currentRun = runs.at(-1) as MarkdownRange[];
    const currentSegment = segments[index];
    const previousSegment = currentRun.at(-1) as MarkdownRange;

    if (canBridgeInlineMarkdownGap(content, previousSegment, currentSegment)) {
      currentRun.push(currentSegment);
      continue;
    }

    runs.push([currentSegment]);
  }

  return runs.flatMap(run => mergeInlineMarkdownRun(content, run));
};

export const buildMarkableSegments = (
  content: string,
  segments: MarkdownRange[],
  protectedRanges: MarkdownRange[]
): MarkdownRange[] =>
  mergeInlineMarkdownSegments(content, segments)
    .flatMap(segment => splitSegmentOnParagraphBreaks(content, segment))
    .flatMap(segment => {
      const trimmedSegment = trimSegmentWhitespace(content, segment);
      if (!trimmedSegment) {
        return [];
      }

      const exclusionRanges = protectedRanges.filter(protectedRange => {
        const selectedSourceOverlapsRange = segments.some(sourceSegment =>
          markdownRangesOverlap(sourceSegment, protectedRange)
        );
        const expandedSegmentContainsRange =
          trimmedSegment.start <= protectedRange.start && trimmedSegment.end >= protectedRange.end;
        return selectedSourceOverlapsRange || !expandedSegmentContainsRange;
      });

      return excludeProtectedRanges(trimmedSegment, exclusionRanges)
        .map(fragment => trimSegmentWhitespace(content, fragment))
        .filter((fragment): fragment is MarkdownRange => Boolean(fragment));
    });

export const overlapsProtectedRange = (
  segment: MarkdownRange,
  protectedRanges: MarkdownRange[]
): boolean =>
  protectedRanges.some(protectedRange => markdownRangesOverlap(segment, protectedRange));
