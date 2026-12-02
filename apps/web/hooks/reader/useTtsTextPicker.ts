import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import {
  buildReadableTextElements,
  type ReadableTextElement,
} from '../../utils/reader/readingText.ts';

const OVERLAY_HORIZONTAL_INSET_PX = 6;
const CONFIRMATION_DURATION_MS = 900;

interface TtsTextPickerOverlayRect {
  height: number;
  left: number;
  top: number;
  width: number;
}

interface UseTtsTextPickerParams {
  chunkTexts: string[];
  contentRef: RefObject<HTMLDivElement | null>;
  onSelectChunk: (chunkIndex: number) => void;
}

interface ReadableChunkMatch extends ReadableTextElement {
  chunkIndexes: number[];
}

const normalizeText = (text: string): string => text.replaceAll(/\s+/gu, ' ').trim();

const findMatchingChunkIndexes = (elementText: string, chunkTexts: string[]): number[] => {
  const normalizedElementText = normalizeText(elementText);
  if (!normalizedElementText) {
    return [];
  }

  return chunkTexts.flatMap((chunkText, index) => {
    const isMatch =
      chunkText === normalizedElementText ||
      chunkText.includes(normalizedElementText) ||
      normalizedElementText.includes(chunkText);
    return isMatch ? [index] : [];
  });
};

const buildReadableChunkMatches = (
  container: HTMLElement,
  chunkTexts: string[]
): ReadableChunkMatch[] => {
  const normalizedChunks = chunkTexts.map(normalizeText);
  return buildReadableTextElements(container)
    .map(readableElement => ({
      ...readableElement,
      chunkIndexes: findMatchingChunkIndexes(readableElement.text, normalizedChunks),
    }))
    .filter(match => match.chunkIndexes.length > 0);
};

const findEventMatch = (
  matches: ReadableChunkMatch[],
  eventTarget: EventTarget | null
): ReadableChunkMatch | null => {
  if (!(eventTarget instanceof Node)) {
    return null;
  }

  return matches.find(match => match.element.contains(eventTarget)) ?? null;
};

const resolveHoveredChunkIndex = (
  match: ReadableChunkMatch,
  clientY: number,
  readRect: (element: HTMLElement) => DOMRect
): number => {
  if (match.chunkIndexes.length === 1) {
    return match.chunkIndexes[0] ?? 0;
  }

  const rect = readRect(match.element);
  const relativeY = rect.height > 0 ? (clientY - rect.top) / rect.height : 0;
  const boundedProgress = Math.min(Math.max(relativeY, 0), 0.999_999);
  const candidateIndex = Math.floor(boundedProgress * match.chunkIndexes.length);
  return match.chunkIndexes[candidateIndex] ?? match.chunkIndexes[0] ?? 0;
};

const buildOverlayRects = (
  matches: ReadableChunkMatch[],
  chunkIndex: number,
  readRect: (element: HTMLElement) => DOMRect
): TtsTextPickerOverlayRect[] =>
  matches.flatMap(match => {
    const candidateIndex = match.chunkIndexes.indexOf(chunkIndex);
    if (candidateIndex === -1) {
      return [];
    }

    const rect = readRect(match.element);
    const segmentHeight = rect.height / match.chunkIndexes.length;
    return [
      {
        height: segmentHeight,
        left: rect.left - OVERLAY_HORIZONTAL_INSET_PX,
        top: rect.top + segmentHeight * candidateIndex,
        width: rect.width + OVERLAY_HORIZONTAL_INSET_PX * 2,
      },
    ];
  });

const areOverlayRectsEqual = (
  currentRects: TtsTextPickerOverlayRect[],
  nextRects: TtsTextPickerOverlayRect[]
): boolean =>
  currentRects.length === nextRects.length &&
  currentRects.every((currentRect, index) => {
    const nextRect = nextRects[index];
    return (
      currentRect.height === nextRect?.height &&
      currentRect.left === nextRect.left &&
      currentRect.top === nextRect.top &&
      currentRect.width === nextRect.width
    );
  });

export const useTtsTextPicker = ({
  chunkTexts,
  contentRef,
  onSelectChunk,
}: UseTtsTextPickerParams) => {
  const [isActive, setIsActiveState] = useState(false);
  const [hoveredChunkIndex, setHoveredChunkIndex] = useState<number | null>(null);
  const [overlayRects, setOverlayRects] = useState<TtsTextPickerOverlayRect[]>([]);
  const [confirmationRects, setConfirmationRects] = useState<TtsTextPickerOverlayRect[]>([]);
  const confirmationTimeoutRef = useRef<number | null>(null);

  const clearHighlight = useCallback(() => {
    setHoveredChunkIndex(currentIndex => (currentIndex === null ? currentIndex : null));
    setOverlayRects(currentRects => (currentRects.length === 0 ? currentRects : []));
  }, []);

  const setIsActive = useCallback(
    (nextIsActive: boolean) => {
      setIsActiveState(currentIsActive =>
        currentIsActive === nextIsActive ? currentIsActive : nextIsActive
      );
      if (!nextIsActive) {
        clearHighlight();
      }
    },
    [clearHighlight]
  );

  useEffect(() => {
    if (!isActive) {
      return;
    }

    const container = contentRef.current;
    if (!container) {
      return;
    }

    const matches = buildReadableChunkMatches(container, chunkTexts);
    if (matches.length === 0) {
      return;
    }

    const previousCursor = container.style.cursor;
    container.style.cursor = 'crosshair';

    const rects = new Map<HTMLElement, DOMRect>();
    let frame: number | undefined;
    let highlighted: { chunkIndex: number; rects: TtsTextPickerOverlayRect[] } | null = null;
    const readRect = (element: HTMLElement) => {
      const cached = rects.get(element);
      if (cached) return cached;
      const rect = element.getBoundingClientRect();
      rects.set(element, rect);
      frame ??= globalThis.requestAnimationFrame(() => {
        rects.clear();
        highlighted = null;
        frame = undefined;
      });
      return rect;
    };
    const resetHighlight = () => {
      rects.clear();
      highlighted = null;
      clearHighlight();
    };
    const updateHighlight = (event: MouseEvent) => {
      const match = findEventMatch(matches, event.target);
      if (!match) {
        resetHighlight();
        return null;
      }

      const chunkIndex = resolveHoveredChunkIndex(match, event.clientY, readRect);
      if (highlighted?.chunkIndex === chunkIndex) return highlighted;
      const nextRects = buildOverlayRects(matches, chunkIndex, readRect);
      highlighted = { chunkIndex, rects: nextRects };
      setHoveredChunkIndex(chunkIndex);
      setOverlayRects(currentRects =>
        areOverlayRectsEqual(currentRects, nextRects) ? currentRects : nextRects
      );
      return highlighted;
    };

    const handlePointerMove = (event: PointerEvent) => {
      updateHighlight(event);
    };
    const handleClick = (event: MouseEvent) => {
      const selection = updateHighlight(event);
      if (!selection) return;

      event.preventDefault();
      event.stopImmediatePropagation();
      setConfirmationRects(selection.rects);
      if (confirmationTimeoutRef.current !== null) {
        globalThis.clearTimeout(confirmationTimeoutRef.current);
      }
      confirmationTimeoutRef.current = globalThis.window.setTimeout(() => {
        confirmationTimeoutRef.current = null;
        setConfirmationRects([]);
      }, CONFIRMATION_DURATION_MS);
      onSelectChunk(selection.chunkIndex);
      setIsActive(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsActive(false);
      }
    };

    container.addEventListener('pointermove', handlePointerMove);
    container.addEventListener('pointerleave', resetHighlight);
    container.addEventListener('click', handleClick, true);
    globalThis.addEventListener('keydown', handleKeyDown);
    globalThis.addEventListener('scroll', resetHighlight, true);
    globalThis.addEventListener('resize', resetHighlight);

    return () => {
      container.style.cursor = previousCursor;
      container.removeEventListener('pointermove', handlePointerMove);
      container.removeEventListener('pointerleave', resetHighlight);
      container.removeEventListener('click', handleClick, true);
      globalThis.removeEventListener('keydown', handleKeyDown);
      globalThis.removeEventListener('scroll', resetHighlight, true);
      globalThis.removeEventListener('resize', resetHighlight);
      if (frame !== undefined) globalThis.cancelAnimationFrame(frame);
    };
  }, [chunkTexts, clearHighlight, contentRef, isActive, onSelectChunk, setIsActive]);

  useEffect(
    () => () => {
      if (confirmationTimeoutRef.current !== null) {
        globalThis.clearTimeout(confirmationTimeoutRef.current);
      }
    },
    []
  );

  return {
    confirmationRects,
    hoveredChunkIndex,
    isActive,
    overlayRects,
    setIsActive,
  };
};
