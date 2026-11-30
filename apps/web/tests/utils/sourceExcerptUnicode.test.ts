import { buildCompactSnippet } from '@shared/pdf/pdfTextIndex';
import { formatSourceArchiveIndex } from '@shared/source/sourceArchiveIndex';
import { expect, test } from 'vitest';
import { clipText } from '../../utils/text';

test('saved archive previews exclude old partial boundary characters before prompt formatting', () => {
  const original = `𝑋${'a'.repeat(7_997)}𝑋tail`;
  const index = {
    entries: [
      {
        kind: 'file' as const,
        path: 'symbols.txt',
        contentKind: 'text' as const,
        byteSize: original.length,
        preview: original.slice(0, 8_000),
      },
    ],
  };
  const before = JSON.stringify(index);
  const formatted = formatSourceArchiveIndex(index, { previewBudgetChars: 8_000 });
  expect(formatted.split('\n').at(-1)).toBe(`𝑋${'a'.repeat(7_997)}`);
  expect(formatted).not.toMatch(/[\uD800-\uDFFF]/u);
  expect(JSON.stringify(index)).toBe(before);
});

test.each([
  ['head cut', 311, `${'a'.repeat(311)} ... ${'z'.repeat(163)}`],
  ['tail cut', 836, `${'a'.repeat(312)} ... ${'z'.repeat(162)}`],
  ['inside head', 310, `${'a'.repeat(310)}𝑋 ... ${'z'.repeat(163)}`],
  ['inside tail', 837, `${'a'.repeat(312)} ... 𝑋${'z'.repeat(161)}`],
] as const)('compact PDF source snippets fit the cap with a symbol at %s', (_name, offset, expected) => {
  const text = `${'a'.repeat(offset)}𝑋${'z'.repeat(1000 - offset - 2)}`;
  const snippet = buildCompactSnippet(text, 480);
  expect(!/[\uD800-\uDFFF]/u.test(snippet)).toBe(true);
  expect(snippet.length).toBeLessThanOrEqual(480);
  expect(snippet).toBe(expected);
});

test.each([
  0, 1, 5, 10, 40, 80, 480,
])('compact snippets fit a %s-unit budget for BMP and supplementary text', budget => {
  for (const text of ['abcdefghij'.repeat(100), '𝑋'.repeat(500)]) {
    const snippet = buildCompactSnippet(text, budget);
    expect(snippet.length).toBeLessThanOrEqual(budget);
    expect(snippet).not.toMatch(/[\uD800-\uDFFF]/u);
  }
});

test('archive previews and assessment excerpts respect quotas with complete boundary characters', () => {
  const text = 'abcdefghi𝑋tail';
  const preview = formatSourceArchiveIndex(
    {
      entries: [
        {
          kind: 'file',
          contentKind: 'text',
          path: 'symbols.txt',
          preview: text,
        },
      ],
    },
    { previewBudgetChars: 10 }
  );
  const clipped = clipText(text, 10, '[truncated]');
  expect(preview).not.toMatch(/[\uD800-\uDFFF]/u);
  expect(preview.split('\n').at(-1)).toBe('abcdefghi');
  expect(clipped).not.toMatch(/[\uD800-\uDFFF]/u);
  expect(clipped).toBe('abcdefghi\n\n[truncated]');
});
