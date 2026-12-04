// @vitest-environment jsdom
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import MarkdownRenderer from '../../../components/shared/MarkdownRenderer.tsx';

const { loadSyntaxHighlighter } = vi.hoisted(() => ({ loadSyntaxHighlighter: vi.fn() }));

vi.mock('react-syntax-highlighter/dist/esm/prism-light', async importOriginal => {
  loadSyntaxHighlighter();
  return importOriginal();
});

test('defers Prism until a supported code fence renders and highlights language aliases', async () => {
  const prose = render(<MarkdownRenderer content={'Prose with `inline()` and $x + y$.'} />);
  expect(prose.container.querySelector('code')).toHaveTextContent('inline()');
  expect(loadSyntaxHighlighter).not.toHaveBeenCalled();
  prose.unmount();

  const { container } = render(
    <MarkdownRenderer content={'```js\nconst answer = 42;\n```\n\n```html\n<p>ok</p>\n```'} />
  );

  const plainCodeBlock = container.querySelector('pre');
  const plainCode = plainCodeBlock?.querySelector('code');
  expect(plainCode).toHaveTextContent('const answer = 42;');
  if (!plainCode) throw new Error('Expected the plain code fallback');
  const selection = document.getSelection();
  const range = document.createRange();
  range.selectNodeContents(plainCode);
  selection?.addRange(range);
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  expect(selection?.toString()).toBe('const answer = 42;');
  expect(plainCode.querySelector('span')).toBeNull();
  expect(container.querySelector('code.language-markup span')).toBeInTheDocument();

  selection?.removeAllRanges();
  fireEvent(document, new Event('selectionchange'));
  await waitFor(() => {
    expect(container.querySelector('code.language-javascript span')).toHaveTextContent('const');
    expect(container.querySelector('code.language-markup')).toHaveTextContent('<p>ok</p>');
  });
  expect(loadSyntaxHighlighter).toHaveBeenCalledTimes(1);
  expect(container.querySelector('pre')).toBe(plainCodeBlock);
});
