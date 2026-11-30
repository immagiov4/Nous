import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SOURCE_PREPARATION_FAILURE_MESSAGES } from '@shared/source/sourcePreparation';
import { afterEach, expect, test, vi } from 'vitest';
import { prepareSourceCollection } from '../../../src/projects/sources/sourceIngestion.js';
import { PdfScannedPageLimitError } from '../../../src/services/pdf/pdfTranscriptionPolicy.js';

const mocks = vi.hoisted(() => ({ extract: vi.fn(), prepare: vi.fn() }));
vi.mock('../../../src/services/pdf/pdfTextExtractor.js', async original => ({
  ...(await original<typeof import('../../../src/services/pdf/pdfTextExtractor.js')>()),
  extractPdfText: mocks.extract,
}));
vi.mock('../../../src/services/pdf/pdfPageTranscription.js', () => ({
  preparePdfTextExtraction: mocks.prepare,
}));
const directories: string[] = [];
afterEach(async () => {
  vi.resetAllMocks();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

const fixture = async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nous-transcription-ingestion-'));
  directories.push(directory);
  const path = join(directory, 'sources');
  const bytes = Buffer.from('%PDF-synthetic');
  await writeFile(path, bytes);
  const file = {
    id: 'scan',
    name: 'scan.pdf',
    mimeType: 'application/pdf',
    byteSize: bytes.length,
  };
  const snapshot = {
    id: 'course',
    version: '4.1',
    createdAt: '',
    updatedAt: '',
    lastOpenedAt: '',
    source: {
      kind: 'document',
      sources: [
        {
          ...file,
          hash: '0'.repeat(64),
          status: 'ready',
          preparedPdfText: { text: 'untrusted submitted transcript' },
          file: { ...file, data: '' },
        },
      ],
    },
  };
  const context = {
    userId: 'learner',
    uploadId: 'upload',
    projectId: 'course',
    signal: new AbortController().signal,
    reportProgress: vi.fn(),
  };
  const extracted = {
    text: '',
    pages: [{ pageNumber: 1, text: '' }],
    sourceHash: createHash('sha256').update(bytes).digest('hex'),
    parser: 'pdf-parse' as const,
    usedFallbackParser: true,
    outline: [],
    outlineOrigin: 'none' as const,
  };
  mocks.extract.mockResolvedValue(extracted);
  return { snapshot, upload: { path, files: [file] }, context, extracted, bytes };
};

test('document progress follows actual PDF completion rather than extraction or page order', async () => {
  const input = await fixture();
  const report = input.context.reportProgress;
  const second = { ...input.upload.files[0], id: 'second', name: 'chapter/scan.pdf' };
  input.upload.files.push(second);
  input.snapshot.source.sources.push({
    ...input.snapshot.source.sources[0],
    ...second,
    file: { ...second, data: '' },
  });
  await writeFile(input.upload.path, Buffer.concat([input.bytes, input.bytes]));
  const firstDone = Promise.withResolvers<typeof input.extracted>();
  const secondDone = Promise.withResolvers<typeof input.extracted>();
  mocks.prepare
    .mockResolvedValueOnce({ completion: firstDone.promise })
    .mockResolvedValueOnce({ completion: secondDone.promise });
  const prepared = {
    ...input.extracted,
    text: 'Prepared text',
    pages: [{ pageNumber: 1, text: 'Prepared text' }],
  };
  const preparing = prepareSourceCollection(input);
  try {
    await vi.waitFor(() =>
      expect(report).toHaveBeenLastCalledWith(
        expect.objectContaining({
          documents: [
            { id: 'scan', name: 'scan.pdf', state: 'reading' },
            { id: 'second', name: 'chapter/scan.pdf', state: 'reading' },
          ],
        })
      )
    );
    secondDone.resolve(prepared);
    await vi.waitFor(() =>
      expect(report).toHaveBeenLastCalledWith(
        expect.objectContaining({
          documents: [
            { id: 'scan', name: 'scan.pdf', state: 'reading' },
            { id: 'second', name: 'chapter/scan.pdf', state: 'done' },
          ],
        })
      )
    );
  } finally {
    firstDone.resolve(prepared);
    secondDone.resolve(prepared);
    await preparing;
  }
  expect(report).toHaveBeenLastCalledWith(
    expect.objectContaining({
      documents: [
        { id: 'scan', name: 'scan.pdf', state: 'done' },
        { id: 'second', name: 'chapter/scan.pdf', state: 'done' },
      ],
    })
  );
});

test('ingestion persists the server transcript, its page provenance and failed/blank page identities', async () => {
  const input = await fixture();
  const pdf = {
    ...input.extracted,
    text: 'Definition of a finite set.',
    pages: [
      {
        pageNumber: 1,
        text: 'Definition of a finite set.',
        provenance: {
          kind: 'vision-transcription',
          pageNumber: 1,
          model: 'synthetic',
          provider: 'openrouter',
        },
      },
    ],
    transcription: {
      pages: [1],
      failedPages: [2],
      blankPages: [3],
      measurements: [],
      inputTokens: 1,
      outputTokens: 2,
    },
  };
  mocks.prepare.mockResolvedValue({ completion: Promise.resolve(pdf) });
  const result = await prepareSourceCollection(input);
  expect(mocks.prepare).toHaveBeenCalledWith(input.bytes, input.extracted, {
    context: input.context,
    documentName: 'scan.pdf',
  });
  expect(result.snapshot.source).toMatchObject({
    sources: [
      {
        status: 'ready',
        hash: input.extracted.sourceHash,
        preparedPdfText: { text: pdf.text, pages: pdf.pages, failedPages: [2], blankPages: [3] },
      },
    ],
  });
  expect(result.snapshot.documentIndex).toMatchObject({ chunks: [{ transcribedPages: [1] }] });
});

test('course admission errors reach the job instead of becoming per-file parser failures', async () => {
  const input = await fixture();
  mocks.prepare.mockRejectedValue(new PdfScannedPageLimitError(300));
  await expect(prepareSourceCollection(input)).rejects.toMatchObject({
    name: 'PdfScannedPageLimitError',
  });
});

test.each([
  {
    error: Object.assign(new Error('private source contents'), { code: 'ECONNRESET' }),
    diagnostic: { type: 'Error', code: 'ECONNRESET' },
  },
  { error: new TypeError('private source contents'), diagnostic: { type: 'TypeError' } },
])('retains safe originating diagnostics in failed-file checkpoints ($diagnostic.type)', async ({
  error,
  diagnostic,
}) => {
  const input = await fixture();
  const checkpoint = vi.fn();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocks.extract.mockRejectedValue(error);
  try {
    await expect(
      prepareSourceCollection({
        ...input,
        context: { ...input.context, checkpointPreparedSources: checkpoint },
      })
    ).rejects.toMatchObject({ failures: [{ name: 'scan.pdf', reason: 'parser-failed' }] });
    const descriptor = checkpoint.mock.calls.at(-1)?.[0].source.sources[0];
    expect(descriptor).toMatchObject({
      status: 'error',
      errorReason: 'parser-failed',
      errorMessage: SOURCE_PREPARATION_FAILURE_MESSAGES['parser-failed'],
      errorDiagnostic: { stage: 'source-preparation', ...diagnostic },
    });
    expect(warn).toHaveBeenCalledWith('[Sources] Per-file preparation failed.', {
      name: 'scan.pdf',
      sourceId: 'scan',
      sourceHash: input.extracted.sourceHash,
      reason: 'parser-failed',
      diagnostic: descriptor.errorDiagnostic,
    });
    expect(JSON.stringify(descriptor.errorDiagnostic)).not.toContain('private');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
  } finally {
    warn.mockRestore();
  }
});

test('retains document and failed page identities when the whole collection has no usable text', async () => {
  const input = await fixture();
  const pdf = {
    ...input.extracted,
    transcription: {
      pages: [],
      failedPages: [1],
      blankPages: [],
      measurements: [],
      inputTokens: 1,
      outputTokens: 2,
    },
  };
  mocks.prepare.mockResolvedValue({ completion: Promise.resolve(pdf) });
  await expect(prepareSourceCollection(input)).rejects.toMatchObject({
    failures: [{ name: 'scan.pdf', reason: 'no-usable-text', failedPages: [1] }],
  });
});

test('keeps private failure checkpoints separate from publishable partial-success snapshots', async () => {
  const input = await fixture();
  const checkpoint = vi.fn();
  const context = { ...input.context, checkpointPreparedSources: checkpoint };
  const second = { ...input.upload.files[0], id: 'second', name: 'second.pdf' };
  input.upload.files.push(second);
  input.snapshot.source.sources.push({
    ...input.snapshot.source.sources[0],
    ...second,
    file: { ...second, data: '' },
  });
  await writeFile(input.upload.path, Buffer.concat([input.bytes, input.bytes]));
  const pdf = {
    ...input.extracted,
    text: 'Prepared text',
    pages: [{ pageNumber: 1, text: 'Prepared text' }],
  };
  mocks.prepare
    .mockImplementationOnce(async () => ({
      completion: Promise.reject(
        Object.assign(new Error('private content'), { code: 'ECONNRESET' })
      ),
    }))
    .mockResolvedValueOnce({ completion: Promise.resolve(pdf) });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const result = await prepareSourceCollection({ ...input, context });
    expect(result.failures).toEqual([{ name: 'scan.pdf', reason: 'parser-failed' }]);
    expect(result.snapshot.source).toMatchObject({
      sources: [
        {
          status: 'error',
          errorReason: 'parser-failed',
          errorMessage: SOURCE_PREPARATION_FAILURE_MESSAGES['parser-failed'],
        },
        { status: 'ready', preparedPdfText: { text: pdf.text, sourceHash: pdf.sourceHash } },
      ],
    });
    expect(result.snapshot).not.toHaveProperty('source.sources.0.errorDiagnostic');
    expect(checkpoint.mock.calls.at(-1)?.[0]).toHaveProperty('source.sources.0.errorDiagnostic', {
      stage: 'source-preparation',
      type: 'Error',
      code: 'ECONNRESET',
    });
    expect(mocks.prepare).toHaveBeenNthCalledWith(2, input.bytes, input.extracted, {
      context,
      documentName: second.name,
    });
    expect(warn).toHaveBeenCalledWith('[Sources] Per-file preparation failed.', {
      name: 'scan.pdf',
      sourceId: 'scan',
      sourceHash: input.extracted.sourceHash,
      reason: 'parser-failed',
      diagnostic: { stage: 'source-preparation', type: 'Error', code: 'ECONNRESET' },
    });
    mocks.prepare.mockResolvedValue({ completion: Promise.resolve(pdf) });
    const retried = await prepareSourceCollection({ ...input, snapshot: result.snapshot });
    expect(retried.failures).toEqual([]);
    const source = retried.snapshot.source as { sources: Array<Record<string, unknown>> };
    expect(source.sources.map(descriptor => descriptor.status)).toEqual(['ready', 'ready']);
    expect(source.sources.every(descriptor => !('errorDiagnostic' in descriptor))).toBe(true);
  } finally {
    warn.mockRestore();
  }
});

test('restores authoritative retained transcripts before publishing the prepared collection', async () => {
  const input = await fixture();
  const preparedPdfText = {
    sourceHash: 'saved-hash',
    pages: [{ pageNumber: 1, text: 'Stored text' }],
  };
  const retained = {
    ...input.snapshot.source.sources[0],
    id: 'retained',
    hash: 'saved-hash',
    preparedPdfText: { text: 'Client forged text' },
  };
  input.snapshot.source.sources.push(retained);
  mocks.prepare.mockResolvedValue({
    completion: Promise.resolve({
      ...input.extracted,
      text: 'New upload',
      pages: [{ pageNumber: 1, text: 'New upload' }],
    }),
  });
  const result = await prepareSourceCollection({
    ...input,
    storedSnapshot: {
      ...input.snapshot,
      source: { sources: [{ ...retained, preparedPdfText }] },
    },
  });
  expect(result.snapshot.source).toMatchObject({
    sources: [{ preparedPdfText: { text: 'New upload' } }, { id: 'retained', preparedPdfText }],
  });
});

test('reattachment reuses the stored hash-bound transcript instead of paying for the same PDF again', async () => {
  const input = await fixture();
  const pdf = {
    ...input.extracted,
    text: 'Already transcribed page.',
    pages: [
      {
        pageNumber: 1,
        text: 'Already transcribed page.',
        provenance: {
          kind: 'vision-transcription' as const,
          pageNumber: 1,
          model: 'synthetic',
          provider: 'openrouter',
        },
      },
    ],
  };
  const stored = {
    ...input.snapshot.source.sources[0],
    hash: pdf.sourceHash,
    preparedPdfText: pdf,
  };
  const result = await prepareSourceCollection({
    ...input,
    storedSnapshot: { ...input.snapshot, source: { ...input.snapshot.source, sources: [stored] } },
  });
  expect(result.snapshot.source).toMatchObject({
    sources: [{ preparedPdfText: { text: pdf.text } }],
  });
  expect(mocks.extract).not.toHaveBeenCalled();
  expect(mocks.prepare).not.toHaveBeenCalled();
});

test('a later file failure retains an earlier paid transcript for a retry', async () => {
  const input = await fixture();
  const second = { ...input.upload.files[0], id: 'second', name: 'second.pdf' };
  const snapshot = structuredClone(input.snapshot);
  snapshot.source.sources.push({
    ...snapshot.source.sources[0],
    ...second,
    file: { ...second, data: '' },
  });
  await writeFile(input.upload.path, Buffer.concat([input.bytes, input.bytes]));
  const checkpoint = vi.fn();
  const pdf = {
    ...input.extracted,
    text: 'Paid page text',
    pages: [{ pageNumber: 1, text: 'Paid page text' }],
  };
  mocks.prepare
    .mockResolvedValueOnce({ completion: Promise.resolve(pdf) })
    .mockRejectedValueOnce(new PdfScannedPageLimitError());
  await expect(
    prepareSourceCollection({
      ...input,
      snapshot,
      upload: { ...input.upload, files: [...input.upload.files, second] },
      context: { ...input.context, checkpointPreparedSources: checkpoint },
    })
  ).rejects.toBeInstanceOf(PdfScannedPageLimitError);
  expect(checkpoint).toHaveBeenCalled();
  const preparedSnapshot = checkpoint.mock.calls.at(-1)?.[0];
  expect(preparedSnapshot.source.sources[0].preparedPdfText.text).toBe(pdf.text);
  await writeFile(input.upload.path, input.bytes);
  mocks.extract.mockClear();
  mocks.prepare.mockClear();
  const result = await prepareSourceCollection({ ...input, preparedSnapshot });
  expect(result.snapshot.source).toMatchObject({
    sources: [{ preparedPdfText: { text: pdf.text } }],
  });
  expect(mocks.extract).not.toHaveBeenCalled();
  expect(mocks.prepare).not.toHaveBeenCalled();
});

test.each([
  'blank',
  'unreadable',
] as const)('retry reuses the completed %s page outcome without another provider call', async outcome => {
  const input = await fixture();
  const checkpoint = vi.fn();
  const identities = {
    blankPages: outcome === 'blank' ? [1] : [],
    failedPages: outcome === 'unreadable' ? [1] : [],
  };
  mocks.prepare.mockResolvedValue({
    completion: Promise.resolve({
      ...input.extracted,
      transcription: {
        ...identities,
        pages: [],
        measurements: [],
        inputTokens: 1,
        outputTokens: 1,
      },
    }),
  });
  await expect(
    prepareSourceCollection({
      ...input,
      context: { ...input.context, checkpointPreparedSources: checkpoint },
    })
  ).rejects.toThrow('Nessuna delle fonti contiene testo utilizzabile');
  const preparedSnapshot = checkpoint.mock.calls.at(-1)?.[0];
  expect(preparedSnapshot.source.sources[0].preparedPdfText).toMatchObject(identities);
  mocks.extract.mockClear();
  mocks.prepare.mockClear();
  await expect(prepareSourceCollection({ ...input, preparedSnapshot })).rejects.toThrow(
    'Nessuna delle fonti contiene testo utilizzabile'
  );
  expect(mocks.extract).not.toHaveBeenCalled();
  expect(mocks.prepare).not.toHaveBeenCalled();
});
