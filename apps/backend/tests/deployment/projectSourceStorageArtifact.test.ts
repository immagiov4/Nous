import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  createProjectSourceStorageBackup,
  restoreProjectSourceStorageBackup,
  runStorageArtifactCommand,
  verifyProjectSourceStorageBackup,
} from '../../../../scripts/evidence/project-source-storage-artifact.js';

const encoder = new TextEncoder();
const SOURCE_BUCKET = 'project-sources';
const SERVICE_ROLE_KEY = 'service-role-key';
const SUPABASE_URL = 'https://project.supabase.co';
const DATABASE_DUMP_SHA256 = 'd'.repeat(64);
const temporaryDirectories: string[] = [];

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const createTemporaryPath = async (name: string): Promise<string> => {
  const parent = await mkdtemp(path.join(tmpdir(), 'nous-storage-artifact-'));
  temporaryDirectories.push(parent);
  return path.join(parent, name);
};

const reference = (objectPath: string, content: string) => {
  const bytes = encoder.encode(content);
  return {
    byteSize: bytes.byteLength,
    bytes,
    hash: sha256(bytes),
    objectPath,
  };
};

const storageUrl = (objectPath: string, bucket = SOURCE_BUCKET): string =>
  `${SUPABASE_URL}/storage/v1/object/${bucket}/${objectPath
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true }))
  );
});

describe('project source Storage backup artifact', () => {
  test('restores a source, lesson image and staged playback audio into empty Storage', async () => {
    const sourcePath = 'users/user-1/project/shared-path';
    const files = [
      {
        bucket: 'project-sources',
        mediaType: 'application/octet-stream',
        ...reference(sourcePath, 'pdf'),
      },
      { bucket: 'project-assets', mediaType: 'image/png', ...reference(sourcePath, 'image') },
      {
        bucket: 'project-assets',
        mediaType: 'audio/mpeg',
        ...reference('users/user-1/project/playback', 'audio'),
      },
    ] as const;
    const original = new Map(
      files.map(file => [
        `${SUPABASE_URL}/storage/v1/object/${file.bucket}/${file.objectPath}`,
        file,
      ])
    );
    const references = files.map(file => ({
      bucket: file.bucket,
      byte_size: file.byteSize,
      media_type: file.bucket === SOURCE_BUCKET ? null : file.mediaType,
      object_path: file.objectPath,
      source_hash: file.hash,
      staged: file.mediaType === 'audio/mpeg',
    }));
    const directory = await createTemporaryPath('backup');
    const operation = {
      databaseDumpSha256: DATABASE_DUMP_SHA256,
      directory,
      references,
      serviceRoleKey: SERVICE_ROLE_KEY,
      supabaseUrl: SUPABASE_URL,
    };
    const stored = new Map<string, { bytes: Uint8Array; mediaType: string | null }>();

    await createProjectSourceStorageBackup({
      ...operation,
      fetcher: vi.fn(async (url: string) => {
        const file = original.get(String(url));
        return file
          ? new Response(file.bytes, { headers: { 'Content-Type': file.mediaType } })
          : new Response(null, { status: 404 });
      }) as unknown as typeof fetch,
    });
    await restoreProjectSourceStorageBackup({
      ...operation,
      loadReferences: async () => [
        ...references,
        {
          bucket: 'project-assets',
          object_path: 'not-uploaded',
          byte_size: 0,
          source_hash: DATABASE_DUMP_SHA256,
          staged: true,
        },
      ],
      fetcher: vi.fn(async (url: string, init?: RequestInit) => {
        const key = String(url);
        if (init?.method === 'POST') {
          stored.set(key, {
            bytes: new Uint8Array(await new Response(init.body).arrayBuffer()),
            mediaType: new Headers(init.headers).get('Content-Type'),
          });
          return new Response(null, { status: 201 });
        }
        const file = stored.get(key);
        return file
          ? new Response(file.bytes, { headers: { 'Content-Type': file.mediaType ?? '' } })
          : Response.json({ statusCode: '404', error: 'not_found' }, { status: 400 });
      }) as unknown as typeof fetch,
    });
    expect(stored.size).toBe(original.size);
    for (const [url, file] of original) {
      const restored = stored.get(url);
      if (!restored) throw new Error(`Missing restored object ${url}`);
      expect(sha256(restored.bytes)).toBe(file.hash);
      expect(restored.mediaType).toBe(file.mediaType);
    }
  });

  test('prints a partial-coverage warning when verifying an intact legacy archive', async () => {
    const directory = await createTemporaryPath('backup');
    const source = reference('users/user-1/project/original', 'legacy');
    const objectsDirectory = path.join(directory, 'objects');
    await mkdir(objectsDirectory, { recursive: true });
    await writeFile(
      path.join(objectsDirectory, createHash('sha256').update(source.objectPath).digest('hex')),
      source.bytes
    );
    await writeFile(
      path.join(directory, 'manifest.json'),
      JSON.stringify({
        bucket: 'project-sources',
        databaseDumpSha256: DATABASE_DUMP_SHA256,
        format: 'nous-project-sources-v1',
        objects: [{ byteSize: source.byteSize, hash: source.hash, objectPath: source.objectPath }],
      })
    );

    const process = spawnSync(
      'bun',
      [
        'scripts/evidence/project-source-storage-artifact.ts',
        'verify',
        directory,
        DATABASE_DUMP_SHA256,
      ],
      { encoding: 'utf8' }
    );
    expect(process.status).toBe(0);
    expect(process.stderr).toMatch(/partial coverage:.*project-assets/iu);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await runStorageArtifactCommand(['verify', directory, DATABASE_DUMP_SHA256]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/partial coverage:.*project-assets/iu));
  });

  test('downloads the exact normalized database reference set and verifies every file', async () => {
    const second = reference('users/user-1/projects/project-1/source/entries/b.txt', 'second');
    const first = reference('users/user-1/projects/project-1/source/original', 'first');
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const bytes = String(url) === storageUrl(first.objectPath) ? first.bytes : second.bytes;
      return new Response(bytes, { status: 200 });
    }) as unknown as typeof fetch;
    const directory = await createTemporaryPath('backup');

    await createProjectSourceStorageBackup({
      databaseDumpSha256: DATABASE_DUMP_SHA256,
      directory,
      fetcher,
      references: [
        {
          bucket: SOURCE_BUCKET,
          byte_size: second.byteSize,
          object_path: second.objectPath,
          source_hash: second.hash,
        },
        {
          bucket: SOURCE_BUCKET,
          byte_size: first.byteSize.toString(),
          object_path: first.objectPath,
          source_hash: first.hash,
        },
        {
          bucket: SOURCE_BUCKET,
          byte_size: first.byteSize,
          object_path: first.objectPath,
          source_hash: first.hash,
        },
      ],
      serviceRoleKey: SERVICE_ROLE_KEY,
      supabaseUrl: SUPABASE_URL,
    });

    const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
    expect(manifest).toEqual({
      databaseDumpSha256: DATABASE_DUMP_SHA256,
      format: 'nous-project-storage-v2',
      objects: [
        {
          bucket: SOURCE_BUCKET,
          byteSize: second.byteSize,
          hash: second.hash,
          objectPath: second.objectPath,
        },
        {
          bucket: SOURCE_BUCKET,
          byteSize: first.byteSize,
          hash: first.hash,
          objectPath: first.objectPath,
        },
      ],
    });
    expect((await readdir(directory)).sort()).toEqual(['manifest.json', 'objects']);
    expect(
      (
        await verifyProjectSourceStorageBackup({
          databaseDumpSha256: DATABASE_DUMP_SHA256,
          directory,
        })
      ).objects
    ).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledWith(
      storageUrl(first.objectPath),
      expect.objectContaining({
        headers: {
          apikey: SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        },
        method: 'GET',
      })
    );
  });

  test('removes an incomplete artifact when downloaded bytes fail integrity verification', async () => {
    const source = reference('users/user-1/projects/project-1/source/original', 'expected');
    const fetcher = vi.fn(
      async () => new Response('wrong', { status: 200 })
    ) as unknown as typeof fetch;
    const directory = await createTemporaryPath('backup');

    await expect(
      createProjectSourceStorageBackup({
        databaseDumpSha256: DATABASE_DUMP_SHA256,
        directory,
        fetcher,
        references: [
          {
            bucket: SOURCE_BUCKET,
            byte_size: source.byteSize,
            object_path: source.objectPath,
            source_hash: source.hash,
          },
        ],
        serviceRoleKey: SERVICE_ROLE_KEY,
        supabaseUrl: SUPABASE_URL,
      })
    ).rejects.toThrow('integrity');
    await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('rejects a wrong dump pairing, missing asset, tampered asset, and extra payload', async () => {
    const source = reference('users/user-1/projects/project-1/source/original', 'verified');
    const fetcher = vi.fn(
      async () => new Response(source.bytes, { status: 200 })
    ) as unknown as typeof fetch;
    const directory = await createTemporaryPath('backup');
    await createProjectSourceStorageBackup({
      databaseDumpSha256: DATABASE_DUMP_SHA256,
      directory,
      fetcher,
      references: [
        {
          bucket: 'project-assets',
          byte_size: source.byteSize,
          object_path: source.objectPath,
          source_hash: source.hash,
        },
      ],
      serviceRoleKey: SERVICE_ROLE_KEY,
      supabaseUrl: SUPABASE_URL,
    });

    await expect(
      verifyProjectSourceStorageBackup({
        databaseDumpSha256: 'a'.repeat(64),
        directory,
      })
    ).rejects.toThrow('database dump');

    const objectsDirectory = path.join(directory, 'objects');
    const [payloadName] = await readdir(objectsDirectory);
    if (!payloadName) throw new Error('Expected a backed-up object.');
    const payloadPath = path.join(objectsDirectory, payloadName);
    await writeFile(payloadPath, 'tampered');
    await expect(
      verifyProjectSourceStorageBackup({ databaseDumpSha256: DATABASE_DUMP_SHA256, directory })
    ).rejects.toThrow('integrity');

    await rm(payloadPath);
    await expect(
      verifyProjectSourceStorageBackup({ databaseDumpSha256: DATABASE_DUMP_SHA256, directory })
    ).rejects.toThrow('structure');

    await mkdir(payloadPath);
    await expect(
      verifyProjectSourceStorageBackup({ databaseDumpSha256: DATABASE_DUMP_SHA256, directory })
    ).rejects.toThrow('missing regular file');

    await rm(payloadPath, { recursive: true });
    await writeFile(payloadPath, 'tampered');
    await writeFile(path.join(objectsDirectory, 'unexpected'), 'extra');
    await expect(
      verifyProjectSourceStorageBackup({ databaseDumpSha256: DATABASE_DUMP_SHA256, directory })
    ).rejects.toThrow('structure');
  });

  test.each([
    ['malformed JSON', '{'],
    ['unknown format', JSON.stringify({ format: 'unknown', objects: [] })],
    [
      'unexpected manifest fields',
      JSON.stringify({
        bucket: SOURCE_BUCKET,
        databaseDumpSha256: DATABASE_DUMP_SHA256,
        format: 'nous-project-storage-v2',
        objects: [],
      }),
    ],
    ...['unexpected-bucket', SOURCE_BUCKET].map(bucket => [
      bucket === SOURCE_BUCKET ? 'duplicate object entries' : 'unknown object bucket',
      JSON.stringify({
        databaseDumpSha256: DATABASE_DUMP_SHA256,
        format: 'nous-project-storage-v2',
        objects: Array.from({ length: 2 }, () => ({
          bucket,
          byteSize: 1,
          hash: DATABASE_DUMP_SHA256,
          objectPath: 'source.pdf',
        })),
      }),
    ]),
  ])('rejects a manifest with %s', async (_label, payload) => {
    const directory = await createTemporaryPath('backup');
    await mkdir(path.join(directory, 'objects'), { recursive: true });
    await writeFile(path.join(directory, 'manifest.json'), payload);
    await expect(
      verifyProjectSourceStorageBackup({ databaseDumpSha256: DATABASE_DUMP_SHA256, directory })
    ).rejects.toThrow('Invalid project Storage backup manifest structure.');
  });

  test('summarizes the two buckets when verifying a current artifact', async () => {
    const directory = await createTemporaryPath('backup');
    const asset = reference('lesson.png', 'png');
    await createProjectSourceStorageBackup({
      databaseDumpSha256: DATABASE_DUMP_SHA256,
      directory,
      fetcher: async () => new Response(asset.bytes),
      references: [
        {
          bucket: 'project-assets',
          byte_size: asset.byteSize,
          object_path: asset.objectPath,
          source_hash: asset.hash,
        },
      ],
      serviceRoleKey: SERVICE_ROLE_KEY,
      supabaseUrl: SUPABASE_URL,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runStorageArtifactCommand(['verify', directory, DATABASE_DUMP_SHA256]);
    expect(log).toHaveBeenCalledWith(
      'Verified nous-project-storage-v2: project-sources=0 objects (0 bytes), project-assets=1 objects (3 bytes), 3 total bytes.'
    );
    await expect(
      runStorageArtifactCommand(['unknown', directory, DATABASE_DUMP_SHA256])
    ).rejects.toThrow('Unknown command');
    await expect(runStorageArtifactCommand(['verify', directory])).rejects.toThrow('Usage:');
  });

  test.each([
    { status: 403, message: 'HTTP 403' },
    { status: 200, message: 'returned no body' },
  ])('discards a failed download with status $status', async ({ status, message }) => {
    const directory = await createTemporaryPath('backup');
    await expect(
      createProjectSourceStorageBackup({
        databaseDumpSha256: DATABASE_DUMP_SHA256,
        directory,
        fetcher: async () => new Response(null, { status }),
        references: [
          {
            bucket: SOURCE_BUCKET,
            byte_size: 1,
            object_path: 'source.pdf',
            source_hash: DATABASE_DUMP_SHA256,
          },
        ],
        serviceRoleKey: SERVICE_ROLE_KEY,
        supabaseUrl: SUPABASE_URL,
      })
    ).rejects.toThrow(message);
    await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('verifies media types on existing and newly uploaded assets without upsert', async () => {
    const existing = reference('users/user-1/projects/project-1/source/original', 'existing');
    const missing = reference('users/user-1/projects/project-1/source/entries/a.txt', 'missing');
    const bucket = 'project-assets';
    const existingUrl = storageUrl(existing.objectPath, bucket);
    const directory = await createTemporaryPath('backup');
    const backupFetcher = vi.fn(async (url: string | URL | Request) => {
      const bytes = String(url) === existingUrl ? existing.bytes : missing.bytes;
      return new Response(bytes, { status: 200 });
    }) as unknown as typeof fetch;
    const rows = [existing, missing].map(item => ({
      bucket,
      byte_size: item.byteSize,
      media_type: 'IMAGE/PNG; charset=binary',
      object_path: item.objectPath,
      source_hash: item.hash,
    }));
    await createProjectSourceStorageBackup({
      databaseDumpSha256: DATABASE_DUMP_SHA256,
      directory,
      fetcher: backupFetcher,
      references: rows,
      serviceRoleKey: SERVICE_ROLE_KEY,
      supabaseUrl: SUPABASE_URL,
    });

    let missingUploaded = false;
    const restoreFetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === existingUrl) {
        return new Response(existing.bytes, { headers: { 'Content-Type': 'image/png ; v=1' } });
      }
      if (init?.method === 'POST') {
        expect(init.headers).toMatchObject({ 'x-upsert': 'false' });
        expect(new Uint8Array(await new Response(init.body).arrayBuffer())).toEqual(missing.bytes);
        missingUploaded = true;
        return new Response('{}', { status: 200 });
      }
      return missingUploaded
        ? new Response(missing.bytes, { headers: { 'Content-Type': 'image/png' } })
        : new Response('missing', { status: 404 });
    });

    const restoreOperation = {
      databaseDumpSha256: DATABASE_DUMP_SHA256,
      directory,
      loadReferences: async () => rows,
      serviceRoleKey: SERVICE_ROLE_KEY,
      supabaseUrl: SUPABASE_URL,
    };
    await restoreProjectSourceStorageBackup({
      ...restoreOperation,
      fetcher: restoreFetcher as unknown as typeof fetch,
    });

    expect(restoreFetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(restoreFetcher).toHaveBeenCalledTimes(4);

    await expect(
      restoreProjectSourceStorageBackup({
        ...restoreOperation,
        fetcher: async () =>
          new Response(missing.bytes, { headers: { 'Content-Type': 'image/jpeg' } }),
      })
    ).rejects.toThrow('media type mismatch');

    await expect(
      restoreProjectSourceStorageBackup({
        ...restoreOperation,
        fetcher: async () => new Response(null, { headers: { 'Content-Type': 'image/png' } }),
      })
    ).rejects.toThrow('unreadable object');

    const forbiddenRead = vi.fn(async () => new Response(null, { status: 403 }));
    await expect(
      restoreProjectSourceStorageBackup({ ...restoreOperation, fetcher: forbiddenRead })
    ).rejects.toThrow('HTTP 403');
    expect(forbiddenRead).toHaveBeenCalledTimes(1);

    const oversizedBody = encoder.encode(
      JSON.stringify({ statusCode: '404', error: 'not_found' }).padEnd(8193, ' ')
    );
    const cancel = vi.fn();
    const oversizedRead = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(oversizedBody);
            },
            cancel,
          }),
          { status: 400 }
        )
    );
    await expect(
      restoreProjectSourceStorageBackup({ ...restoreOperation, fetcher: oversizedRead })
    ).rejects.toThrow('HTTP 400');
    expect(oversizedRead).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledOnce();

    const cause = new TypeError('connection reset');
    await expect(
      restoreProjectSourceStorageBackup({
        ...restoreOperation,
        fetcher: async () => {
          throw cause;
        },
      })
    ).rejects.toMatchObject({
      cause,
      message: expect.stringContaining(`${bucket}/${missing.objectPath}`),
    });
  });

  test('fails before mutation when restored database references differ or existing bytes mismatch', async () => {
    const source = reference('users/user-1/projects/project-1/source/original', 'source');
    const directory = await createTemporaryPath('backup');
    const backupFetcher = vi.fn(
      async () => new Response(source.bytes, { status: 200 })
    ) as unknown as typeof fetch;
    const rows = [
      {
        byte_size: source.byteSize,
        object_path: source.objectPath,
        source_hash: source.hash,
        bucket: SOURCE_BUCKET,
      },
    ];
    await createProjectSourceStorageBackup({
      databaseDumpSha256: DATABASE_DUMP_SHA256,
      directory,
      fetcher: backupFetcher,
      references: rows,
      serviceRoleKey: SERVICE_ROLE_KEY,
      supabaseUrl: SUPABASE_URL,
    });

    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
      return new Response('different', { status: 200 });
    });
    await expect(
      restoreProjectSourceStorageBackup({
        databaseDumpSha256: DATABASE_DUMP_SHA256,
        directory,
        fetcher: fetcher as unknown as typeof globalThis.fetch,
        loadReferences: async () => [],
        serviceRoleKey: SERVICE_ROLE_KEY,
        supabaseUrl: SUPABASE_URL,
      })
    ).rejects.toThrow('database reference');
    expect(fetcher).not.toHaveBeenCalled();

    await expect(
      restoreProjectSourceStorageBackup({
        databaseDumpSha256: DATABASE_DUMP_SHA256,
        directory,
        fetcher: fetcher as unknown as typeof globalThis.fetch,
        loadReferences: async () => rows,
        serviceRoleKey: SERVICE_ROLE_KEY,
        supabaseUrl: SUPABASE_URL,
      })
    ).rejects.toThrow('integrity');
    expect(fetcher.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true);
  });
});
