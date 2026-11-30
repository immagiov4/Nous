import {
  MAX_LESSON_COMBINED_SOURCE_CONTEXT_CHARS,
  MAX_LESSON_SOURCE_CONTEXT_CHARS,
} from '@shared/source/lessonSourceContext';
import { expect, test, vi } from 'vitest';
import { buildLegacySourceFixture } from '../../../../web/tests/helpers/legacySourceIndex.ts';
import type { ProjectStore } from '../../../src/projects/persistence/types.js';
import { resolveLessonSourceMaterials } from '../../../src/services/lesson-generation/lessonGenerationPreparation.js';
import {
  buildMappedSourceContext,
  buildStoredDocumentSourceContext,
  isPdfAssetSoftTimeoutError,
  LessonSourceUnavailableError,
  mergeSources,
  parseResearchSource,
  readConfiguredProjectLanguage,
  readOriginalSourceNames,
  readProjectLanguage,
  withPdfAssetSoftTimeout,
} from '../../../src/services/lesson-generation/lessonGenerationSources.js';
import { readLessonPrimarySources } from '../../../src/services/lesson-generation/lessonPrimarySourceContext.js';

test.each([
  'source',
  'combined',
] as const)('lesson %s context keeps complete characters within its excerpt limit', async boundary => {
  const name = 'symbols.txt';
  const prefix = `ORIGINAL SOURCE: ${name}\n`;
  const firstText = 'a'.repeat(MAX_LESSON_SOURCE_CONTEXT_CHARS);
  const offset =
    boundary === 'source'
      ? MAX_LESSON_SOURCE_CONTEXT_CHARS - 1
      : MAX_LESSON_COMBINED_SOURCE_CONTEXT_CHARS -
        2 * (prefix.length + firstText.length + '\n\n---\n\n'.length) -
        prefix.length -
        1;
  const text = `${'b'.repeat(offset)}𝑋${'z'.repeat(100)}`;
  const contents = boundary === 'source' ? [text] : [firstText, firstText, text];
  const store = {
    loadProjectSources: vi.fn().mockResolvedValue(
      contents.map((content, index) => ({
        file: { name, mimeType: 'text/plain', data: Buffer.from(content).toString('base64') },
        ref: { id: `source-${index}`, hash: 'a'.repeat(64) },
      }))
    ),
  } as unknown as ProjectStore;
  const context = await buildStoredDocumentSourceContext({
    store,
    userId: 'user',
    projectId: 'project',
    section: {},
    signal: new AbortController().signal,
    primarySourceId: '',
  });
  const parts = readLessonPrimarySources(context);
  expect(parts?.every(part => !/[\uD800-\uDFFF]/u.test(part.text))).toBe(true);
  expect(parts?.at(-1)?.text).toBe(`${prefix}${'b'.repeat(offset)}\n[truncated source excerpt]`);
  const cap =
    boundary === 'source'
      ? prefix.length + MAX_LESSON_SOURCE_CONTEXT_CHARS
      : MAX_LESSON_COMBINED_SOURCE_CONTEXT_CHARS;
  expect(parts?.reduce((length, part) => length + part.text.length, 0)).toBeLessThanOrEqual(
    cap + '\n[truncated source excerpt]'.length
  );
});

const extraction = vi.hoisted(() => ({ extractPdfText: vi.fn() }));
vi.mock('../../../src/services/pdf/pdfTextExtractor.js', async original => ({
  ...(await original<typeof import('../../../src/services/pdf/pdfTextExtractor.js')>()),
  extractPdfText: extraction.extractPdfText,
}));

test.each([
  true,
  false,
])('reuses a prepared PDF only when its source hash matches: %s', async matches => {
  const sourceHash = 'a'.repeat(64);
  const prepared = {
    text: 'Persisted machine transcription.',
    pages: [
      {
        pageNumber: 7,
        text: 'Persisted machine transcription.',
        provenance: {
          kind: 'vision-transcription',
          pageNumber: 7,
          model: 'recorded',
          provider: 'recorded',
        },
      },
    ],
    sourceHash: matches ? sourceHash : 'b'.repeat(64),
    parser: 'pdf-parse',
    usedFallbackParser: true,
    outline: [],
    outlineOrigin: 'none',
  };
  extraction.extractPdfText.mockReset();
  extraction.extractPdfText.mockResolvedValue({
    ...prepared,
    sourceHash,
    text: 'Fresh source.',
    pages: [{ pageNumber: 1, text: 'Fresh source.' }],
  });
  const file = {
    name: 'synthetic.pdf',
    mimeType: 'application/pdf',
    data: Buffer.from('synthetic PDF bytes').toString('base64'),
  };
  const store = {
    loadProjectSources: vi
      .fn()
      .mockResolvedValue([{ file, ref: { id: 'source-1', hash: sourceHash } }]),
  } as unknown as ProjectStore;
  const result = await resolveLessonSourceMaterials({
    project: {
      sourceKind: 'document',
      source: { ref: { id: 'source-1' }, preparedPdfText: prepared },
    } as never,
    store,
    userId: 'user',
    projectId: 'project',
    sectionId: 'lesson',
    section: {},
    signal: new AbortController().signal,
  });
  expect(readLessonPrimarySources(result.sourceContext)).toEqual([
    {
      source: {
        sourceId: 'source-1',
        title: file.name,
        pageStart: matches ? 7 : 1,
        pageEnd: matches ? 7 : 1,
        ...(matches ? { transcribedPages: [7] } : {}),
      },
      text: `ORIGINAL SOURCE: ${file.name}\n${matches ? prepared.text : 'Fresh source.'}`,
    },
  ]);
  expect(extraction.extractPdfText).toHaveBeenCalledTimes(matches ? 0 : 1);
});

test('restores a legacy document using its authoritative project source identity', async () => {
  const store = {
    loadProjectSources: vi.fn().mockResolvedValue([]),
    loadProjectSource: vi.fn().mockResolvedValue({
      name: 'legacy.txt',
      mimeType: 'text/plain',
      data: Buffer.from('Original text.').toString('base64'),
    }),
  } as unknown as ProjectStore;
  const result = await resolveLessonSourceMaterials({
    project: { sourceKind: 'document', source: { ref: { id: 'original-source-id' } } } as never,
    store,
    userId: 'user',
    projectId: 'project',
    sectionId: 'lesson',
    section: {},
    signal: new AbortController().signal,
  });
  expect(readLessonPrimarySources(result.sourceContext)).toEqual([
    {
      source: { sourceId: 'original-source-id', title: 'legacy.txt' },
      text: 'ORIGINAL SOURCE: legacy.txt\nOriginal text.',
    },
  ]);
});

test('keeps document delimiters outside original source excerpts', async () => {
  const contents = ['Prima parte.\n---\nSeconda parte.', 'Altro documento.'];
  const store = {
    loadProjectSources: vi.fn().mockResolvedValue(
      contents.map((content, index) => ({
        file: {
          name: `document-${index}.txt`,
          mimeType: 'text/plain',
          data: Buffer.from(content).toString('base64'),
        },
        ref: { id: `source-${index}`, hash: 'a'.repeat(64) },
      }))
    ),
  } as unknown as ProjectStore;
  const context = await buildStoredDocumentSourceContext({
    store,
    userId: 'user',
    projectId: 'project',
    section: {},
    signal: new AbortController().signal,
    primarySourceId: '',
  });
  expect(readLessonPrimarySources(context)).toEqual(
    contents.map((content, index) => ({
      source: { sourceId: `source-${index}`, title: `document-${index}.txt` },
      text: `ORIGINAL SOURCE: document-${index}.txt\n${content}`,
    }))
  );
});

const mappedProject = {
  documentIndex: {
    chunks: Array.from({ length: 10 }, (_, index) => ({
      id: `c${String(index + 1).padStart(2, '0')}`,
      sourceId: 'source-a',
      text: `Passage ${index + 1}`,
    })),
  },
} as never;

test('mapped lesson sources project saved legacy chunk boundaries without mutating the index', () => {
  const project = buildLegacySourceFixture(`𝑋${'a'.repeat(7_997)}𝑋${'z'.repeat(7_999)}`);
  const before = JSON.stringify(project);
  const context = buildMappedSourceContext(project as never, {});
  const parts = readLessonPrimarySources(context);
  expect(parts).toHaveLength(2);
  expect(parts?.map(part => part.text).join('\n')).not.toMatch(/[\uD800-\uDFFF]/u);
  expect(parts?.[0].text).toContain('𝑋');
  expect(JSON.stringify(project)).toBe(before);
});

test('explicit chunks take priority over neighbors within the context cap', () => {
  const context = buildMappedSourceContext(mappedProject, {
    primaryChunkIds: ['c02', 'c05', 'c08'],
  });
  expect(readLessonPrimarySources(context)?.flatMap(part => part.source.chunkIds ?? [])).toEqual([
    'c01',
    'c02',
    'c03',
    'c04',
    'c05',
    'c08',
  ]);
});

test.each([
  ['missing'],
  ['c02', 'missing'],
])('explicit unresolved mappings fail source resolution: %j', (...chunkIds) => {
  expect(() =>
    buildMappedSourceContext(mappedProject, {
      sourceReferences: [{ sourceId: 'source-a', chunkIds }],
    })
  ).toThrow(LessonSourceUnavailableError);
});

test('absent mappings retain the default document excerpts', () => {
  const context = buildMappedSourceContext(mappedProject, {});
  expect(readLessonPrimarySources(context)?.flatMap(part => part.source.chunkIds ?? [])).toEqual([
    'c01',
    'c02',
  ]);
});

test.each([
  ['https://example.org/docs/API', 'https://example.org/docs/api'],
  ['https://example.org/?Key=Value', 'https://example.org/?key=Value'],
  ['https://example.org/?key=Value', 'https://example.org/?key=value'],
  ['https://example.org/#API', 'https://example.org/#api'],
])('source identity preserves URL component case: %s', (first, second) => {
  expect(
    mergeSources([
      { title: 'First', url: first },
      { title: 'Second', url: second },
    ])
  ).toHaveLength(2);
});

test('source identity normalizes scheme and host case and retains sourceId precedence', () => {
  expect(
    mergeSources([
      { title: 'First', url: 'HTTPS://EXAMPLE.ORG/docs/API' },
      { title: 'Second', url: 'https://example.org/docs/API/' },
    ])
  ).toHaveLength(1);
  expect(
    mergeSources([
      { sourceId: 'source-a', title: 'First', url: 'https://example.org/A' },
      { sourceId: 'source-a', title: 'Second', url: 'https://example.org/B' },
      { sourceId: 'source-b', title: 'Third', url: 'https://example.org/A' },
    ])
  ).toHaveLength(2);
});

test.each([
  ['whitespace-only', { language: '   ' }],
  ['non-string', { language: 7 } as never],
] as const)('project language ignores %s profile values', (_case, userProfile) => {
  const project = {
    id: 'project-language',
    version: '1',
    userProfile,
    createdAt: '2026-08-28T00:00:00.000Z',
    updatedAt: '2026-08-28T00:00:00.000Z',
    lastOpenedAt: '2026-08-28T00:00:00.000Z',
  };

  expect(readConfiguredProjectLanguage(project)).toBeUndefined();
  expect(readProjectLanguage(project)).toBe('Italiano');
});

test('PDF image extraction aborts after the approved 90 second soft timeout', async () => {
  vi.useFakeTimers();
  try {
    let operationSignal: AbortSignal | undefined;
    const result = withPdfAssetSoftTimeout(signal => {
      operationSignal = signal;
      return new Promise<never>(() => undefined);
    }, new AbortController().signal);
    const rejection = expect(result).rejects.toSatisfy(isPdfAssetSoftTimeoutError);
    await vi.advanceTimersByTimeAsync(89_999);
    expect(operationSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(operationSignal?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test('mapped source context preserves chunk boundaries and heading paths', () => {
  const context = buildMappedSourceContext(
    {
      createdAt: '2026-07-27T00:00:00.000Z',
      documentIndex: {
        chunks: [
          {
            headingPath: ['Basi', 'Definizioni'],
            id: 'source-a:chunk-001',
            sourceId: 'source-a',
            text: 'Definizione del concetto.',
          },
          {
            headingPath: ['Applicazione'],
            id: 'source-b:chunk-001',
            sourceId: 'source-b',
            text: 'Contenuto di un altro file.',
          },
        ],
        kind: 'pdf-text-index',
      },
      id: 'project-source-context',
      lastOpenedAt: '2026-07-27T00:00:00.000Z',
      updatedAt: '2026-07-27T00:00:00.000Z',
      version: '4.1',
    },
    {
      primaryChunkIds: ['source-a:chunk-001'],
      sourceReferences: [{ chunkIds: ['source-a:chunk-001'], sourceId: 'source-a' }],
    }
  );

  const parts = readLessonPrimarySources(context);
  expect(parts?.[0].source).toMatchObject({
    sourceId: 'source-a',
    chunkIds: ['source-a:chunk-001'],
  });
  expect(parts?.[0].text).toContain(
    'CHUNK source-a:chunk-001\nHeading path: Basi > Definizioni\nDefinizione del concetto.'
  );
  expect(context).not.toContain('Contenuto di un altro file.');
});

test('source merge deduplicates equivalent URLs while preserving original provenance', () => {
  const merged = mergeSources(
    [{ note: 'Materiale originale del corso', title: 'dispensa.pdf' }],
    [{ title: 'Docs nel corso', url: 'https://example.com/docs' }],
    [
      {
        note: 'Conferma il fondamento.',
        title: 'Documentazione ufficiale',
        url: 'https://example.com/docs/',
      },
    ]
  );

  expect(merged).toEqual([
    { note: 'Materiale originale del corso', title: 'dispensa.pdf' },
    {
      note: 'Conferma il fondamento.',
      title: 'Docs nel corso',
      url: 'https://example.com/docs',
    },
  ]);
});

test('legacy YouTube transcript metadata becomes canonical before source merging', () => {
  const parsed = parseResearchSource({
    title: 'Tutorial pratico',
    url: 'https://www.youtube.com/watch?v=test',
    videoClip: { endSeconds: 92, startSeconds: 65 },
    youtubeTranscript: {
      ranges: [{ endSeconds: 93, startSeconds: 65 }],
      text: '[01:05] Primo passaggio.',
    },
  });
  if (!parsed) throw new Error('Expected a parsed source.');

  const [merged] = mergeSources(
    [{ title: 'Tutorial gia noto', url: 'https://www.youtube.com/watch?v=test' }],
    [parsed]
  );

  expect(merged?.videoClip).toEqual({ endSeconds: 92, startSeconds: 65 });
  expect(merged?.youtubeTranscript).toEqual({
    segments: [{ endSeconds: 93, startSeconds: 65, text: 'Primo passaggio.' }],
  });
});

test('legacy unknown source references do not hide every original course source', () => {
  const sources = readOriginalSourceNames(
    {
      source: {
        sources: [
          { id: 'source-a', name: 'dispensa-a.pdf' },
          { id: 'source-b', name: 'dispensa-b.pdf' },
        ],
      },
    } as never,
    { sourceReferences: [{ sourceId: 'legacy-source-id' }] }
  );

  expect(sources.map(source => source.title)).toEqual(['dispensa-a.pdf', 'dispensa-b.pdf']);
});

test('original course sources retain their stable id, chunks, and original page range', () => {
  const sources = readOriginalSourceNames(
    {
      source: {
        sources: [
          { id: 'source-a', name: 'dispensa-a.pdf' },
          { id: 'source-b', name: 'dispensa-b.pdf' },
        ],
      },
    } as never,
    {
      sourceReferences: [
        {
          chunkIds: ['source-b:chunk-4', 'source-b:chunk-5'],
          pageEnd: 12,
          pageStart: 10,
          sourceId: 'source-b',
        },
      ],
    }
  );

  expect(sources).toEqual([
    {
      chunkIds: ['source-b:chunk-4', 'source-b:chunk-5'],
      note: 'Materiale originale del corso',
      pageEnd: 12,
      pageStart: 10,
      sourceId: 'source-b',
      title: 'dispensa-b.pdf',
    },
  ]);
});

test('single detached course source keeps its stable id in regenerated dossiers', () => {
  const sources = readOriginalSourceNames(
    {
      source: {
        file: {
          data: '',
          mimeType: 'application/pdf',
          name: 'dispensa.pdf',
          sourceId: 'source-primary',
        },
        kind: 'pdf',
        ref: { id: 'source-primary' },
      },
    } as never,
    { primaryChunkIds: ['chunk-022'] }
  );

  expect(sources).toEqual([
    {
      note: 'Materiale originale del corso',
      sourceId: 'source-primary',
      title: 'dispensa.pdf',
    },
  ]);
});

test('retrieves only the referenced source from a thirty-document course', async () => {
  const sources = Array.from({ length: 30 }, (_, index) => ({
    file: { name: `notes-${index}.txt`, mimeType: 'text/plain', data: '' },
    ref: { id: `source-${index}`, hash: 'hash' },
  }));
  const loadProjectSourceById = vi.fn().mockResolvedValue({
    name: 'notes-29.txt',
    mimeType: 'text/plain',
    data: Buffer.from('Final source content.').toString('base64'),
  });
  const store = {
    loadProjectSources: vi.fn().mockResolvedValue(sources),
    loadProjectSourceById,
  } as unknown as ProjectStore;
  const result = await buildStoredDocumentSourceContext({
    store,
    userId: 'user',
    projectId: 'project',
    section: { sourceReferences: [{ sourceId: 'source-29' }] },
    signal: new AbortController().signal,
    primarySourceId: 'source-0',
  });
  expect(loadProjectSourceById).toHaveBeenCalledExactlyOnceWith('user', 'project', 'source-29');
  expect(readLessonPrimarySources(result)).toEqual([
    expect.objectContaining({
      source: { sourceId: 'source-29', title: 'notes-29.txt' },
      text: expect.stringContaining('Final source content.'),
    }),
  ]);
});
