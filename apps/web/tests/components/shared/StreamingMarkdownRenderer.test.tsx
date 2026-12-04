// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react';
import { memo } from 'react';
import { describe, expect, test, vi } from 'vitest';

const { renderMarkdown } = vi.hoisted(() => ({ renderMarkdown: vi.fn() }));
vi.mock('../../../components/shared/MarkdownRenderer.tsx', () => ({
  default: memo((props: { content: string; cacheNormalization: boolean }) => {
    renderMarkdown(props);
    return <div data-testid="markdown-renderer">{props.content}</div>;
  }),
}));

const { default: StreamingMarkdownRenderer } = await import(
  '../../../components/shared/StreamingMarkdownRenderer.tsx'
);

describe('StreamingMarkdownRenderer', () => {
  test('renders only the new markdown when settled content changes', () => {
    const { rerender } = render(<StreamingMarkdownRenderer content="First answer" />);
    renderMarkdown.mockClear();

    rerender(<StreamingMarkdownRenderer content="Revised answer" />);

    expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('Revised answer');
    expect(renderMarkdown).not.toHaveBeenCalledWith(
      expect.objectContaining({ content: 'First answer' })
    );
    expect(renderMarkdown).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Revised answer', cacheNormalization: true })
    );
  });

  test('keeps rendering markdown while batching intermediate streaming updates', () => {
    vi.useFakeTimers();

    const { rerender } = render(<StreamingMarkdownRenderer content="Ciao" isStreaming />);

    expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('Ciao');

    rerender(<StreamingMarkdownRenderer content="Ciao mondo" isStreaming />);
    expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('Ciao');

    act(() => {
      vi.advanceTimersByTime(320);
    });
    expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('Ciao mondo');

    vi.useRealTimers();
  });

  test('flushes the final markdown immediately when streaming completes', () => {
    vi.useFakeTimers();

    const { rerender } = render(<StreamingMarkdownRenderer content="Bozza" isStreaming />);

    rerender(<StreamingMarkdownRenderer content="Bozza finale" isStreaming />);
    expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('Bozza');

    rerender(<StreamingMarkdownRenderer content="Bozza finale" isStreaming={false} />);
    expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('Bozza finale');

    vi.useRealTimers();
  });

  test.each([
    ['Paragraph', ''],
    ['````ts\nfirst\n\n```\nsecond', '\n````'],
    ['~~~\nfirst\n\nsecond', '\n~~~'],
    ['$$\na + b\n\n+ c', '\n$$'],
    ['- first\n\n  continuation\n- second', ''],
    ['| a |\n| --- |\n| b |', ''],
  ])('keeps %j intact and does not render it again when the tail grows', (block, close) => {
    vi.useFakeTimers();
    try {
      const { container, rerender } = render(
        <StreamingMarkdownRenderer content={block} isStreaming />
      );
      const streamingRoot = container.firstElementChild;
      expect(renderMarkdown).toHaveBeenLastCalledWith(
        expect.objectContaining({ content: block, cacheNormalization: false })
      );

      const prefix = `${block}${close}`;
      const append = (tail: string, isStreaming = true) => {
        rerender(
          <StreamingMarkdownRenderer content={`${prefix}\n\n${tail}`} isStreaming={isStreaming} />
        );
        act(() => vi.advanceTimersByTime(140));
      };

      renderMarkdown.mockClear();
      append('Active tail\n');
      expect(container.children).toHaveLength(1);
      expect(container.firstElementChild).toBe(streamingRoot);
      expect(renderMarkdown).toHaveBeenCalledWith(
        expect.objectContaining({ content: prefix, cacheNormalization: false })
      );
      renderMarkdown.mockClear();
      append('Active tail\ncontinues');
      expect(renderMarkdown).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ content: 'Active tail\ncontinues', cacheNormalization: false })
      );

      append('Active tail\ncontinues', false);
      expect(container.children).toHaveLength(1);
      expect(screen.getAllByTestId('markdown-renderer')).toHaveLength(1);
      expect(renderMarkdown).toHaveBeenLastCalledWith(
        expect.objectContaining({
          content: `${prefix}\n\nActive tail\ncontinues`,
          cacheNormalization: true,
        })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test('keeps an HTML container and its paragraphs together', () => {
    const tail = '<div>\n\nInside\n\nStill inside';
    render(<StreamingMarkdownRenderer content={`Intro\n\n${tail}`} isStreaming />);
    expect(renderMarkdown).toHaveBeenCalledWith(
      expect.objectContaining({ content: tail, cacheNormalization: false })
    );
  });

  test('keeps a reference together with its later definition and drops replaced blocks', () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <StreamingMarkdownRenderer content={'Intro\n\n[Reference]\n\nStill here\n'} isStreaming />
      );
      rerender(
        <StreamingMarkdownRenderer
          content={'Intro\n\n[Reference]\n\nStill here\n\n[Reference]: /link\n'}
          isStreaming
        />
      );
      act(() => vi.advanceTimersByTime(140));
      expect(renderMarkdown).toHaveBeenLastCalledWith(
        expect.objectContaining({ content: '[Reference]\n\nStill here\n\n[Reference]: /link\n' })
      );

      rerender(<StreamingMarkdownRenderer content="Replaced answer" isStreaming />);
      expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('Replaced answer');
    } finally {
      vi.useRealTimers();
    }
  });
});
