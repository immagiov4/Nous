import { setImmediate } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { PostgresWorkflowStore } from '../../../src/workflows/persistence/postgresWorkflowStore.js';

const sql = vi.hoisted(() => ({ begin: vi.fn(), end: vi.fn() }));
vi.mock('postgres', () => ({ default: () => sql }));

test('graceful shutdown drains a detached playback observation before closing its connection', async () => {
  let finishWrite = () => {};
  sql.begin.mockReturnValueOnce(
    new Promise<void>(resolve => {
      finishWrite = resolve;
    })
  );
  const store = new PostgresWorkflowStore({
    databaseUrl: 'postgresql://fixture/observations',
    projectAssetStorage: {
      upload: async () => {},
      download: async () => {
        throw new Error('Shutdown does not download assets.');
      },
      delete: async () => {},
    },
  });
  const observation = store.playbackObservations.recordDecision({
    userId: 'owner',
    projectId: 'project',
    sectionId: 'section',
    incarnationId: 'incarnation',
    lessonKey: 'lesson',
    blockId: '0',
    sessionId: 'session',
    epoch: 1,
    blockIndex: 0,
    leadTimeMs: null,
    horizonSeconds: 60,
    concurrency: 3,
    queueWaitMs: 0,
  });
  const shutdown = store.close();
  try {
    await setImmediate();
    expect(sql.end).not.toHaveBeenCalled();
  } finally {
    finishWrite();
    await Promise.all([observation, shutdown]);
  }
  expect(sql.end).toHaveBeenCalledOnce();
});
