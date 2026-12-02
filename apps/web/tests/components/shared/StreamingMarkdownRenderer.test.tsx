// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';

const { renderMarkdown } = vi.hoisted(() => ({ renderMarkdown: vi.fn() }));
vi.mock('../../../components/shared/MarkdownRenderer.tsx', () => ({
  default: (props: { content: string; cacheNormalization: boolean }) => {
    renderMarkdown(props);
    return <div data-testid="markdown-renderer">{props.content}</div>;
  },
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
});
