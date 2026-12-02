import { describe, expect, test, vi } from 'vitest';
import { PostgresWorkflowStore } from '../../../src/workflows/persistence/postgresWorkflowStore.js';

const { postgres } = vi.hoisted(() => ({ postgres: vi.fn() }));
vi.mock('postgres', () => ({ default: postgres }));

const projectAssetStorage = { delete: vi.fn(), download: vi.fn(), upload: vi.fn() };
const at = '2026-07-29T10:00:00.000Z';
const request = { runId: 'run-1', userId: 'owner-1' };
const runRow = {
  cancellation_requested: false,
  cleanup_status: 'not-required',
  completed_at: null,
  correlation_id: 'correlation-1',
  created_at: new Date(at),
  definition_hash: 'definition-1',
  definition_hash_version: 1,
  error: null,
  id: request.runId,
  project_id: 'project-1',
  request_key: 'request-1',
  started_at: new Date(at),
  status: 'running',
  updated_at: new Date(at),
  workflow_id: 'prepare-lesson-playback-block',
};

const createReadFixture = (rows: object[]) => {
  const read = vi.fn(async (_statement: string, _values: unknown[]) => rows);
  const sql = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    const statement = strings.join('?');
    if (/where run\.id =|as delay|as age|returning deletion\.object_path/u.test(statement)) {
      return read(statement, values);
    }
    return statement;
  });
  return {
    read,
    store: new PostgresWorkflowStore({ projectAssetStorage, sqlClient: sql as never }),
  };
};

describe('PostgreSQL workflow read projections', () => {
  test.each([
    true,
    false,
  ])('reads playback readiness without wait or event history (%s)', async persisted => {
    const { read, store } = createReadFixture([{ ...runRow, persisted }]);
    await expect(store.getRunState({ ...request, projection: 'playback-status' })).resolves.toEqual(
      {
        events: [],
        nodes: [],
        persistBlockCompleted: persisted,
        run: expect.objectContaining({
          id: request.runId,
          projectId: 'project-1',
          status: 'running',
          startedAt: at,
        }),
        waits: [],
      }
    );
    expect(read).toHaveBeenCalledOnce();
    const [statement, bindings] = read.mock.calls[0];
    expect(bindings.slice(-2)).toEqual([request.runId, request.userId]);
    expect(statement).not.toMatch(/workflow_waits|workflow_outbox/u);
  });

  test('preserves active waits, progress events, and node status in a full read', async () => {
    const wait = {
      createdAt: at,
      expiresAt: '2026-07-29T11:00:00.000Z',
      nodeInstanceId: 'approval-1',
      schemaVersion: 1,
      signalType: 'approve',
      waitId: 'wait-1',
    };
    const event = {
      createdAt: at,
      eventType: 'progress',
      payload: { phase: 'review' },
      schemaVersion: 1,
      sequence: '1',
    };
    const node = {
      attemptCount: 1,
      availableAt: at,
      completedAt: null,
      createdAt: at,
      definitionId: 'approval',
      error: null,
      instanceId: wait.nodeInstanceId,
      itemKey: null,
      kind: 'wait',
      maxAttempts: 1,
      parentInstanceId: null,
      status: 'waiting',
      updatedAt: at,
    };
    const { store } = createReadFixture([
      { ...runRow, status: 'waiting', waits: [wait], events: [event], nodes: [node] },
    ]);
    const state = await store.getRunState(request);
    expect(state).toEqual({
      events: [event],
      nodes: [expect.objectContaining({ instanceId: node.instanceId, status: 'waiting' })],
      run: expect.objectContaining({ id: request.runId, status: 'waiting' }),
      waits: [wait],
    });
    expect(Object.isFrozen(state?.events)).toBe(true);
  });

  test.each([
    undefined,
    'playback-status',
  ] as const)('reports an absent owned run in either view (%s)', async projection => {
    const { store } = createReadFixture([]);
    await expect(store.getRunState({ ...request, projection })).resolves.toBeNull();
  });
});

describe('PostgreSQL workflow scheduling and cleanup diagnostics', () => {
  test.each([
    ['asset-cleanup', /project_source_deletions/u],
    ['notification', /workflow_outbox/u],
    ['step', /workflow_node_runs where status in/u],
    ['step-recovery', /workflow_node_runs where status = 'running'/u],
    ['undo', /workflow_undo_runs where status in/u],
    ['undo-recovery', /workflow_undo_runs where status = 'running'/u],
    ['wait-expiry', /workflow_waits where status = 'waiting'/u],
  ] as const)('reads the persisted deadline for %s since the prior drain', async (loop, candidate) => {
    const since = new Date(at);
    const { read, store } = createReadFixture([{ delay: 1329 }]);
    await expect(store.readNextWake(loop, since)).resolves.toBe(1329);
    expect(read).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('min(due)'), [
      expect.stringMatching(candidate),
      since,
    ]);
  });

  test('skips deadline queries for cancellation and preserves a missing deadline', async () => {
    const since = new Date(at);
    const { read, store } = createReadFixture([{ delay: null }]);
    await expect(store.readNextWake('cancellation-reconciliation', since)).resolves.toBeNull();
    expect(read).not.toHaveBeenCalled();
    await expect(store.readNextWake('asset-cleanup', since)).resolves.toBeNull();
    expect(read).toHaveBeenCalledOnce();
  });

  test('routes source cleanup claims and the oldest eligible retry through the same SQL client', async () => {
    const { read, store } = createReadFixture([]);
    await expect(
      store.projectSourceDeletions.cleanupNext({ leaseMs: 60_000, workerId: 'worker-1' })
    ).resolves.toBe(false);
    expect(read).toHaveBeenCalledOnce();
    read.mockResolvedValueOnce([{ age: 2345 }]);
    await expect(store.readOldestSourceDeletionRetryAge()).resolves.toBe(2345);
    read.mockResolvedValueOnce([{ age: null }]);
    await expect(store.readOldestSourceDeletionRetryAge()).resolves.toBeNull();
  });

  test('counts only queries issued in a worker drain and clears the exported count', async () => {
    postgres.mockImplementationOnce((_url: string, { debug }: { debug: () => void }) =>
      Object.assign(
        vi.fn(async () => {
          debug();
          return [{ age: 1 }];
        }),
        { end: vi.fn(async () => undefined) }
      )
    );
    const store = new PostgresWorkflowStore({
      databaseUrl: 'postgresql://unused@127.0.0.1/test',
      projectAssetStorage,
    });
    try {
      await store.readOldestSourceDeletionRetryAge();
      expect(store.takeWorkerQueryCount()).toBe(0);
      await store.runWithWorkerQueryCount(async () => {
        await store.readOldestSourceDeletionRetryAge();
        await store.readOldestSourceDeletionRetryAge();
      });
      expect(store.takeWorkerQueryCount()).toBe(2);
      expect(store.takeWorkerQueryCount()).toBe(0);
    } finally {
      await store.close();
    }
  });
});
