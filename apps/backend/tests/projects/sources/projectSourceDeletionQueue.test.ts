import { afterEach, describe, expect, test, vi } from 'vitest';
import { PostgresProjectSourceDeletionQueue } from '../../../src/projects/sources/projectSourceDeletionQueue.js';
import { ProjectSourceStorageError } from '../../../src/projects/sources/projectSourceStorage.js';

const objectPath = 'users/user/projects/course/source/entries/notes.txt';
const worker = { leaseMs: 60_000, workerId: 'source-worker' };

const createQueueFixture = ({
  acquired = true,
  hasClaim = true,
  referenced = false as boolean | null,
} = {}) => {
  const acknowledge = vi.fn(async () => []);
  const recordFailure = vi.fn(async (_diagnostic: string) => []);
  const release = vi.fn();
  const unlock = vi.fn(async () => []);
  const lock = vi.fn(async (_key: string) => [{ acquired }]);
  const referenceCheck = vi.fn(async () => (referenced === null ? [] : [{ referenced }]));
  const reserved = Object.assign(
    vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      const statement = strings.join('?').trimStart();
      if (statement.includes('pg_try_advisory_lock')) return lock(String(values[0]));
      if (statement.startsWith('object_path =')) return { statement, values };
      if (statement.startsWith('select (')) return referenceCheck();
      if (statement.startsWith('delete from')) return acknowledge();
      if (statement.startsWith('update public.project_source_deletions')) {
        return recordFailure(String(values[0]));
      }
      throw new Error('Unexpected cleanup query.');
    }),
    { release, unsafe: unlock }
  );
  const claim = vi.fn(async () =>
    hasClaim ? [{ cleanup_fencing_token: '3', object_path: objectPath }] : []
  );
  const reserve = vi.fn(async () => reserved);
  const sql = Object.assign(
    vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      const statement = strings.join('?').trimStart();
      if (statement.startsWith('with candidate')) return claim();
      return { statement, values };
    }),
    { array: (values: string[]) => values, reserve }
  );
  return { acknowledge, claim, lock, recordFailure, referenceCheck, release, reserve, sql, unlock };
};

describe('project source deletion queue', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  test.each([
    { leaseMs: 0, workerId: 'worker' },
    { leaseMs: Number.POSITIVE_INFINITY, workerId: 'worker' },
    { leaseMs: 1, workerId: ' ' },
  ])('rejects invalid claim input before querying Postgres (%o)', async input => {
    const db = createQueueFixture();
    await expect(
      new PostgresProjectSourceDeletionQueue(db.sql as never).cleanupNext(input)
    ).rejects.toThrow('Source cleanup requires a worker ID and a positive integer lease.');
    expect(db.sql).not.toHaveBeenCalled();
  });

  test('reports exhaustion without reserving a connection', async () => {
    const db = createQueueFixture({ hasClaim: false });
    const queue = new PostgresProjectSourceDeletionQueue(db.sql as never);
    await expect(queue.cleanupNext({ ...worker, objectPaths: [objectPath] })).resolves.toBe(false);
    expect(db.claim).toHaveBeenCalledOnce();
    expect(db.reserve).not.toHaveBeenCalled();
  });

  test('leaves a busy archive path available for a later attempt', async () => {
    const db = createQueueFixture({ acquired: false });
    const remove = vi.fn();
    const queue = new PostgresProjectSourceDeletionQueue(db.sql as never, { delete: remove });
    await expect(queue.cleanupNext(worker)).resolves.toBe(true);
    expect(db.lock).toHaveBeenCalledWith('users/user/projects/course/source');
    expect(db.referenceCheck).not.toHaveBeenCalled();
    expect(db.acknowledge).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(db.release).toHaveBeenCalledOnce();
  });

  test.each([
    { referenced: true, acknowledge: true },
    { referenced: null, acknowledge: false },
  ])('keeps storage intact when the object gained a reference or the claim was fenced (%o)', async scenario => {
    const db = createQueueFixture({ referenced: scenario.referenced });
    const remove = vi.fn();
    const queue = new PostgresProjectSourceDeletionQueue(db.sql as never, { delete: remove });
    await expect(queue.cleanupNext(worker)).resolves.toBe(true);
    expect(remove).not.toHaveBeenCalled();
    expect(db.acknowledge).toHaveBeenCalledTimes(Number(scenario.acknowledge));
    expect(db.release).toHaveBeenCalledOnce();
  });

  test.each([
    undefined,
    new ProjectSourceStorageError('delete-failed', 404),
  ])('acknowledges an unreferenced object after storage deletion or a 404 (%o)', async failure => {
    const db = createQueueFixture();
    const remove = vi.fn(async () => {
      expect(db.acknowledge).not.toHaveBeenCalled();
      if (failure) throw failure;
    });
    const queue = new PostgresProjectSourceDeletionQueue(db.sql as never, { delete: remove });
    await expect(queue.cleanupNext(worker)).resolves.toBe(true);
    expect(remove).toHaveBeenCalledWith(objectPath, expect.any(AbortSignal));
    expect(db.acknowledge).toHaveBeenCalledOnce();
    expect(db.recordFailure).not.toHaveBeenCalled();
    expect(db.release).toHaveBeenCalledOnce();
  });

  test.each([
    [new ProjectSourceStorageError('delete-failed', 503), { code: 'delete-failed', status: 503 }],
    [new Error('private storage detail'), { code: 'unknown' }],
  ])('keeps the queued object and records a safe diagnostic after storage failure', async (failure, diagnostic) => {
    const db = createQueueFixture();
    const remove = vi.fn().mockRejectedValue(failure);
    const queue = new PostgresProjectSourceDeletionQueue(db.sql as never, { delete: remove });
    await expect(queue.cleanupNext(worker)).resolves.toBe(true);
    expect(db.recordFailure).toHaveBeenCalledExactlyOnceWith(JSON.stringify(diagnostic));
    expect(db.acknowledge).not.toHaveBeenCalled();
    expect(db.unlock).toHaveBeenCalledWith('select pg_advisory_unlock_all()');
    expect(db.release).toHaveBeenCalledOnce();
  });

  test('uses the project-sources bucket when no storage adapter is supplied', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://storage.example');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-key');
    const fetcher = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetcher);
    const db = createQueueFixture();
    const queue = new PostgresProjectSourceDeletionQueue(db.sql as never);
    await expect(queue.cleanupNext(worker)).resolves.toBe(true);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      'https://storage.example/storage/v1/object/project-sources',
      expect.objectContaining({
        body: JSON.stringify({ prefixes: [objectPath] }),
        method: 'DELETE',
      })
    );
    expect(db.acknowledge).toHaveBeenCalledOnce();
  });
});
