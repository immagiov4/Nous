import { segmentLessonPlayback } from '@shared/playback/lessonPlayback';
// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import type { RefObject } from 'react';
import { expect, test, vi } from 'vitest';
import { useTtsTextPicker } from '../../../hooks/reader/useTtsTextPicker.ts';
import { projectReadableSpeech } from '../../../utils/reader/readingText.ts';

const createRect = (top: number, height: number): DOMRect =>
  ({
    bottom: top + height,
    height,
    left: 120,
    right: 620,
    top,
    width: 500,
    x: 120,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;

test('highlights the hovered reading part and selects its TTS chunk without changing the content', async () => {
  const container = document.createElement('section');
  container.innerHTML = `
    <article class="prose">
      <p>Prima parte della lezione.</p>
      <p>Seconda parte con un esempio.</p>
    </article>
  `;
  document.body.appendChild(container);
  const paragraphs = container.querySelectorAll('p');
  vi.spyOn(paragraphs[0] as HTMLElement, 'getBoundingClientRect').mockReturnValue(
    createRect(80, 40)
  );
  const readRect = vi
    .spyOn(paragraphs[1] as HTMLElement, 'getBoundingClientRect')
    .mockReturnValue(createRect(140, 60));
  const onSelectChunk = vi.fn();
  const options = {
    chunkTexts: ['Prima parte della lezione.', 'Seconda parte con un esempio.'],
    contentRef: { current: container } as RefObject<HTMLDivElement | null>,
    onSelectChunk,
  };
  const { result } = renderHook(() => useTtsTextPicker(options));

  act(() => {
    result.current.setIsActive(true);
  });
  await waitFor(() => expect(result.current.isActive).toBe(true));

  act(() => {
    paragraphs[1]?.dispatchEvent(
      new MouseEvent('pointermove', { bubbles: true, clientX: 200, clientY: 160 })
    );
  });

  expect(result.current.hoveredChunkIndex).toBe(1);
  expect(result.current.overlayRects).toEqual([{ height: 60, left: 114, top: 140, width: 512 }]);

  act(() => {
    paragraphs[1]?.dispatchEvent(
      new MouseEvent('click', { bubbles: true, clientX: 200, clientY: 160 })
    );
  });

  expect(readRect).toHaveBeenCalledTimes(1);
  expect(onSelectChunk).toHaveBeenCalledWith(1);
  expect(result.current.isActive).toBe(false);
  expect(container.textContent).toContain('Seconda parte con un esempio.');
});

test('refreshes hover and confirmation geometry after a layout change between frames', async () => {
  const container = document.createElement('div');
  container.innerHTML = '<p>Readable text.</p>';
  const paragraph = container.querySelector('p');
  if (!paragraph) throw new Error('Missing fixture paragraph');
  const readRect = vi.spyOn(paragraph, 'getBoundingClientRect').mockReturnValue(createRect(80, 40));
  const options = {
    chunkTexts: ['Readable text.'],
    contentRef: { current: container },
    onSelectChunk: vi.fn(),
  };
  const { result } = renderHook(() => useTtsTextPicker(options));
  act(() => result.current.setIsActive(true));

  act(() => paragraph.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientY: 90 })));
  expect(result.current.overlayRects[0]?.top).toBe(80);
  await act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  readRect.mockReturnValue(createRect(140, 40));
  act(() =>
    paragraph.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientY: 150 }))
  );
  expect(result.current.overlayRects[0]?.top).toBe(140);
  act(() => paragraph.dispatchEvent(new MouseEvent('click', { bubbles: true, clientY: 150 })));
  expect(result.current.confirmationRects[0]?.top).toBe(140);
  expect(readRect).toHaveBeenCalledTimes(2);
});

test('selects rendered prose entities while retaining literal inline-code entities', async () => {
  const markdown = 'Consideriamo A &amp; B e `$x &amp; y$`.';
  const content = [{ type: 'markdown' as const, markdown }];
  const chunks = projectReadableSpeech(segmentLessonPlayback(content), content);
  const container = document.createElement('section');
  container.innerHTML =
    '<article class="prose"><p>Consideriamo A &amp; B e <code>$x &amp;amp; y$</code>.</p></article>';
  document.body.appendChild(container);
  const paragraph = container.querySelector('p') as HTMLParagraphElement;
  vi.spyOn(paragraph, 'getBoundingClientRect').mockReturnValue(createRect(80, 40));
  const onSelectChunk = vi.fn();
  const { result } = renderHook(() =>
    useTtsTextPicker({
      chunkTexts: chunks,
      contentRef: { current: container } as RefObject<HTMLDivElement | null>,
      onSelectChunk,
    })
  );
  act(() => result.current.setIsActive(true));
  await waitFor(() => expect(result.current.isActive).toBe(true));
  act(() =>
    paragraph.dispatchEvent(
      new MouseEvent('pointermove', { bubbles: true, clientX: 200, clientY: 90 })
    )
  );
  expect(result.current.hoveredChunkIndex).toBe(0);
  act(() =>
    paragraph.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 200, clientY: 90 }))
  );
  expect(onSelectChunk).toHaveBeenCalledWith(0);
});
