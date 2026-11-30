import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { LessonPdfImageAsset } from '../../../src/services/lesson-generation/lessonGenerationSources.js';
import {
  resolveLessonImageRefs,
  selectCandidatePdfImages,
} from '../../../src/services/visuals/lessonGenerationImages.js';

const image = (
  id: string,
  sourceOrder: number,
  overrides: Partial<LessonPdfImageAsset> = {}
): LessonPdfImageAsset => ({
  caption: `Figura ${id}`,
  dataUrl: 'data:image/png;base64,AA==',
  id,
  mimeType: 'image/png',
  sourceOrder,
  textAfter: '',
  textBefore: '',
  ...overrides,
});

test('PDF image candidates exclude unclear figures and preserve relevance ordering', () => {
  const candidates = selectCandidatePdfImages(
    [
      image('generic', 1, { caption: 'Schema generico', pageNumber: 2 }),
      image('clear', 2, {
        caption: 'Direzione del drittofilo e della cimosa nel tessuto',
        pageNumber: 8,
      }),
      image('unclear', 3, { caption: undefined, pageNumber: 8 }),
    ],
    'Drittofilo e cimosa',
    'Riconoscere la direzione del tessuto',
    () => [8]
  );

  assert.deepEqual(
    candidates.map(candidate => candidate.id),
    ['clear']
  );
});

test('no PDF figure is selected when the model returns no image references', () => {
  const images = [
    image('grain-map', 1, {
      caption: 'Mappa del tessuto con drittofilo, trama e cimosa',
      pageNumber: 8,
    }),
  ];

  const refs = resolveLessonImageRefs({
    contentMarkdown: '## Drittofilo e cimosa\n\nOsserva la direzione dei fili nel tessuto.',
    draftRefs: [],
    images,
    sectionDescription: 'Riconoscere drittofilo, trama e cimosa.',
    sectionTitle: 'La struttura del tessuto',
  });

  assert.deepEqual(refs, []);
});

test('model-selected PDF figures are deduplicated and restricted to available assets', () => {
  const images = [image('valid', 1, { caption: 'Struttura del tessuto' })];
  const refs = resolveLessonImageRefs({
    contentMarkdown: '## Struttura\n\nContenuto.\n\n{{PDF_IMAGE:valid}}',
    draftRefs: [
      { alt: 'Figura valida', anchorHeading: 'Struttura', assetId: 'valid', caption: '' },
      { alt: 'Duplicata', anchorHeading: '', assetId: 'valid', caption: '' },
      { alt: 'Sconosciuta', anchorHeading: '', assetId: 'missing', caption: '' },
    ],
    images,
    sectionDescription: 'Descrizione',
    sectionTitle: 'Titolo',
  });

  assert.deepEqual(
    refs.map(reference => reference.assetId),
    ['valid']
  );
  assert.equal(refs[0]?.caption, 'Struttura del tessuto');
});

test('all verified PDF image placements survive without a per-lesson cap', () => {
  const images = Array.from({ length: 4 }, (_, index) =>
    image(`figure-${index + 1}`, index, { caption: `Figura verificata ${index + 1}` })
  );
  const refs = resolveLessonImageRefs({
    contentMarkdown: images.map(item => `{{PDF_IMAGE:${item.id}}}`).join('\n\n'),
    draftRefs: images.map(item => ({
      alt: item.caption || '',
      anchorHeading: 'Figure',
      assetId: item.id,
      caption: item.caption || '',
    })),
    images,
    sectionDescription: 'Descrizione',
    sectionTitle: 'Titolo',
  });

  assert.deepEqual(
    refs.map(reference => reference.assetId),
    ['figure-1', 'figure-2', 'figure-3', 'figure-4']
  );
});
