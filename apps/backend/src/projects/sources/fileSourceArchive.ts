import type { Readable } from 'node:stream';
import { type Entry, fromBuffer, open, type ZipFile } from 'yauzl';

export class SourceArchivePreparationError extends Error {
  constructor(reason: string) {
    super(`Invalid source archive: ${reason}.`);
    this.name = 'SourceArchivePreparationError';
  }
}

const assertBeforeDeadline = (deadlineAt: number) => {
  if (Date.now() >= deadlineAt) {
    throw new SourceArchivePreparationError('preparation deadline exceeded');
  }
};

const readDirectoryEntries = (
  archive: ZipFile,
  maxEntries: number,
  deadlineAt: number
): Promise<Entry[]> =>
  new Promise((resolve, reject) => {
    const entries: Entry[] = [];
    const cleanup = () => {
      clearTimeout(timer);
      archive.off('entry', onEntry);
      archive.off('end', finish);
    };
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    const finish = () => {
      cleanup();
      archive.off('error', fail);
      resolve(entries);
    };
    const onEntry = (entry: Entry) => {
      if (entries.length >= maxEntries) {
        fail(new SourceArchivePreparationError('entry limit exceeded'));
        return;
      }
      entries.push(entry);
      archive.readEntry();
    };
    const timer = setTimeout(
      () => fail(new SourceArchivePreparationError('preparation deadline exceeded')),
      Math.max(1, deadlineAt - Date.now())
    );
    archive.on('entry', onEntry).once('error', fail).once('end', finish);
    archive.readEntry();
  });

const openZip = (input: Uint8Array | string): Promise<ZipFile> =>
  new Promise((resolve, reject) => {
    // Keep names strict and verify sizes in the same bounded reader for stored and deflated files.
    const options = {
      autoClose: false,
      lazyEntries: true,
      strictFileNames: true,
      validateEntrySizes: false,
    };
    const opened = (error: Error | null, zip?: ZipFile) => {
      if (error || !zip) reject(new SourceArchivePreparationError('unreadable ZIP'));
      else resolve(zip);
    };
    if (typeof input === 'string') open(input, options, opened);
    else fromBuffer(Buffer.from(input.buffer, input.byteOffset, input.byteLength), options, opened);
  });

const openEntry = (archive: ZipFile, entry: Entry, path: string): Promise<Readable> =>
  new Promise((resolve, reject) => {
    archive.openReadStream(entry, (error, stream) => {
      if (error || !stream)
        reject(new SourceArchivePreparationError(`cannot decompress "${path}"`));
      else resolve(stream);
    });
  });

const readEntry = async (
  archive: ZipFile,
  entry: Entry,
  input: { path: string; remaining: number; maxEntryBytes: number; deadlineAt: number }
): Promise<Uint8Array> => {
  const { path, remaining, maxEntryBytes, deadlineAt } = input;
  assertBeforeDeadline(deadlineAt);
  const stream = await openEntry(archive, entry, path);
  const timer = setTimeout(
    () => stream.destroy(new SourceArchivePreparationError('preparation deadline exceeded')),
    Math.max(1, deadlineAt - Date.now())
  );
  try {
    assertBeforeDeadline(deadlineAt);
    const bytes = new Uint8Array(entry.uncompressedSize);
    let offset = 0;
    for await (const chunk of stream) {
      const next = offset + chunk.length;
      if (next > maxEntryBytes)
        throw new SourceArchivePreparationError(`file size limit exceeded for "${path}"`);
      if (next > remaining) throw new SourceArchivePreparationError('expanded size limit exceeded');
      if (next > bytes.length)
        throw new SourceArchivePreparationError(`inconsistent uncompressed size for "${path}"`);
      bytes.set(chunk, offset);
      offset = next;
    }
    assertBeforeDeadline(deadlineAt);
    if (offset !== bytes.length)
      throw new SourceArchivePreparationError(`inconsistent uncompressed size for "${path}"`);
    return bytes;
  } catch (error) {
    if (error instanceof SourceArchivePreparationError) throw error;
    throw new SourceArchivePreparationError(`cannot decompress "${path}"`);
  } finally {
    clearTimeout(timer);
    stream.destroy();
  }
};

export const isZipDirectory = (entry: Entry): boolean =>
  entry.fileName.endsWith('/') ||
  (entry.externalFileAttributes & 0x10) !== 0 ||
  (entry.versionMadeBy >>> 8 === 3 &&
    ((entry.externalFileAttributes >>> 16) & 0o170000) === 0o040000);

/** Shares directory validation and bounded reads between byte-backed and disk-backed ZIPs. */
export const openSourceArchive = async (
  input: Uint8Array | string,
  limits: { maxEntries: number; maxEntryBytes: number },
  deadlineAt: number
) => {
  assertBeforeDeadline(deadlineAt);
  const archive = await openZip(input);
  try {
    assertBeforeDeadline(deadlineAt);
    if (archive.entryCount > limits.maxEntries) {
      throw new SourceArchivePreparationError('entry limit exceeded');
    }
    const entries = await readDirectoryEntries(archive, limits.maxEntries, deadlineAt);
    assertBeforeDeadline(deadlineAt);
    const files = new Map(
      entries.filter(entry => !isZipDirectory(entry)).map(entry => [entry.fileName, entry])
    );
    return {
      close: () => archive.close(),
      entries,
      read: (path: string, remaining: number) => {
        const entry = files.get(path);
        if (!entry) throw new SourceArchivePreparationError(`missing path "${path}"`);
        return readEntry(archive, entry, {
          path,
          remaining,
          maxEntryBytes: limits.maxEntryBytes,
          deadlineAt,
        });
      },
    };
  } catch (error) {
    archive.close();
    if (error instanceof SourceArchivePreparationError) throw error;
    // yauzl rejects traversal, absolute paths and backslashes before emitting an entry.
    const unsafe =
      error instanceof Error &&
      /^(?:invalid characters in|absolute path|invalid relative path):? (?:fileName: )?(.*)$/u.exec(
        error.message
      );
    if (unsafe) throw new SourceArchivePreparationError(`unsafe path "${unsafe[1]}"`);
    throw new SourceArchivePreparationError('unreadable ZIP');
  }
};
