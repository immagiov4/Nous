import { expect, test, vi } from 'vitest';

import {
  inspectLessonVisualForReview,
  lintLessonSvg,
} from '../../../src/services/visuals/lessonGenerationVisualReview.js';

const rendererLoaded = vi.hoisted(() => vi.fn());
vi.mock('@resvg/resvg-js', async importOriginal => {
  rendererLoaded();
  return importOriginal();
});

test('loads the native renderer only for SVG previews and retries a failed import', async () => {
  expect(rendererLoaded).not.toHaveBeenCalled();
  await expect(
    inspectLessonVisualForReview({
      visual: { code: '<svg viewBox="0 0 680 200"></svg>', kind: 'svg' },
    })
  ).resolves.toBeNull();
  expect(rendererLoaded).not.toHaveBeenCalled();
  const review = () =>
    inspectLessonVisualForReview({
      visual: {
        code: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 200"><text x="100" y="100">Primo</text><text x="100" y="100">Secondo</text></svg>',
        kind: 'svg',
      },
    });
  const error = new Error('Resvg import failed');
  rendererLoaded.mockImplementationOnce(() => {
    throw error;
  });
  await expect(review()).rejects.toMatchObject({ cause: error });
  expect(rendererLoaded).toHaveBeenCalledOnce();
  vi.doUnmock('@resvg/resvg-js');
  expect((await review())?.preview).toMatch(/^data:image\/png;base64,iVBORw0KGgo/u);
});

test('an SVG with overlapping labels requests review with a rendered preview', async () => {
  const original = {
    code: '<svg viewBox="0 0 680 200"><text x="100" y="100">Primo</text><text x="100" y="100">Secondo</text></svg>',
    kind: 'svg' as const,
  };

  const result = await inspectLessonVisualForReview({
    renderSvgPreview: async () => 'data:image/png;base64,cHJldmlldw==',
    visual: original,
  });

  expect(result).toEqual({
    issues: [expect.stringContaining('overlap')],
    preview: 'data:image/png;base64,cHJldmlldw==',
  });
});

test('a structurally sound SVG skips review while HTML requests one pass', async () => {
  const renderSvgPreview = vi.fn();
  expect(
    await inspectLessonVisualForReview({
      renderSvgPreview,
      visual: {
        code: '<svg viewBox="0 0 680 200"><text x="100" y="100">Etichetta</text></svg>',
        kind: 'svg',
      },
    })
  ).toBeNull();
  expect(renderSvgPreview).not.toHaveBeenCalled();

  expect(
    await inspectLessonVisualForReview({
      visual: { code: '<style></style><div></div><script></script>', kind: 'html' },
    })
  ).toEqual({ issues: [] });
  expect(
    await inspectLessonVisualForReview({
      visual: { code: 'classDiagram\nA <|-- B', kind: 'mermaid' },
    })
  ).toBeNull();
});

test('the SVG linter accepts a corrected layout', () => {
  expect(
    lintLessonSvg(
      '<svg viewBox="0 0 680 200"><text x="100" y="70">Primo</text><text x="100" y="130">Secondo</text></svg>'
    )
  ).toEqual([]);
});

test('the SVG linter measures bounds against the declared viewBox width', () => {
  expect(
    lintLessonSvg('<svg viewBox="0 0 820 200"><text x="740" y="100">Etichetta</text></svg>')
  ).toEqual([]);
});
