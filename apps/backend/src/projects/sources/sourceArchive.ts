import { createHash } from 'node:crypto';
import { assessPdfTextQuality } from '@shared/pdf/pdfTextQuality';
import { COURSE_SOURCE_UPLOAD_LIMITS } from '@shared/source/courseSourceUpload';
import { createSourceArchivePreview } from '@shared/source/sourceArchivePreview';
import type {
  SourceArchivePdfWarningDetail,
  SourceArchivePdfWarningReason,
} from '@shared/source/sourceArchiveWarnings';
import type { Entry } from 'yauzl';
import { PDF_SOURCE_EXTRACTION_OPTIONS } from '../../services/pdf/pdfSourceLimits.js';
import {
  extractPdfText,
  PdfTextExtractionOutputLimitError,
  PdfTextExtractionTimeoutError,
} from '../../services/pdf/pdfTextExtractor.js';
import { encodePdfDataUrl } from '../../utils/pdfDataUrl.js';
import {
  isZipDirectory,
  openSourceArchive,
  SourceArchivePreparationError,
} from './fileSourceArchive.js';

export { SourceArchivePreparationError } from './fileSourceArchive.js';

export interface SourceArchiveLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxExpandedBytes: number;
}

export const PROJECT_SOURCE_ARCHIVE_LIMITS: SourceArchiveLimits = {
  maxEntries: COURSE_SOURCE_UPLOAD_LIMITS.maxArchiveEntries,
  maxEntryBytes: COURSE_SOURCE_UPLOAD_LIMITS.maxArchiveEntryBytes,
  maxExpandedBytes: COURSE_SOURCE_UPLOAD_LIMITS.maxTotalBytes,
};

export const PROJECT_SOURCE_ARCHIVE_MAX_COMPRESSED_BYTES =
  COURSE_SOURCE_UPLOAD_LIMITS.maxTotalBytes;
export const PROJECT_SOURCE_ARCHIVE_PDF_POLICY = {
  archivePreparationTimeoutMs: 480_000,
  ...PDF_SOURCE_EXTRACTION_OPTIONS,
  maxEntryBytes: COURSE_SOURCE_UPLOAD_LIMITS.maxFileBytes,
} as const;

export class SourceArchivePreparationCapacityError extends Error {
  constructor() {
    super('È già in corso la preparazione di un archivio ZIP. Riprova tra poco.');
    this.name = 'SourceArchivePreparationCapacityError';
  }
}

export class SourceArchiveUnusableError extends Error {
  readonly warnings: SourceArchivePdfWarningDetail[];

  constructor(warnings: SourceArchivePdfWarningDetail[]) {
    super('L’archivio non contiene alcun testo utilizzabile.');
    this.name = 'SourceArchiveUnusableError';
    this.warnings = warnings;
  }
}

const activeSourceArchivePreparationUsers = new Set<string>();

export interface SourceArchivePreparationAdmission {
  release: () => void;
}

export const acquireSourceArchivePreparationAdmission = (
  userId: string
): SourceArchivePreparationAdmission => {
  if (
    activeSourceArchivePreparationUsers.size > 0 ||
    activeSourceArchivePreparationUsers.has(userId)
  ) {
    throw new SourceArchivePreparationCapacityError();
  }
  activeSourceArchivePreparationUsers.add(userId);
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      activeSourceArchivePreparationUsers.delete(userId);
    },
  };
};

export const withSourceArchivePreparationAdmission = async <T>(
  userId: string,
  prepare: () => Promise<T>
): Promise<T> => {
  const admission = acquireSourceArchivePreparationAdmission(userId);
  try {
    return await prepare();
  } finally {
    admission.release();
  }
};

export interface SourceArchiveDirectoryEntry {
  explicit: boolean;
  kind: 'directory';
  path: string;
}

export interface SourceArchiveFileEntry {
  byteSize: number;
  content: Uint8Array;
  hash: string;
  kind: 'file';
  path: string;
  preview?: string;
  text?: string;
  warningReason?: SourceArchivePdfWarningReason;
}

export type SourceArchiveEntry = SourceArchiveDirectoryEntry | SourceArchiveFileEntry;

export interface SourceArchiveIndex {
  entries: SourceArchiveEntry[];
  fileCount: number;
  totalExpandedBytes: number;
}

const invalidArchive = (reason: string) => new SourceArchivePreparationError(reason);

export const assertSourceArchiveCompressedSize = (byteLength: number): void => {
  if (byteLength > PROJECT_SOURCE_ARCHIVE_MAX_COMPRESSED_BYTES) {
    throw invalidArchive('compressed size limit exceeded');
  }
};

const validateLimits = (limits: SourceArchiveLimits) => {
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Invalid source archive limit: ${name}.`);
    }
  }
};

const normalizeArchivePath = (path: string, directory: boolean) => {
  if (
    path.includes('\\') ||
    path.includes('\0') ||
    path.startsWith('/') ||
    (path.length >= 3 &&
      path[1] === ':' &&
      path[2] === '/' &&
      ((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z')))
  ) {
    throw invalidArchive(`unsafe path "${path}"`);
  }

  const normalizedPath = directory && path.endsWith('/') ? path.slice(0, -1) : path;
  const segments = normalizedPath.split('/');
  if (
    normalizedPath.length === 0 ||
    segments.some(segment => segment.length === 0 || segment === '.' || segment === '..')
  ) {
    throw invalidArchive(`unsafe path "${path}"`);
  }

  return normalizedPath;
};

const validateTreePaths = (
  entriesByPath: Map<string, { directory: boolean; uncompressedSize: number }>
) => {
  for (const path of entriesByPath.keys()) {
    const segments = path.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      const parentPath = segments.slice(0, index).join('/');
      if (entriesByPath.get(parentPath)?.directory === false) {
        throw invalidArchive(`duplicate path "${parentPath}"`);
      }
    }
  }
};

const inspectCentralDirectory = (centralEntries: Entry[], limits: SourceArchiveLimits) => {
  const entriesByPath = new Map<string, { directory: boolean; uncompressedSize: number }>();
  let totalExpandedBytes = 0;

  for (const entry of centralEntries) {
    const directory = isZipDirectory(entry);
    const path = normalizeArchivePath(entry.fileName, directory);
    if (entriesByPath.has(path)) {
      throw invalidArchive(`duplicate path "${path}"`);
    }

    const { uncompressedSize } = entry;
    if (!Number.isSafeInteger(uncompressedSize) || uncompressedSize < 0) {
      throw invalidArchive('missing uncompressed size metadata');
    }
    if (!directory && uncompressedSize > limits.maxEntryBytes) {
      throw invalidArchive(`file size limit exceeded for "${path}"`);
    }
    if (!directory) {
      totalExpandedBytes += uncompressedSize;
      if (
        !Number.isSafeInteger(totalExpandedBytes) ||
        totalExpandedBytes > limits.maxExpandedBytes
      ) {
        throw invalidArchive('expanded size limit exceeded');
      }
    }

    entriesByPath.set(path, {
      directory,
      uncompressedSize,
    });
  }

  validateTreePaths(entriesByPath);
  return { entriesByPath, totalExpandedBytes };
};

const addParentDirectories = (
  directories: Map<string, SourceArchiveDirectoryEntry>,
  path: string
) => {
  const segments = path.split('/');
  for (let index = 1; index < segments.length; index += 1) {
    const parentPath = segments.slice(0, index).join('/');
    if (!directories.has(parentPath)) {
      directories.set(parentPath, {
        explicit: false,
        kind: 'directory',
        path: parentPath,
      });
    }
  }
};

const decodeUtf8 = (content: Uint8Array) => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    return undefined;
  }
};

const compareEntryPaths = (
  left: Pick<SourceArchiveEntry, 'path'>,
  right: Pick<SourceArchiveEntry, 'path'>
) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0);

const isPdfArchivePath = (path: string): boolean => path.toLowerCase().endsWith('.pdf');

const toBinarySourceArchiveFile = (
  entry: SourceArchiveFileEntry,
  warningReason: SourceArchivePdfWarningReason
): SourceArchiveFileEntry => ({
  byteSize: entry.byteSize,
  content: entry.content,
  hash: entry.hash,
  kind: 'file',
  path: entry.path,
  warningReason,
});

interface PdfPreparationBudget {
  deadlineAt: number;
}

const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T> => {
  let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = globalThis.setTimeout(
          () => reject(new PdfTextExtractionTimeoutError('pdf-parse')),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timeout !== undefined) {
      globalThis.clearTimeout(timeout);
    }
  }
};

const admitPdfEntry = (
  entry: SourceArchiveFileEntry,
  budget: PdfPreparationBudget
): SourceArchivePdfWarningReason | undefined => {
  if (entry.byteSize > PROJECT_SOURCE_ARCHIVE_PDF_POLICY.maxEntryBytes) {
    return 'safety-limit';
  }
  if (Date.now() >= budget.deadlineAt) {
    return 'timeout';
  }
  return undefined;
};

const prepareSourceArchiveFile = async (
  entry: SourceArchiveFileEntry,
  maxPreparedBytes: number,
  pdfBudget: PdfPreparationBudget
): Promise<SourceArchiveFileEntry> => {
  if (!isPdfArchivePath(entry.path)) {
    return entry;
  }

  const admissionWarning = admitPdfEntry(entry, pdfBudget);
  if (admissionWarning) {
    return toBinarySourceArchiveFile(entry, admissionWarning);
  }
  if (maxPreparedBytes <= 0) {
    return toBinarySourceArchiveFile(entry, 'safety-limit');
  }

  try {
    const remainingArchiveMs = Math.max(1, pdfBudget.deadlineAt - Date.now());
    const pdfTimeoutMs = Math.min(
      PROJECT_SOURCE_ARCHIVE_PDF_POLICY.pdftotextTimeoutMs +
        PROJECT_SOURCE_ARCHIVE_PDF_POLICY.fallbackTimeoutMs,
      remainingArchiveMs
    );
    const pdftotextTimeoutMs = Math.min(
      PROJECT_SOURCE_ARCHIVE_PDF_POLICY.pdftotextTimeoutMs,
      Math.ceil(pdfTimeoutMs / 2)
    );
    const fallbackTimeoutMs = Math.min(
      PROJECT_SOURCE_ARCHIVE_PDF_POLICY.fallbackTimeoutMs,
      pdfTimeoutMs - pdftotextTimeoutMs
    );
    const extractedPdf = await withTimeout(
      extractPdfText(encodePdfDataUrl(entry.content), {
        fallbackTimeoutMs,
        maxOutputBytes: Math.min(
          maxPreparedBytes,
          PROJECT_SOURCE_ARCHIVE_PDF_POLICY.maxOutputBytes
        ),
        pdftotextTimeoutMs,
        fallbackProcessMaxOldGenerationSizeMb:
          PDF_SOURCE_EXTRACTION_OPTIONS.fallbackProcessMaxOldGenerationSizeMb,
      }),
      pdfTimeoutMs
    );
    const extractedText = extractedPdf.text.trim();
    if (
      extractedText &&
      assessPdfTextQuality({
        extractedText,
        pageCount: extractedPdf.pageCount,
        pages: extractedPdf.pages,
      }).status === 'ok'
    ) {
      const content = new TextEncoder().encode(extractedText);
      if (content.byteLength > maxPreparedBytes) {
        console.warn('[Backend] Extracted PDF text exceeds source archive limits.', {
          path: entry.path,
        });
        return toBinarySourceArchiveFile(entry, 'safety-limit');
      }
      return {
        ...entry,
        byteSize: content.byteLength,
        content,
        hash: createHash('sha256').update(content).digest('hex'),
        preview: createSourceArchivePreview(extractedText),
        text: extractedText,
      };
    }
  } catch (error) {
    console.warn('[Backend] PDF text extraction failed for a source archive entry.', {
      error,
      path: entry.path,
    });
    let warningReason: SourceArchivePdfWarningReason = 'parser-failed';
    if (error instanceof PdfTextExtractionTimeoutError) warningReason = 'timeout';
    if (error instanceof PdfTextExtractionOutputLimitError) warningReason = 'safety-limit';
    return toBinarySourceArchiveFile(entry, warningReason);
  }

  return toBinarySourceArchiveFile(entry, 'no-usable-text');
};

const openArchiveContent = async (
  input: Uint8Array | string,
  limits: SourceArchiveLimits,
  deadlineAt: number
) => {
  const archive = await openSourceArchive(input, limits, deadlineAt);
  try {
    return { ...archive, ...inspectCentralDirectory(archive.entries, limits) };
  } catch (error) {
    archive.close();
    throw error;
  }
};

export async function* streamSourceArchive(
  archiveBytes: Uint8Array | string,
  limits: SourceArchiveLimits
): AsyncGenerator<SourceArchiveEntry> {
  validateLimits(limits);
  const deadlineAt = Date.now() + PROJECT_SOURCE_ARCHIVE_PDF_POLICY.archivePreparationTimeoutMs;
  const archive = await openArchiveContent(archiveBytes, limits, deadlineAt);
  try {
    const { entriesByPath, totalExpandedBytes: originalTotalExpandedBytes } = archive;
    const directories = new Map<string, SourceArchiveDirectoryEntry>();
    const filePaths: string[] = [];

    for (const [path, metadata] of entriesByPath) {
      addParentDirectories(directories, path);
      if (metadata.directory) {
        directories.set(path, {
          explicit: true,
          kind: 'directory',
          path,
        });
        continue;
      }
      filePaths.push(path);
    }

    const orderedEntries: Array<SourceArchiveDirectoryEntry | { kind: 'file'; path: string }> = [
      ...directories.values(),
      ...filePaths.map(path => ({ kind: 'file' as const, path })),
    ].sort(compareEntryPaths);
    let actualExpandedBytes = 0;
    let preparedExpandedBytes = 0;
    const pdfBudget: PdfPreparationBudget = {
      deadlineAt,
    };
    for (const entry of orderedEntries) {
      if (Date.now() >= deadlineAt) throw invalidArchive('preparation deadline exceeded');
      if (entry.kind === 'directory') {
        yield entry;
        continue;
      }
      const path = entry.path;
      const content = await archive.read(path, limits.maxExpandedBytes - actualExpandedBytes);
      actualExpandedBytes += content.byteLength;

      const text = decodeUtf8(content);
      const sourceEntry: SourceArchiveFileEntry = {
        byteSize: content.byteLength,
        content,
        hash: createHash('sha256').update(content).digest('hex'),
        kind: 'file',
        path,
        ...(text === undefined
          ? {}
          : {
              preview: createSourceArchivePreview(text),
              text,
            }),
      };
      const remainingOriginalBytes = originalTotalExpandedBytes - actualExpandedBytes;
      const remainingPreparedBytes =
        limits.maxExpandedBytes - preparedExpandedBytes - remainingOriginalBytes;
      const preparedEntry = await prepareSourceArchiveFile(
        sourceEntry,
        Math.min(limits.maxEntryBytes, remainingPreparedBytes),
        pdfBudget
      );
      preparedExpandedBytes += preparedEntry.byteSize;
      yield preparedEntry;
    }
  } finally {
    archive.close();
  }
}

export const indexSourceArchive = async (
  archiveBytes: Uint8Array,
  limits: SourceArchiveLimits
): Promise<SourceArchiveIndex> => {
  const entries: SourceArchiveEntry[] = [];
  let fileCount = 0;
  let totalExpandedBytes = 0;
  for await (const entry of streamSourceArchive(archiveBytes, limits)) {
    entries.push(entry);
    if (entry.kind === 'file') {
      fileCount += 1;
      totalExpandedBytes += entry.byteSize;
    }
  }
  return {
    entries,
    fileCount,
    totalExpandedBytes,
  };
};
