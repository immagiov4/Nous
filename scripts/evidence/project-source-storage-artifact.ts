import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, openAsBlob } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

import postgres from 'postgres';

const ARTIFACT_FORMAT = 'nous-project-storage-v2';
const LEGACY_FORMAT = 'nous-project-sources-v1';
const PROJECT_SOURCE_BUCKET = 'project-sources';
const PROJECT_ASSET_BUCKET = 'project-assets';
const STORAGE_BUCKETS = [PROJECT_SOURCE_BUCKET, PROJECT_ASSET_BUCKET] as const;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const MANIFEST_NAME = 'manifest.json';
const OBJECTS_DIRECTORY_NAME = 'objects';

type StorageBucket = (typeof STORAGE_BUCKETS)[number];
type ArtifactFormat = typeof ARTIFACT_FORMAT | typeof LEGACY_FORMAT;

interface RawStorageReference {
  bucket: StorageBucket;
  byte_size: bigint | number | string;
  media_type?: string | null;
  object_path: string;
  source_hash: string;
  staged?: boolean;
}

interface StorageReference {
  bucket: StorageBucket;
  byteSize: number;
  hash: string;
  objectPath: string;
}

interface StorageManifest {
  databaseDumpSha256: string;
  format: ArtifactFormat;
  objects: StorageReference[];
}

interface StorageOperation {
  databaseDumpSha256: string;
  directory: string;
}

interface StorageTransfer extends StorageOperation {
  fetcher?: typeof fetch;
  serviceRoleKey: string;
  supabaseUrl: string;
}

export class ProjectSourceStorageArtifactError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ProjectSourceStorageArtifactError';
  }
}

const fail = (message: string, options?: ErrorOptions): never => {
  throw new ProjectSourceStorageArtifactError(message, options);
};

const validateSha256 = (value: string, label: string): string => {
  if (!SHA256_PATTERN.test(value)) fail(`Invalid ${label}.`);
  return value;
};

const normalizeByteSize = (value: bigint | number | string): number => {
  const byteSize = Number(value);
  if (!Number.isSafeInteger(byteSize) || byteSize < 0) {
    fail('Invalid project Storage object byte size.');
  }
  return byteSize;
};

const encodeObjectPath = (objectPath: string): string => {
  const segments = objectPath.split('/');
  if (!objectPath || segments.some(segment => !segment || segment === '.' || segment === '..')) {
    fail('Invalid project Storage object path.');
  }
  return segments.map(segment => encodeURIComponent(segment)).join('/');
};

const isStorageBucket = (bucket: unknown): bucket is StorageBucket =>
  bucket === PROJECT_SOURCE_BUCKET || bucket === PROJECT_ASSET_BUCKET;

const objectKey = ({
  bucket,
  objectPath,
}: Pick<StorageReference, 'bucket' | 'objectPath'>): string => JSON.stringify([bucket, objectPath]);

const describeObject = ({ bucket, objectPath }: StorageReference): string =>
  `${bucket}/${objectPath}`;

const compareReferences = (left: StorageReference, right: StorageReference): number =>
  compareKeysByCodeUnit(left.bucket, right.bucket) ||
  compareKeysByCodeUnit(left.objectPath, right.objectPath);

const sameDigest = (
  left: Pick<StorageReference, 'byteSize' | 'hash'>,
  right: Pick<StorageReference, 'byteSize' | 'hash'>
): boolean => left.byteSize === right.byteSize && left.hash === right.hash;

const normalizeReferences = (rows: readonly RawStorageReference[]): StorageReference[] => {
  const references = new Map<string, StorageReference>();
  for (const row of rows) {
    if (!isStorageBucket(row.bucket)) fail('Invalid project Storage bucket.');
    const reference = {
      bucket: row.bucket,
      byteSize: normalizeByteSize(row.byte_size),
      hash: validateSha256(row.source_hash, 'project Storage object hash'),
      objectPath: row.object_path,
    };
    encodeObjectPath(reference.objectPath);
    const key = objectKey(reference);
    const existing = references.get(key);
    if (existing && !sameDigest(existing, reference)) {
      fail(`Conflicting integrity metadata for ${describeObject(reference)}.`);
    }
    references.set(key, reference);
  }
  return [...references.values()].sort(compareReferences);
};

const objectFileName = (object: StorageReference, format: ArtifactFormat): string =>
  createHash('sha256')
    .update(format === LEGACY_FORMAT ? object.objectPath : objectKey(object))
    .digest('hex');

const objectFilePath = (
  directory: string,
  object: StorageReference,
  format: ArtifactFormat
): string => path.join(directory, OBJECTS_DIRECTORY_NAME, objectFileName(object, format));

const storageConfiguration = (
  supabaseUrl: string,
  serviceRoleKey: string
): { headers: Record<string, string>; storageUrl: string } => {
  const normalizedUrl = supabaseUrl.trim().replace(/\/+$/u, '');
  const normalizedKey = serviceRoleKey.trim();
  let protocol = '';
  try {
    protocol = new URL(normalizedUrl).protocol;
  } catch {
    // The stable error below intentionally hides URL parser details.
  }
  if (!normalizedKey || !['http:', 'https:'].includes(protocol)) {
    fail('Invalid Supabase Storage configuration.');
  }
  return {
    headers: {
      apikey: normalizedKey,
      Authorization: `Bearer ${normalizedKey}`,
    },
    storageUrl: `${normalizedUrl}/storage/v1/object`,
  };
};

const storageObjectUrl = (storageUrl: string, object: StorageReference): string =>
  `${storageUrl}/${object.bucket}/${encodeObjectPath(object.objectPath)}`;

const request = async (
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
  operation: string,
  expected: StorageReference
): Promise<Response> => {
  try {
    return await fetcher(url, init);
  } catch (cause) {
    return fail(`Supabase Storage ${operation} failed for ${describeObject(expected)}.`, { cause });
  }
};

const digestResponse = async (response: Response): Promise<{ byteSize: number; hash: string }> => {
  const body = response.body || fail('Supabase Storage returned an unreadable object.');
  const reader = body.getReader();
  const hash = createHash('sha256');
  let byteSize = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    byteSize += value.byteLength;
    hash.update(value);
  }
  return { byteSize, hash: hash.digest('hex') };
};

const verifyDigest = (
  actual: { byteSize: number; hash: string },
  expected: StorageReference
): void => {
  if (!sameDigest(actual, expected)) {
    fail(`Project Storage object integrity mismatch: ${describeObject(expected)}.`);
  }
};

const downloadObject = async (
  fetcher: typeof fetch,
  url: string,
  headers: Record<string, string>,
  destination: string,
  expected: StorageReference
): Promise<void> => {
  const response = await request(fetcher, url, { headers, method: 'GET' }, 'download', expected);
  if (!response.ok) {
    fail(
      `Supabase Storage download failed for ${describeObject(expected)} (HTTP ${response.status}).`
    );
  }
  const body =
    response.body || fail(`Supabase Storage returned no body for ${describeObject(expected)}.`);

  const temporaryPath = `${destination}.partial-${randomUUID()}`;
  const file = await open(temporaryPath, 'wx');
  const reader = body.getReader();
  const hash = createHash('sha256');
  let byteSize = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
      byteSize += value.byteLength;
      let offset = 0;
      while (offset < value.byteLength) {
        const result = await file.write(value, offset, value.byteLength - offset);
        offset += result.bytesWritten;
      }
    }
  } finally {
    await file.close();
  }

  try {
    verifyDigest({ byteSize, hash: hash.digest('hex') }, expected);
    await rename(temporaryPath, destination);
  } catch (cause) {
    await unlink(temporaryPath).catch(() => undefined);
    throw cause;
  }
};

const digestFile = async (filePath: string): Promise<{ byteSize: number; hash: string }> => {
  const hash = createHash('sha256');
  let byteSize = 0;
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
    byteSize += chunk.byteLength;
  }
  return { byteSize, hash: hash.digest('hex') };
};

const compareKeysByCodeUnit = (left: string, right: string): number => {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
};

const exactKeys = (value: Record<string, unknown>, expected: readonly string[]): boolean => {
  const keys = Object.keys(value).sort(compareKeysByCodeUnit);
  return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const invalidManifest = (): never => fail('Invalid project Storage backup manifest structure.');

const parseManifest = (manifest: unknown): StorageManifest => {
  if (!isRecord(manifest)) return invalidManifest();
  const { databaseDumpSha256, format } = manifest;
  if (
    (format !== LEGACY_FORMAT && format !== ARTIFACT_FORMAT) ||
    typeof databaseDumpSha256 !== 'string' ||
    !SHA256_PATTERN.test(databaseDumpSha256) ||
    !Array.isArray(manifest.objects)
  ) {
    return invalidManifest();
  }
  const legacy = format === LEGACY_FORMAT;
  const manifestKeys = ['databaseDumpSha256', 'format', 'objects'];
  if (
    !exactKeys(manifest, legacy ? ['bucket', ...manifestKeys] : manifestKeys) ||
    (legacy && manifest.bucket !== PROJECT_SOURCE_BUCKET)
  ) {
    return invalidManifest();
  }
  const objectKeys = ['byteSize', 'hash', 'objectPath'];
  const objects = manifest.objects.map((entry: unknown): StorageReference => {
    if (!isRecord(entry) || !exactKeys(entry, legacy ? objectKeys : ['bucket', ...objectKeys])) {
      return invalidManifest();
    }
    const bucket = legacy ? PROJECT_SOURCE_BUCKET : entry.bucket;
    if (
      !isStorageBucket(bucket) ||
      typeof entry.byteSize !== 'number' ||
      !Number.isSafeInteger(entry.byteSize) ||
      entry.byteSize < 0 ||
      typeof entry.hash !== 'string' ||
      !SHA256_PATTERN.test(entry.hash) ||
      typeof entry.objectPath !== 'string'
    ) {
      return invalidManifest();
    }
    encodeObjectPath(entry.objectPath);
    return {
      bucket,
      byteSize: entry.byteSize,
      hash: entry.hash,
      objectPath: entry.objectPath,
    };
  });

  if (
    objects.some((object, index) => {
      const previous = objects[index - 1];
      return previous !== undefined && compareReferences(previous, object) >= 0;
    })
  ) {
    return invalidManifest();
  }
  return { databaseDumpSha256, format, objects };
};

export const createProjectSourceStorageBackup = async ({
  databaseDumpSha256,
  directory,
  fetcher = fetch,
  references: rawReferences,
  serviceRoleKey,
  supabaseUrl,
}: StorageTransfer & { references: RawStorageReference[] }): Promise<StorageManifest> => {
  validateSha256(databaseDumpSha256, 'database dump SHA-256');
  const references = normalizeReferences(rawReferences);
  const { headers, storageUrl } = storageConfiguration(supabaseUrl, serviceRoleKey);

  await mkdir(directory);
  try {
    const objectsDirectory = path.join(directory, OBJECTS_DIRECTORY_NAME);
    await mkdir(objectsDirectory);
    for (const reference of references) {
      await downloadObject(
        fetcher,
        storageObjectUrl(storageUrl, reference),
        headers,
        objectFilePath(directory, reference, ARTIFACT_FORMAT),
        reference
      );
    }
    const manifest: StorageManifest = {
      databaseDumpSha256,
      format: ARTIFACT_FORMAT,
      objects: references,
    };
    await writeFile(path.join(directory, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, {
      flag: 'wx',
    });
    return await verifyProjectSourceStorageBackup({ databaseDumpSha256, directory });
  } catch (cause) {
    await rm(directory, { force: true, recursive: true });
    throw cause;
  }
};

export const verifyProjectSourceStorageBackup = async ({
  databaseDumpSha256,
  directory,
}: StorageOperation): Promise<StorageManifest> => {
  validateSha256(databaseDumpSha256, 'database dump SHA-256');
  const rootEntries = await readdir(directory, { withFileTypes: true }).catch(cause =>
    fail('Invalid project source backup structure.', { cause })
  );
  if (
    rootEntries.length !== 2 ||
    !rootEntries.some(entry => entry.isFile() && entry.name === MANIFEST_NAME) ||
    !rootEntries.some(entry => entry.isDirectory() && entry.name === OBJECTS_DIRECTORY_NAME)
  ) {
    fail('Invalid project Storage backup structure.');
  }

  let manifest: StorageManifest;
  try {
    manifest = parseManifest(
      JSON.parse(await readFile(path.join(directory, MANIFEST_NAME), 'utf8'))
    );
  } catch (cause) {
    if (cause instanceof ProjectSourceStorageArtifactError) throw cause;
    return fail('Invalid project Storage backup manifest structure.', { cause });
  }
  if (manifest.databaseDumpSha256 !== databaseDumpSha256) {
    fail('Project Storage backup does not match the database dump.');
  }

  const objectEntries = await readdir(path.join(directory, OBJECTS_DIRECTORY_NAME), {
    withFileTypes: true,
  });
  const remainingNames = new Set(
    objectEntries.filter(entry => entry.isFile()).map(entry => entry.name)
  );
  const payloads = manifest.objects.map(object => {
    const filename = objectFileName(object, manifest.format);
    if (!remainingNames.delete(filename)) {
      fail(
        `Invalid project Storage backup structure: missing regular file for ${describeObject(object)}.`
      );
    }
    return { filePath: path.join(directory, OBJECTS_DIRECTORY_NAME, filename), object };
  });
  if (objectEntries.length !== payloads.length) fail('Invalid project Storage backup structure.');

  // Verify files in manifest order with at most one open digest stream.
  await Readable.from(payloads).forEach(async ({ filePath, object }: (typeof payloads)[number]) => {
    const stats = await lstat(filePath);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      fail(`Invalid project Storage file for ${describeObject(object)}.`);
    }
    verifyDigest(await digestFile(filePath), object);
  });
  return manifest;
};

const normalizeMediaType = (value: string | null): string | undefined =>
  value?.split(';', 1)[0]?.trim().toLowerCase();

const verifyRemoteObject = async (
  response: Response,
  expected: StorageReference,
  mediaType?: string
): Promise<void> => {
  if (!response.ok) {
    fail(`Supabase Storage read failed for ${describeObject(expected)} (HTTP ${response.status}).`);
  }
  const actualMediaType = normalizeMediaType(response.headers.get('Content-Type'));
  if (mediaType && actualMediaType !== normalizeMediaType(mediaType)) {
    fail(`Project Storage object media type mismatch: ${describeObject(expected)}.`);
  }
  verifyDigest(await digestResponse(response), expected);
};

const isMissingStorageObject = async (response: Response): Promise<boolean> => {
  if (response.status === 404) return true;
  if (response.status !== 400 || !response.body) return false;
  // The legacy Storage object route wraps a missing object in HTTP 400.
  const reader = response.body.getReader();
  const body = new Uint8Array(8 * 1024);
  let bytesRead = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (bytesRead + value.byteLength > body.byteLength) {
        void reader.cancel().catch(() => undefined);
        return false;
      }
      body.set(value, bytesRead);
      bytesRead += value.byteLength;
    }

    const error: unknown = JSON.parse(new TextDecoder().decode(body.subarray(0, bytesRead)));
    return isRecord(error) && error.statusCode === '404' && error.error === 'not_found';
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
};

const restoreObject = async (
  fetcher: typeof fetch,
  url: string,
  headers: Record<string, string>,
  filePath: string,
  expected: StorageReference,
  mediaType?: string
): Promise<void> => {
  const existing = await request(fetcher, url, { headers, method: 'GET' }, 'read', expected);
  if (existing.ok) {
    await verifyRemoteObject(existing, expected, mediaType);
    return;
  }
  if (!(await isMissingStorageObject(existing))) {
    fail(`Supabase Storage read failed for ${describeObject(expected)} (HTTP ${existing.status}).`);
  }

  const uploaded = await request(
    fetcher,
    url,
    {
      body: await openAsBlob(filePath),
      headers: {
        ...headers,
        'Content-Type': mediaType ?? 'application/octet-stream',
        'x-upsert': 'false',
      },
      method: 'POST',
    },
    'upload',
    expected
  );
  if (!uploaded.ok && ![400, 409].includes(uploaded.status)) {
    fail(
      `Supabase Storage upload failed for ${describeObject(expected)} (HTTP ${uploaded.status}).`
    );
  }

  const restored = await request(fetcher, url, { headers, method: 'GET' }, 'read', expected);
  await verifyRemoteObject(restored, expected, mediaType);
};

const databaseReferenceMismatch = (object: StorageReference): never =>
  fail(
    `Project Storage backup does not match the restored database reference set: ${describeObject(object)}.`
  );

const matchRestoredReferences = (
  manifest: StorageManifest,
  rows: RawStorageReference[]
): Map<string, string> => {
  const archived = new Map(manifest.objects.map(object => [objectKey(object), object]));
  const database = new Map(normalizeReferences(rows).map(object => [objectKey(object), object]));
  const mediaTypes = new Map<string, string>();
  for (const object of manifest.objects) {
    const stored = database.get(objectKey(object));
    if (!stored || !sameDigest(stored, object)) databaseReferenceMismatch(object);
  }
  for (const row of rows) {
    const key = objectKey({ bucket: row.bucket, objectPath: row.object_path });
    const object = database.get(key) || fail('Missing normalized project Storage reference.');
    // A staged row can have been committed before its upload. Only the archive
    // records which staged bytes existed before the dump's Storage schema was excluded.
    if (!row.staged && !archived.has(key)) databaseReferenceMismatch(object);
    if (row.media_type) mediaTypes.set(key, row.media_type);
  }
  return mediaTypes;
};

export const restoreProjectSourceStorageBackup = async ({
  databaseDumpSha256,
  directory,
  fetcher = fetch,
  loadReferences,
  serviceRoleKey,
  supabaseUrl,
}: StorageTransfer & {
  loadReferences: (format: ArtifactFormat) => Promise<RawStorageReference[]>;
}): Promise<StorageManifest> => {
  const manifest = await verifyProjectSourceStorageBackup({
    databaseDumpSha256,
    directory,
  });
  const rows = await loadReferences(manifest.format);
  const mediaTypes = matchRestoredReferences(manifest, rows);

  const { headers, storageUrl } = storageConfiguration(supabaseUrl, serviceRoleKey);
  for (const reference of manifest.objects) {
    await restoreObject(
      fetcher,
      storageObjectUrl(storageUrl, reference),
      headers,
      objectFilePath(directory, reference, manifest.format),
      reference,
      mediaTypes.get(objectKey(reference))
    );
  }
  return manifest;
};

const selectProjectSources = (sql: postgres.ISql) => sql`
    select ${PROJECT_SOURCE_BUCKET}::text as bucket, object_path, source_hash,
      byte_size, null::text as media_type, false as staged
    from public.project_sources
    union all
    select ${PROJECT_SOURCE_BUCKET}, object_path, source_hash, byte_size, null, false
    from public.project_source_files
    union all
    select ${PROJECT_SOURCE_BUCKET}, object_path, source_hash, byte_size, null, false
    from public.project_source_entries
    where kind = 'file'
  `;

export const queryProjectSourceReferences = async (
  sql: postgres.ISql
): Promise<RawStorageReference[]> =>
  sql<RawStorageReference[]>`${selectProjectSources(sql)} order by object_path`;

export const queryProjectStorageReferences = async (
  sql: postgres.ISql,
  operation: 'backup' | 'restore'
): Promise<RawStorageReference[]> =>
  sql<RawStorageReference[]>`
    ${selectProjectSources(sql)}
    union all
    select ${PROJECT_ASSET_BUCKET}, asset.object_path, asset.content_hash,
      asset.byte_size, asset.media_type, asset.state = 'staged'
    from public.project_assets asset
    where asset.state = 'active' or (
      asset.state = 'staged' and
      ${
        operation === 'restore'
          ? sql`true`
          : sql`exists (
        select 1 from storage.objects
        where bucket_id = ${PROJECT_ASSET_BUCKET} and name = asset.object_path
      )`
      }
    )
  `;

const reportStorageCoverage = (operation: string, manifest: StorageManifest): void => {
  const legacy = manifest.format === LEGACY_FORMAT;
  const buckets: readonly StorageBucket[] = legacy ? [PROJECT_SOURCE_BUCKET] : STORAGE_BUCKETS;
  const totals = new Map(buckets.map(bucket => [bucket, { objects: 0, bytes: 0n }]));
  let totalBytes = 0n;
  for (const object of manifest.objects) {
    const bucket = totals.get(object.bucket) || fail('Unexpected Storage manifest bucket.');
    bucket.objects++;
    bucket.bytes += BigInt(object.byteSize);
    totalBytes += BigInt(object.byteSize);
  }
  const counts = [...totals].map(
    ([bucket, { objects, bytes }]) => `${bucket}=${objects} objects (${bytes} bytes)`
  );
  console.log(`${operation} ${manifest.format}: ${counts.join(', ')}, ${totalBytes} total bytes.`);
  if (legacy) {
    console.warn(
      'Partial coverage: this legacy Storage backup contains only project-sources. project-assets is not included.'
    );
  }
};

const requiredEnvironment = (name: string): string => {
  const value = process.env[name]?.trim();
  return value || fail(`${name} is required.`);
};

export const runStorageArtifactCommand = async (args: readonly string[]): Promise<void> => {
  const [command, directory, databaseDumpSha256] = args;
  if (!command || !directory || !databaseDumpSha256) {
    fail(
      'Usage: bun scripts/evidence/project-source-storage-artifact.ts backup|verify|restore <directory> <database-dump-sha256>'
    );
  }
  if (command === 'verify') {
    const manifest = await verifyProjectSourceStorageBackup({ databaseDumpSha256, directory });
    reportStorageCoverage('Verified', manifest);
    return;
  }
  if (!['backup', 'restore'].includes(command)) fail(`Unknown command: ${command}.`);

  const sql = postgres(requiredEnvironment('DATABASE_URL'), { max: 1 });
  try {
    const operation = {
      databaseDumpSha256,
      directory,
      serviceRoleKey: requiredEnvironment('SUPABASE_SERVICE_ROLE_KEY'),
      supabaseUrl: requiredEnvironment('SUPABASE_URL'),
    };
    if (command === 'backup') {
      const references = await queryProjectStorageReferences(sql, 'backup');
      const manifest = await createProjectSourceStorageBackup({ ...operation, references });
      reportStorageCoverage('Backed up', manifest);
    } else {
      const manifest = await restoreProjectSourceStorageBackup({
        ...operation,
        loadReferences: format =>
          format === LEGACY_FORMAT
            ? queryProjectSourceReferences(sql)
            : queryProjectStorageReferences(sql, 'restore'),
      });
      reportStorageCoverage('Restored', manifest);
    }
  } finally {
    await sql.end();
  }
};

if (import.meta.main) {
  runStorageArtifactCommand(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : 'Project Storage operation failed.');
    process.exitCode = 1;
  });
}
