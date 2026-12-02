import { PDF_PAGE_TEXT_SEPARATOR } from './pdfDocumentPolicy';
import type { PdfPageProvenance } from './pdfTranscription';

export interface PdfTextPage {
  provenance?: PdfPageProvenance;
  pageNumber: number;
  text: string;
}

export const normalizePdfWhitespace = (text: string): string =>
  text
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .replaceAll(/[ \t]+/g, ' ')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trim();

interface PdfPageLayoutEntry extends PdfTextPage {
  startOffset: number;
  endOffset: number;
}

export interface PdfPageTextLayout {
  text: string;
  pages: PdfPageLayoutEntry[];
}

const getPageDistanceFromOffset = (page: PdfPageLayoutEntry, offset: number): number => {
  if (offset < page.startOffset) return page.startOffset - offset;
  if (offset > page.endOffset) return offset - page.endOffset;
  return 0;
};

export const buildPdfPageTextLayout = (
  pages: readonly PdfTextPage[] | null | undefined
): PdfPageTextLayout | null => {
  if (!Array.isArray(pages) || pages.length === 0) return null;
  let combinedText = '';
  const normalizedPages = [...pages]
    .filter(
      (page): page is PdfTextPage =>
        Boolean(page) && Number.isInteger(page.pageNumber) && page.pageNumber > 0
    )
    .sort((left, right) => left.pageNumber - right.pageNumber)
    .map(page => {
      const normalizedText = normalizePdfWhitespace(page.text || '');
      if (combinedText.length > 0 && normalizedText.length > 0) {
        combinedText += PDF_PAGE_TEXT_SEPARATOR;
      }
      const startOffset = combinedText.length;
      if (normalizedText.length > 0) combinedText += normalizedText;
      return {
        ...page,
        pageNumber: page.pageNumber,
        text: normalizedText,
        startOffset,
        endOffset: combinedText.length,
      };
    });
  return { text: combinedText, pages: normalizedPages };
};

/** Find the first item in the matching suffix of an ordered array. */
export const findFirstSortedIndex = <T>(
  items: readonly T[],
  matches: (item: T) => boolean
): number => {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (matches(items[middle])) high = middle;
    else low = middle + 1;
  }
  return low;
};

/** Reuse the non-empty page layout for all the chunks in a document. */
export const createChunkPageSpanResolver = (pageLayout: PdfPageTextLayout | null | undefined) => {
  const pages =
    pageLayout?.pages
      .filter(page => page.endOffset > page.startOffset)
      .sort((left, right) => left.startOffset - right.startOffset) ?? [];
  return (
    startOffset: number,
    endOffset: number
  ): { startPage: number; endPage: number } | null => {
    if (!pages.length) return null;
    const normalizedEndOffset = Math.max(startOffset + 1, endOffset);
    const first = findFirstSortedIndex(pages, page => page.endOffset > startOffset);
    const afterLast = findFirstSortedIndex(pages, page => page.startOffset >= normalizedEndOffset);
    if (first < afterLast && !Number.isNaN(normalizedEndOffset)) {
      return { startPage: pages[first].pageNumber, endPage: pages[afterLast - 1].pageNumber };
    }

    const midpoint = (startOffset + normalizedEndOffset) / 2;
    if (!Number.isFinite(midpoint)) {
      return { startPage: pages[0].pageNumber, endPage: pages[0].pageNumber };
    }
    const right = findFirstSortedIndex(pages, page => page.endOffset >= midpoint);
    const leftPage = pages[right - 1];
    const rightPage = pages[right];
    // The earlier page wins ties in the gap between pages.
    const closest =
      !rightPage ||
      (leftPage &&
        getPageDistanceFromOffset(leftPage, midpoint) <=
          getPageDistanceFromOffset(rightPage, midpoint))
        ? leftPage
        : rightPage;
    return { startPage: closest.pageNumber, endPage: closest.pageNumber };
  };
};

export const resolveChunkPageSpanFromLayout = (
  startOffset: number,
  endOffset: number,
  pageLayout: PdfPageTextLayout | null | undefined
): { startPage: number; endPage: number } | null => {
  const normalizedEndOffset = Math.max(startOffset + 1, endOffset);
  const pages = pageLayout?.pages.filter(page => page.endOffset > page.startOffset) ?? [];
  const pageNumbers = pages
    .filter(page => page.startOffset < normalizedEndOffset && page.endOffset > startOffset)
    .map(page => page.pageNumber);
  if (pageNumbers.length)
    return { startPage: Math.min(...pageNumbers), endPage: Math.max(...pageNumbers) };
  const midpoint = (startOffset + normalizedEndOffset) / 2;
  const distance = (page: PdfPageLayoutEntry) => getPageDistanceFromOffset(page, midpoint);
  pages.sort((left, right) => distance(left) - distance(right));
  const [closest] = pages;
  return closest ? { startPage: closest.pageNumber, endPage: closest.pageNumber } : null;
};
