import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ASSESSMENT_SOURCE_ARCHIVE_PREVIEW_BUDGET_CHARS,
  formatSourceArchiveIndex,
} from '@shared/source/sourceArchiveIndex';
import { SOURCE_ARCHIVE_PREVIEW_MAX_CHARS } from '@shared/source/sourceArchivePreview';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ZipFile } from 'yauzl';

const pdfTextExtractorMocks = vi.hoisted(() => ({
  extractPdfText: vi.fn(),
}));

vi.mock('../../../src/services/pdf/pdfTextExtractor.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../src/services/pdf/pdfTextExtractor.js')>()),
  extractPdfText: pdfTextExtractorMocks.extractPdfText,
}));

import {
  assertSourceArchiveCompressedSize,
  indexSourceArchive,
  PROJECT_SOURCE_ARCHIVE_MAX_COMPRESSED_BYTES,
  PROJECT_SOURCE_ARCHIVE_PDF_POLICY,
  type SourceArchiveLimits,
  SourceArchivePreparationError,
  streamSourceArchive,
  withSourceArchivePreparationAdmission,
} from '../../../src/projects/sources/sourceArchive.js';
import {
  PdfTextExtractionOutputLimitError,
  PdfTextExtractionTimeoutError,
} from '../../../src/services/pdf/pdfTextExtractor.js';

const textEncoder = new TextEncoder();
const GENEROUS_LIMITS: SourceArchiveLimits = {
  maxEntries: 100,
  maxEntryBytes: 1_000_000,
  maxExpandedBytes: 10_000_000,
};

test('classifies an oversized compressed ZIP as an invalid archive', () => {
  expect(() =>
    assertSourceArchiveCompressedSize(PROJECT_SOURCE_ARCHIVE_MAX_COMPRESSED_BYTES + 1)
  ).toThrow(SourceArchivePreparationError);
  expect(() =>
    assertSourceArchiveCompressedSize(PROJECT_SOURCE_ARCHIVE_MAX_COMPRESSED_BYTES)
  ).not.toThrow();
});

const createArchive = async (
  entries: Array<
    | { content: string | Uint8Array; path: string; type: 'file' }
    | { path: string; type: 'directory' }
  >,
  compression: 'DEFLATE' | 'STORE' = 'DEFLATE'
) => {
  const zip = new JSZip();

  for (const entry of entries) {
    if (entry.type === 'directory') {
      zip.file(`${entry.path}/`, null, { createFolders: false, dir: true });
      continue;
    }

    zip.file(entry.path, entry.content, { createFolders: false });
  }

  return zip.generateAsync({
    compression,
    type: 'uint8array',
  });
};

const replaceAscii = (bytes: Uint8Array, from: string, to: string) => {
  const source = textEncoder.encode(from);
  const replacement = textEncoder.encode(to);
  expect(replacement.byteLength).toBe(source.byteLength);

  const result = bytes.slice();
  let replacementCount = 0;

  for (let offset = 0; offset <= result.byteLength - source.byteLength; offset += 1) {
    if (source.every((byte, index) => result[offset + index] === byte)) {
      result.set(replacement, offset);
      replacementCount += 1;
      offset += source.byteLength - 1;
    }
  }

  expect(replacementCount).toBeGreaterThan(0);
  return result;
};

beforeEach(() => {
  pdfTextExtractorMocks.extractPdfText.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('indexSourceArchive', () => {
  test('indexes usable PDF text by ZIP path and keeps unreadable PDFs isolated', async () => {
    const validPdfBytes = textEncoder.encode('%PDF-valid');
    const scannedPdfBytes = textEncoder.encode('%PDF-scanned');
    const unreadablePdfBytes = textEncoder.encode('%PDF-unreadable');
    const usablePdfText = 'Contenuto didattico estratto dal PDF. '.repeat(8).trim();
    const notes = 'Materiale testuale valido';
    const archive = await createArchive([
      { content: validPdfBytes, path: 'docs/a-valid.PDF', type: 'file' },
      { content: scannedPdfBytes, path: 'docs/b-scanned.pdf', type: 'file' },
      { content: unreadablePdfBytes, path: 'docs/c-unreadable.pdf', type: 'file' },
      { content: notes, path: 'docs/notes.txt', type: 'file' },
    ]);
    pdfTextExtractorMocks.extractPdfText
      .mockResolvedValueOnce({ pages: [{ text: usablePdfText }], text: usablePdfText })
      .mockResolvedValueOnce({ pages: [], text: '   ' })
      .mockRejectedValueOnce(new Error('scanned document'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await indexSourceArchive(archive, GENEROUS_LIMITS);

    expect(pdfTextExtractorMocks.extractPdfText.mock.calls).toEqual([
      [
        `data:application/pdf;base64,${Buffer.from(validPdfBytes).toString('base64')}`,
        expect.objectContaining({ fallbackTimeoutMs: 15_000, pdftotextTimeoutMs: 15_000 }),
      ],
      [
        `data:application/pdf;base64,${Buffer.from(scannedPdfBytes).toString('base64')}`,
        expect.objectContaining({ fallbackTimeoutMs: 15_000, pdftotextTimeoutMs: 15_000 }),
      ],
      [
        `data:application/pdf;base64,${Buffer.from(unreadablePdfBytes).toString('base64')}`,
        expect.objectContaining({ fallbackTimeoutMs: 15_000, pdftotextTimeoutMs: 15_000 }),
      ],
    ]);
    expect(result.entries.find(entry => entry.path === 'docs/a-valid.PDF')).toMatchObject({
      byteSize: textEncoder.encode(usablePdfText).byteLength,
      content: textEncoder.encode(usablePdfText),
      hash: createHash('sha256').update(usablePdfText).digest('hex'),
      kind: 'file',
      path: 'docs/a-valid.PDF',
      preview: usablePdfText,
      text: usablePdfText,
    });
    const scannedEntry = result.entries.find(entry => entry.path === 'docs/b-scanned.pdf');
    expect(scannedEntry).toMatchObject({
      byteSize: scannedPdfBytes.byteLength,
      content: scannedPdfBytes,
      hash: createHash('sha256').update(scannedPdfBytes).digest('hex'),
      kind: 'file',
      path: 'docs/b-scanned.pdf',
    });
    expect(scannedEntry).not.toHaveProperty('preview');
    expect(scannedEntry).not.toHaveProperty('text');
    expect(result.entries.find(entry => entry.path === 'docs/c-unreadable.pdf')).toMatchObject({
      byteSize: unreadablePdfBytes.byteLength,
      content: unreadablePdfBytes,
      hash: createHash('sha256').update(unreadablePdfBytes).digest('hex'),
      kind: 'file',
      path: 'docs/c-unreadable.pdf',
    });
    expect(result.entries.find(entry => entry.path === 'docs/notes.txt')).toMatchObject({
      kind: 'file',
      path: 'docs/notes.txt',
      text: notes,
    });
    expect(result.totalExpandedBytes).toBe(
      textEncoder.encode(usablePdfText).byteLength +
        scannedPdfBytes.byteLength +
        textEncoder.encode(notes).byteLength +
        unreadablePdfBytes.byteLength
    );
  });

  test('keeps extracted PDF text within entry and expanded archive limits', async () => {
    const pdfBytes = textEncoder.encode('%PDF-data');
    const archive = await createArchive([
      { content: pdfBytes, path: 'docs/source.pdf', type: 'file' },
    ]);
    const extractedText = 'Testo estratto oltre il budget. '.repeat(10).trim();
    pdfTextExtractorMocks.extractPdfText.mockResolvedValue({
      pages: [{ text: extractedText }],
      text: extractedText,
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const entryLimited = await indexSourceArchive(archive, {
      ...GENEROUS_LIMITS,
      maxEntryBytes: extractedText.length - 1,
    });
    const totalLimited = await indexSourceArchive(archive, {
      ...GENEROUS_LIMITS,
      maxExpandedBytes: extractedText.length - 1,
    });

    for (const result of [entryLimited, totalLimited]) {
      expect(result.entries.find(entry => entry.path === 'docs/source.pdf')).toMatchObject({
        byteSize: pdfBytes.byteLength,
        content: pdfBytes,
        hash: createHash('sha256').update(pdfBytes).digest('hex'),
        kind: 'file',
        path: 'docs/source.pdf',
      });
      expect(result.totalExpandedBytes).toBe(pdfBytes.byteLength);
    }
  });

  test('keeps PDFs with only incidental extracted text as unusable binary entries', async () => {
    const pdfBytes = textEncoder.encode('%PDF-watermark');
    const archive = await createArchive([
      { content: pdfBytes, path: 'scans/watermarked.pdf', type: 'file' },
    ]);
    pdfTextExtractorMocks.extractPdfText.mockResolvedValue({
      pages: [{ text: '1' }, { text: 'CONFIDENTIAL' }],
      text: '1\n\nCONFIDENTIAL',
    });

    const result = await indexSourceArchive(archive, GENEROUS_LIMITS);

    const entry = result.entries.find(candidate => candidate.path === 'scans/watermarked.pdf');
    expect(entry).toMatchObject({
      byteSize: pdfBytes.byteLength,
      content: pdfBytes,
      kind: 'file',
      path: 'scans/watermarked.pdf',
    });
    expect(entry).not.toHaveProperty('text');
    expect(entry).toMatchObject({ warningReason: 'no-usable-text' });
  });

  test('prepares all 30 lesson PDFs and continues indexing later text entries', async () => {
    const archive = await createArchive([
      ...Array.from({ length: 30 }, (_, index) => ({
        content: `%PDF-${index}`,
        path: `docs/${index.toString().padStart(2, '0')}.pdf`,
        type: 'file' as const,
      })),
      { content: 'Appunti ancora validi', path: 'docs/notes.txt', type: 'file' as const },
    ]);
    const usableText = 'Contenuto didattico estratto correttamente. '.repeat(8);
    pdfTextExtractorMocks.extractPdfText.mockResolvedValue({
      pages: [{ text: usableText }],
      text: usableText,
    });

    const result = await indexSourceArchive(archive, GENEROUS_LIMITS);

    expect(pdfTextExtractorMocks.extractPdfText).toHaveBeenCalledTimes(30);
    expect(result.entries.find(entry => entry.path === 'docs/29.pdf')).toMatchObject({
      kind: 'file',
      text: usableText.trim(),
    });
    expect(result.entries.find(entry => entry.path === 'docs/notes.txt')).toMatchObject({
      kind: 'file',
      text: 'Appunti ancora validi',
    });
  });

  test('skips oversized PDFs without consuming the eligibility of later PDFs', async () => {
    const oversizedPdf = new Uint8Array(PROJECT_SOURCE_ARCHIVE_PDF_POLICY.maxEntryBytes + 1);
    const eligiblePdf = textEncoder.encode('%PDF-eligible');
    const archive = await createArchive([
      { content: oversizedPdf, path: 'docs/a-oversized.pdf', type: 'file' },
      { content: eligiblePdf, path: 'docs/b-eligible.pdf', type: 'file' },
    ]);
    const usableText = 'Testo utile estratto dal documento ammesso. '.repeat(8);
    pdfTextExtractorMocks.extractPdfText.mockResolvedValue({
      pages: [{ text: usableText }],
      text: usableText,
    });

    const result = await indexSourceArchive(archive, {
      maxEntries: 10,
      maxEntryBytes: PROJECT_SOURCE_ARCHIVE_PDF_POLICY.maxEntryBytes + 1,
      maxExpandedBytes: PROJECT_SOURCE_ARCHIVE_PDF_POLICY.maxEntryBytes * 2,
    });

    expect(pdfTextExtractorMocks.extractPdfText).toHaveBeenCalledTimes(1);
    expect(result.entries.find(entry => entry.path === 'docs/a-oversized.pdf')).toMatchObject({
      warningReason: 'safety-limit',
    });
    expect(result.entries.find(entry => entry.path === 'docs/b-eligible.pdf')).toMatchObject({
      content: textEncoder.encode(usableText.trim()),
      text: usableText.trim(),
    });
  });

  test('prepares every PDF when the course exceeds the former 64 MB total', async () => {
    const pdfBytes = new Uint8Array(16_000_000);
    const archive = await createArchive(
      Array.from({ length: 5 }, (_, index) => ({
        content: pdfBytes,
        path: `docs/${index}.pdf`,
        type: 'file' as const,
      })),
      'STORE'
    );
    const usableText = 'Materiale PDF valido e sufficientemente lungo. '.repeat(8);
    pdfTextExtractorMocks.extractPdfText.mockResolvedValue({
      pages: [{ text: usableText }],
      text: usableText,
    });
    const result = await indexSourceArchive(archive, {
      maxEntries: 10,
      maxEntryBytes: pdfBytes.byteLength,
      maxExpandedBytes: pdfBytes.byteLength * 5,
    });
    expect(pdfTextExtractorMocks.extractPdfText).toHaveBeenCalledTimes(5);
    expect(result.entries.find(entry => entry.path === 'docs/4.pdf')).toMatchObject({
      text: usableText.trim(),
    });
  });

  test('bounds each parser stage and reports parser timeouts independently', async () => {
    const archive = await createArchive([
      { content: '%PDF-timeout', path: 'docs/timeout.pdf', type: 'file' },
      { content: 'Fonte valida', path: 'docs/valid.txt', type: 'file' },
    ]);
    pdfTextExtractorMocks.extractPdfText.mockRejectedValue(
      new PdfTextExtractionTimeoutError('pdf-parse')
    );
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await indexSourceArchive(archive, GENEROUS_LIMITS);

    expect(pdfTextExtractorMocks.extractPdfText).toHaveBeenCalledWith(expect.any(String), {
      fallbackTimeoutMs: PROJECT_SOURCE_ARCHIVE_PDF_POLICY.fallbackTimeoutMs,
      maxOutputBytes: GENEROUS_LIMITS.maxEntryBytes,
      pdftotextTimeoutMs: PROJECT_SOURCE_ARCHIVE_PDF_POLICY.pdftotextTimeoutMs,
      fallbackProcessMaxOldGenerationSizeMb: expect.any(Number),
    });
    expect(result.entries.find(entry => entry.path === 'docs/timeout.pdf')).toMatchObject({
      warningReason: 'timeout',
    });
    expect(result.entries.find(entry => entry.path === 'docs/valid.txt')).toMatchObject({
      text: 'Fonte valida',
    });
  });

  test('reports fallback output exhaustion as an independent PDF safety warning', async () => {
    const archive = await createArchive([
      { content: '%PDF-expanded', path: 'docs/expanded.pdf', type: 'file' },
      { content: 'Fonte valida', path: 'docs/valid.txt', type: 'file' },
    ]);
    pdfTextExtractorMocks.extractPdfText.mockRejectedValue(new PdfTextExtractionOutputLimitError());
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await indexSourceArchive(archive, GENEROUS_LIMITS);

    expect(result.entries.find(entry => entry.path === 'docs/expanded.pdf')).toMatchObject({
      warningReason: 'safety-limit',
    });
    expect(result.entries.find(entry => entry.path === 'docs/valid.txt')).toMatchObject({
      text: 'Fonte valida',
    });
  });

  test.each([
    'buffer',
    'disk',
  ])('aborts %s archive preparation after the archive-wide deadline', async input => {
    let currentTime = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => currentTime);
    const archive = await createArchive([
      { content: '%PDF-first', path: 'docs/a.pdf', type: 'file' },
      { content: '%PDF-second', path: 'docs/b.pdf', type: 'file' },
    ]);
    const usableText = 'Testo didattico valido dal primo PDF. '.repeat(8);
    pdfTextExtractorMocks.extractPdfText.mockImplementation(async () => {
      currentTime += PROJECT_SOURCE_ARCHIVE_PDF_POLICY.archivePreparationTimeoutMs;
      return { pages: [{ text: usableText }], text: usableText };
    });

    const result =
      input === 'buffer'
        ? indexSourceArchive(archive, GENEROUS_LIMITS)
        : readArchiveFromDisk(archive, GENEROUS_LIMITS);
    await expect(result).rejects.toThrow('Invalid source archive: preparation deadline exceeded.');

    expect(pdfTextExtractorMocks.extractPdfText).toHaveBeenCalledTimes(1);
  });

  test('builds a complete lexicographic tree and preserves every file byte', async () => {
    const sourceLines = Array.from({ length: 26 }, (_, index) => `line ${index + 1}`);
    const sourceText = sourceLines.join('\r\n');
    const binaryBytes = new Uint8Array([0xff, 0xfe, 0x00, 0x80]);
    const archive = await createArchive([
      { content: sourceText, path: 'packages/core/index.ts', type: 'file' },
      { content: 'name: CI', path: '.github/workflows/ci.yml', type: 'file' },
      { content: 'nested', path: 'nested/deep/file.txt', type: 'file' },
      { path: 'explicit', type: 'directory' },
      { content: '', path: 'explicit/empty.txt', type: 'file' },
      { content: binaryBytes, path: 'bin/blob.bin', type: 'file' },
    ]);

    const result = await indexSourceArchive(archive, GENEROUS_LIMITS);

    expect(result.entries.map(({ path }) => path)).toEqual([
      '.github',
      '.github/workflows',
      '.github/workflows/ci.yml',
      'bin',
      'bin/blob.bin',
      'explicit',
      'explicit/empty.txt',
      'nested',
      'nested/deep',
      'nested/deep/file.txt',
      'packages',
      'packages/core',
      'packages/core/index.ts',
    ]);
    expect(result.entries.filter(({ kind }) => kind === 'directory')).toEqual([
      { explicit: false, kind: 'directory', path: '.github' },
      { explicit: false, kind: 'directory', path: '.github/workflows' },
      { explicit: false, kind: 'directory', path: 'bin' },
      { explicit: true, kind: 'directory', path: 'explicit' },
      { explicit: false, kind: 'directory', path: 'nested' },
      { explicit: false, kind: 'directory', path: 'nested/deep' },
      { explicit: false, kind: 'directory', path: 'packages' },
      { explicit: false, kind: 'directory', path: 'packages/core' },
    ]);

    const sourceEntry = result.entries.find(({ path }) => path === 'packages/core/index.ts');
    expect(sourceEntry).toMatchObject({
      byteSize: textEncoder.encode(sourceText).byteLength,
      hash: createHash('sha256').update(textEncoder.encode(sourceText)).digest('hex'),
      kind: 'file',
      path: 'packages/core/index.ts',
      preview: sourceLines.slice(0, 24).join('\n'),
      text: sourceText,
    });
    expect(sourceEntry?.kind === 'file' ? sourceEntry.content : undefined).toEqual(
      textEncoder.encode(sourceText)
    );

    const emptyEntry = result.entries.find(({ path }) => path === 'explicit/empty.txt');
    expect(emptyEntry).toMatchObject({
      byteSize: 0,
      content: new Uint8Array(),
      hash: createHash('sha256').update(new Uint8Array()).digest('hex'),
      kind: 'file',
      preview: '',
      text: '',
    });

    const binaryEntry = result.entries.find(({ path }) => path === 'bin/blob.bin');
    expect(binaryEntry).toMatchObject({
      byteSize: binaryBytes.byteLength,
      content: binaryBytes,
      hash: createHash('sha256').update(binaryBytes).digest('hex'),
      kind: 'file',
    });
    expect(binaryEntry).not.toHaveProperty('preview');
    expect(binaryEntry).not.toHaveProperty('text');
    expect(result.fileCount).toBe(5);
    expect(result.totalExpandedBytes).toBe(
      textEncoder.encode(sourceText).byteLength +
        textEncoder.encode('name: CI').byteLength +
        textEncoder.encode('nested').byteLength +
        binaryBytes.byteLength
    );
  });

  test('keeps content beyond the preview instead of aggregating or truncating it', async () => {
    const content = `${'complete line\n'.repeat(2_000)}final sentinel`;
    const archive = await createArchive([{ content, path: 'large.txt', type: 'file' }]);

    const result = await indexSourceArchive(archive, GENEROUS_LIMITS);
    const file = result.entries[0];

    expect(file?.kind).toBe('file');
    expect(file?.kind === 'file' ? file.text : undefined).toBe(content);
    expect(file?.kind === 'file' ? file.content : undefined).toEqual(textEncoder.encode(content));
    expect(file).not.toHaveProperty('aggregatedText');
  });

  test.each([
    SOURCE_ARCHIVE_PREVIEW_MAX_CHARS - 2,
    SOURCE_ARCHIVE_PREVIEW_MAX_CHARS - 1,
    SOURCE_ARCHIVE_PREVIEW_MAX_CHARS,
  ])('keeps complete Unicode within ZIP preview and provider-index limits at offset %s', async offset => {
    const prefix = 'a'.repeat(offset);
    const content = `${prefix}𝑋tail`;
    const archive = await createArchive([{ content, path: 'symbols.txt', type: 'file' }]);
    const result = await indexSourceArchive(archive, GENEROUS_LIMITS);
    const file = result.entries[0];
    expect(file?.kind).toBe('file');
    if (file?.kind !== 'file') throw new Error('Expected indexed text file');
    expect(file.text).toBe(content);
    const expected = offset === SOURCE_ARCHIVE_PREVIEW_MAX_CHARS - 2 ? `${prefix}𝑋` : prefix;
    expect(file.preview).toBe(expected);
    expect(file.preview?.length).toBeLessThanOrEqual(SOURCE_ARCHIVE_PREVIEW_MAX_CHARS);
    const formatted = formatSourceArchiveIndex(
      { entries: [{ ...file, contentKind: 'text' }] },
      {
        previewBudgetChars: ASSESSMENT_SOURCE_ARCHIVE_PREVIEW_BUDGET_CHARS,
      }
    );
    expect(formatted).toContain(expected);
    expect(formatted).not.toMatch(/[\uD800-\uDFFF]/u);
  });

  test('caps a minified single-line preview without truncating the indexed source', async () => {
    const content = 'x'.repeat(SOURCE_ARCHIVE_PREVIEW_MAX_CHARS + 10_000);
    const archive = await createArchive([{ content, path: 'minified.js', type: 'file' }]);

    const result = await indexSourceArchive(archive, GENEROUS_LIMITS);
    const file = result.entries[0];

    expect(file?.kind === 'file' ? file.preview : undefined).toBe(
      content.slice(0, SOURCE_ARCHIVE_PREVIEW_MAX_CHARS)
    );
    expect(file?.kind === 'file' ? file.text : undefined).toBe(content);
    expect(file?.kind === 'file' ? file.content.byteLength : undefined).toBe(content.length);
  });

  test('rejects traversal, absolute, backslash, empty-segment, and dot-segment paths', async () => {
    for (const path of [
      '../secret.txt',
      '/absolute.txt',
      'C:/drive.txt',
      String.raw`folder\file.txt`,
      'folder//file.txt',
      'folder/./file.txt',
    ]) {
      const archive = await createArchive([{ content: 'unsafe', path, type: 'file' }]);

      await expect(indexSourceArchive(archive, GENEROUS_LIMITS)).rejects.toThrow(/unsafe path/i);
    }

    const unsafeDirectory = await createArchive([{ path: '../outside', type: 'directory' }]);
    await expect(indexSourceArchive(unsafeDirectory, GENEROUS_LIMITS)).rejects.toThrow(
      /unsafe path/i
    );
  });

  test('rejects duplicate archive paths even when JSZip would collapse them', async () => {
    const archive = await createArchive([
      { content: 'first', path: 'a.txt', type: 'file' },
      { content: 'second', path: 'b.txt', type: 'file' },
    ]);
    const duplicateArchive = replaceAscii(archive, 'b.txt', 'a.txt');

    await expect(indexSourceArchive(duplicateArchive, GENEROUS_LIMITS)).rejects.toThrow(
      /duplicate path/i
    );
  });

  test('rejects a file and directory that occupy the same tree path', async () => {
    const archive = await createArchive([
      { content: 'file', path: 'same', type: 'file' },
      { path: 'same', type: 'directory' },
    ]);

    await expect(indexSourceArchive(archive, GENEROUS_LIMITS)).rejects.toThrow(/duplicate path/i);
  });

  test('rejects a file that would also need to be an implicit parent directory', async () => {
    const archive = await createArchive([
      { content: 'file', path: 'same', type: 'file' },
      { content: 'child', path: 'same/child.txt', type: 'file' },
    ]);

    await expect(indexSourceArchive(archive, GENEROUS_LIMITS)).rejects.toThrow(/duplicate path/i);
  });

  test('enforces entry, per-file, and total expanded-size limits at their exact boundaries', async () => {
    const archive = await createArchive([
      { content: '1234', path: 'one.txt', type: 'file' },
      { content: '56789', path: 'two.txt', type: 'file' },
    ]);

    await expect(
      indexSourceArchive(archive, {
        maxEntries: 2,
        maxEntryBytes: 5,
        maxExpandedBytes: 9,
      })
    ).resolves.toMatchObject({
      fileCount: 2,
      totalExpandedBytes: 9,
    });
    await expect(
      indexSourceArchive(archive, {
        maxEntries: 1,
        maxEntryBytes: 5,
        maxExpandedBytes: 9,
      })
    ).rejects.toThrow(/entry limit/i);
    await expect(
      indexSourceArchive(archive, {
        maxEntries: 2,
        maxEntryBytes: 4,
        maxExpandedBytes: 9,
      })
    ).rejects.toThrow(/file size limit/i);
    await expect(
      indexSourceArchive(archive, {
        maxEntries: 2,
        maxEntryBytes: 5,
        maxExpandedBytes: 8,
      })
    ).rejects.toThrow(/expanded size limit/i);
  });

  test('rejects excessive declared expansion before opening any entry stream', async () => {
    const bytes = await createArchive([
      { content: '1234', path: 'one.txt', type: 'file' },
      { content: '56789', path: 'two.txt', type: 'file' },
    ]);
    const reads = vi.spyOn(ZipFile.prototype, 'openReadStream');
    const limits = { maxEntries: 2, maxEntryBytes: 5, maxExpandedBytes: 8 };
    const message = 'Invalid source archive: expanded size limit exceeded.';
    await expect(indexSourceArchive(bytes, limits)).rejects.toThrow(message);
    await expect(readArchiveFromDisk(bytes, limits)).rejects.toThrow(message);
    expect(reads).not.toHaveBeenCalled();
  });

  test('rejects a wrong declared ZIP entry size equally through both inputs', async () => {
    const zip = Buffer.from(
      await createArchive([{ content: 'source', path: 'source.txt', type: 'file' }])
    );
    const centralHeader = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(centralHeader).toBeGreaterThan(0);
    zip.writeUInt32LE(7, centralHeader + 24);
    const message = 'Invalid source archive: inconsistent uncompressed size for "source.txt".';
    await expect(indexSourceArchive(zip, GENEROUS_LIMITS)).rejects.toThrow(message);
    await expect(readArchiveFromDisk(zip, GENEROUS_LIMITS)).rejects.toThrow(message);
  });
});

describe('withSourceArchivePreparationAdmission', () => {
  test('rejects concurrent preparations before work starts and releases capacity afterward', async () => {
    let releaseFirst!: () => void;
    const first = withSourceArchivePreparationAdmission(
      'user-1',
      () => new Promise<void>(resolve => (releaseFirst = resolve))
    );
    const secondPrepare = vi.fn(async () => undefined);

    await expect(
      withSourceArchivePreparationAdmission('user-2', secondPrepare)
    ).rejects.toMatchObject({ name: 'SourceArchivePreparationCapacityError' });
    expect(secondPrepare).not.toHaveBeenCalled();

    releaseFirst();
    await first;
    await expect(
      withSourceArchivePreparationAdmission('user-2', secondPrepare)
    ).resolves.toBeUndefined();
    expect(secondPrepare).toHaveBeenCalledOnce();
  });
});

const readArchiveFromDisk = async (bytes: Uint8Array, limits: SourceArchiveLimits) => {
  const directory = await mkdtemp(join(tmpdir(), 'nous-file-archive-test-'));
  try {
    const path = join(directory, 'source.zip');
    await writeFile(path, bytes);
    const entries = [];
    for await (const entry of streamSourceArchive(path, limits)) entries.push(entry);
    return entries;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

test('preserves text and binary entries when the archive stays on disk', async () => {
  const bytes = await createArchive([
    { path: 'notes.md', content: '# Complete notes', type: 'file' },
    { path: 'image.bin', content: new Uint8Array([0xff, 0xfe]), type: 'file' },
  ]);
  const entries = await readArchiveFromDisk(bytes, GENEROUS_LIMITS);
  expect(entries.find(entry => entry.path === 'notes.md')).toMatchObject({
    text: '# Complete notes',
  });
  expect(entries.find(entry => entry.path === 'image.bin')).toMatchObject({
    content: new Uint8Array([0xff, 0xfe]),
  });
});

test.each(['DOS', 'Unix'])('preserves a %s directory without a trailing slash', async platform => {
  const zip = Buffer.from(await createArchive([{ path: 'chapter', content: '', type: 'file' }]));
  const centralHeader = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  if (platform === 'Unix') {
    zip.writeUInt8(3, centralHeader + 5);
    zip.writeUInt32LE(0o040755 * 0x10000, centralHeader + 38);
  } else {
    zip.writeUInt32LE(0x10, centralHeader + 38);
  }
  const expected = [{ kind: 'directory', path: 'chapter', explicit: true }];
  await expect(indexSourceArchive(zip, GENEROUS_LIMITS)).resolves.toMatchObject({
    entries: expected,
  });
  await expect(readArchiveFromDisk(zip, GENEROUS_LIMITS)).resolves.toEqual(expected);
});

test('rejects traversal and duplicate names through the file-backed archive path', async () => {
  const unsafe = await createArchive([{ path: '../notes.md', content: 'private', type: 'file' }]);
  await expect(readArchiveFromDisk(unsafe, GENEROUS_LIMITS)).rejects.toThrow(
    SourceArchivePreparationError
  );
  const normal = await createArchive([
    { path: 'aa.md', content: 'first', type: 'file' },
    { path: 'bb.md', content: 'second', type: 'file' },
  ]);
  const duplicate = replaceAscii(normal, 'bb.md', 'aa.md');
  await expect(readArchiveFromDisk(duplicate, GENEROUS_LIMITS)).rejects.toThrow(
    SourceArchivePreparationError
  );
});

test('rejects an excessive directory before reading its entries', async () => {
  const bytes = await createArchive([
    { path: 'first.txt', content: 'first', type: 'file' },
    { path: 'second.txt', content: 'second', type: 'file' },
  ]);
  const reads = vi.spyOn(ZipFile.prototype, 'readEntry');
  await expect(readArchiveFromDisk(bytes, { ...GENEROUS_LIMITS, maxEntries: 1 })).rejects.toThrow(
    'Invalid source archive: entry limit exceeded.'
  );
  expect(reads).not.toHaveBeenCalled();
});
