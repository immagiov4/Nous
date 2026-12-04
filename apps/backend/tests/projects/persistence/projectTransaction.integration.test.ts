import { randomUUID } from 'node:crypto';
import { SIBLING_ORDER_STEP } from '@shared/project/libraryOrdering';
import {
  buildProjectAnnotationWriteState,
  PROJECT_PATCH_REBASE_MODE,
} from '@shared/project/projectContract';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { LibrarySiblingSetChangedError } from '../../../src/projects/library/librarySiblingOrder.js';
import { PostgresProjectStore } from '../../../src/projects/persistence/postgresProjectStore.js';
import {
  ProjectNotFoundError,
  ProjectRevisionConflictError,
} from '../../../src/projects/persistence/projectRevision.js';
import { patchProjectInTransaction } from '../../../src/projects/persistence/projectTransaction.js';
import type {
  LibraryPlacement,
  ProjectSnapshot,
  SavedProjectMeta,
} from '../../../src/projects/persistence/types.js';
import { deferProjectDocumentText } from '../../../src/projects/sources/projectDocumentText';
import {
  cancelProjectImportUpload,
  completeProjectImportUpload,
  getProjectImportUploadStatus,
  storeProjectImportChunk,
} from '../../../src/projects/sources/projectImportChunks.js';
import {
  getProjectSourceLockKey,
  PostgresProjectSourceDeletionQueue,
  queueProjectSourceDeletions,
} from '../../../src/projects/sources/projectSourceDeletionQueue.js';
import { ProjectSourceStorageError } from '../../../src/projects/sources/projectSourceStorage.js';
import { DEFAULT_WORKFLOW_LEASE_MS } from '../../../src/workflows/runtime/workflowStepRunner.js';
import { preparedPlayback } from '../../helpers/lessonPlayback.js';

const runWorkflowContract = process.env.RUN_WORKFLOW_INTEGRATION_TESTS === '1';
const shouldRun = process.env.RUN_SUPABASE_LOCAL_TESTS === '1' || runWorkflowContract;
const workflowDatabaseUrl = process.env.WORKFLOW_INTEGRATION_DATABASE_URL;
let databaseUrl =
  process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
if (runWorkflowContract) {
  if (!workflowDatabaseUrl) {
    throw new Error(
      'WORKFLOW_INTEGRATION_DATABASE_URL is required for workflow integration tests.'
    );
  }
  databaseUrl = workflowDatabaseUrl;
}

const sql = shouldRun ? postgres(databaseUrl, { max: 3 }) : null;
const userId = randomUUID();
const projectId = `workflow-project-${randomUUID()}`;
const createdAt = '2026-07-01T08:00:00.000Z';
const ADVISORY_LOCK_HALF_MASK = 4_294_967_295;

const createDeferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve!: () => void;
  const promise = new Promise<void>(release => {
    resolve = release;
  });
  return { promise, resolve };
};

const projectMeta: SavedProjectMeta = {
  id: projectId,
  title: 'Titolo precedente',
  sourceKind: 'document',
  createdAt,
  updatedAt: createdAt,
  lastOpenedAt: createdAt,
  lessonCount: 1,
  completedCount: 0,
  exerciseCount: 0,
  completedExercises: 0,
  hasSourceFile: true,
  coverLabel: '1 lezioni',
  isFavorite: true,
};

const projectSnapshot: ProjectSnapshot = {
  activeSectionId: null,
  id: projectId,
  isLearnMode: false,
  projectFormatVersion: 1,
  version: '4.1',
  title: 'Titolo precedente',
  sourceKind: 'document',
  state: 'READING',
  source: {
    file: { data: 'c291cmNl', mimeType: 'text/plain', name: 'source.txt' },
    kind: 'document',
  },
  learningPlan: {
    title: 'Titolo precedente',
    sections: [{ content: 'Contenuto precedente', id: 'section-1' }],
  },
  syllabus: [],
  userProfile: null,
  createdAt,
  updatedAt: createdAt,
  lastOpenedAt: createdAt,
};

describe.skipIf(!shouldRun)('transactional project patch integration', () => {
  test('reads the library projections without transferring sources to the outline or indexes to the source view', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const store = new PostgresProjectStore(undefined, sql);
    const source = await store.loadProjectsById(userId, [projectId, projectId], 'sources');
    expect(source.map(project => project.id)).toEqual([projectId, projectId]);
    expect(source[0]?.source).toMatchObject({
      file: { data: 'c291cmNl', name: 'source.txt' },
      kind: 'document',
    });
    expect(source[0]?.source).not.toHaveProperty('sources');
    expect(source[0]?.source).not.toHaveProperty('ref');
    expect(source[0]).not.toHaveProperty('documentIndex');
    expect(source[0]).not.toHaveProperty('learningPlan');
    const [outline] = await store.loadProjectsById(userId, [projectId], 'outline');
    expect(outline.learningPlan).toEqual(projectSnapshot.learningPlan);
    expect(outline).not.toHaveProperty('source');
    expect(outline).not.toHaveProperty('documentIndex');
    await expect(store.loadProjectsById(randomUUID(), [projectId], 'sources')).resolves.toEqual([]);
  });

  test('uses the owner and project index for the asset lookups performed by deletion', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const plan = await sql.begin(async transaction => {
      const unrelatedProject = `${projectId}-unrelated`;
      await transaction`
        insert into public.projects (user_id, id, meta, updated_at, last_opened_at)
        values (${userId}, ${unrelatedProject}, '{}'::jsonb, now(), now())
      `;
      await transaction`
        insert into public.project_assets (
          id, user_id, project_id, origin_kind, idempotency_key,
          content_hash, byte_size, media_type, object_path
        )
        select sha, ${userId}, ${unrelatedProject}, 'archive-import', sha, sha, 1, 'image/png', sha
        from (
          select encode(sha256(convert_to(${unrelatedProject} || ordinal::text, 'UTF8')), 'hex') as sha
          from generate_series(1, 1000) as ordinal
        ) as fixtures
      `;
      await transaction`analyze public.project_assets`;
      const rows = await transaction<Array<{ 'QUERY PLAN': string }>>`
        explain select object_path from public.project_assets
        where user_id = ${userId} and project_id = ${projectId}
        order by object_path for update
      `;
      await transaction`delete from public.project_assets where project_id = ${unrelatedProject}`;
      await transaction`delete from public.projects where id = ${unrelatedProject}`;
      return rows;
    });
    expect(plan.map(row => row['QUERY PLAN']).join('\n')).toMatch(
      /Index Scan (?:using|on) project_assets_owner_project_idx/u
    );
  });

  test('wakes on a committed deletion, skips a failing head and preserves all active source references', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const db = sql;
    const prefix = `cleanup-${randomUUID()}`;
    const failed = `${prefix}/a-failed`;
    const missing = `${prefix}/b-missing`;
    const original = `${prefix}/source/original`;
    const file = `${prefix}/file/original`;
    const entry = `${prefix}/source/entries/notes.txt`;
    const locked = `${prefix}/locked/original`;
    const paths = [failed, missing, original, file, entry, locked];
    const hash = 'a'.repeat(64);
    const worker = {
      leaseMs: DEFAULT_WORKFLOW_LEASE_MS,
      objectPaths: paths,
      workerId: 'queue-test',
    };
    const deleted: string[] = [];
    const queue = new PostgresProjectSourceDeletionQueue(db, {
      delete: async path => {
        deleted.push(path);
        if (path === failed) throw new ProjectSourceStorageError('delete-failed', 503);
        if (path === missing) throw new ProjectSourceStorageError('delete-failed', 404);
      },
    });
    const wake = createDeferred();
    const listening = await db.listen('workflow_asset_cleanup', wake.resolve);
    try {
      await db.begin(async transaction => {
        await transaction`
          insert into public.project_sources
            (user_id, project_id, source_id, source_hash, name, mime_type, byte_size, object_path, source_kind)
          values (${userId}, ${projectId}, 'zip', ${hash}, 'test.zip', 'application/zip', 1, ${original}, 'archive')
        `;
        await transaction`
          insert into public.project_source_files
            (user_id, project_id, source_id, source_hash, name, mime_type, byte_size, object_path, position)
          values (${userId}, ${projectId}, 'file', ${hash}, 'file.txt', 'text/plain', 1, ${file}, 0)
        `;
        await transaction`
          insert into public.project_source_entries
            (user_id, project_id, path, kind, content_kind, source_hash, byte_size, object_path)
          values (${userId}, ${projectId}, 'notes.txt', 'file', 'text', ${hash}, 1, ${entry})
        `;
        await queueProjectSourceDeletions(transaction, paths);
      });
      await wake.promise;
      await db.begin(async transaction => {
        await transaction`select pg_advisory_xact_lock(hashtextextended(${getProjectSourceLockKey(locked)}, 0))`;
        for (const _path of paths) await expect(queue.cleanupNext(worker)).resolves.toBe(true);
        await expect(queue.cleanupNext(worker)).resolves.toBe(false);
      });
      expect(deleted).toEqual([failed, missing]);
      const retries = await db<
        Array<{ object_path: string; attempt_count: number; last_error: string | null }>
      >`
        select object_path, attempt_count, last_error from public.project_source_deletions
        where object_path = any(${paths}::text[]) order by object_path
      `;
      expect(retries).toEqual([
        {
          object_path: failed,
          attempt_count: 1,
          last_error: '{"code":"delete-failed","status":503}',
        },
        { object_path: locked, attempt_count: 1, last_error: null },
      ]);
    } finally {
      await listening.unlisten();
      await db`delete from public.project_source_deletions where object_path = any(${paths}::text[])`;
      await db`delete from public.project_sources where user_id = ${userId} and project_id = ${projectId}`;
    }
  });

  test('keeps the deletion queued when the last reference is removed during cleanup', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const db = sql;
    const deletionProject = `${projectId}-cleanup-race`;
    const path = `${deletionProject}/original`;
    const beforeAcknowledgement = createDeferred();
    const acknowledge = createDeferred();
    const delayedSql = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== 'reserve') return Reflect.get(target, property, receiver);
        return async () =>
          new Proxy(await db.reserve(), {
            apply(reserved, thisArg, args) {
              const query = Reflect.apply(reserved, thisArg, args);
              if (!args[0].join('').includes('delete from public.project_source_deletions'))
                return query;
              beforeAcknowledgement.resolve();
              return acknowledge.promise.then(() => query);
            },
          });
      },
    });
    const deleted: string[] = [];
    const cleanup = new PostgresProjectSourceDeletionQueue(delayedSql, {
      delete: async objectPath => {
        deleted.push(objectPath);
      },
    });
    const claim = {
      leaseMs: DEFAULT_WORKFLOW_LEASE_MS,
      objectPaths: [path],
      workerId: 'reference-race',
    };
    const store = new PostgresProjectStore(undefined, db);
    await db.begin(async transaction => {
      await transaction`
        insert into public.projects (user_id, id, meta, updated_at, last_opened_at)
        values (${userId}, ${deletionProject}, '{}'::jsonb, now(), now())
      `;
      await transaction`
        insert into public.project_sources
          (user_id, project_id, source_id, source_hash, name, mime_type, byte_size, object_path, source_kind)
        values (${userId}, ${deletionProject}, 'source', ${'a'.repeat(64)}, 'source.txt', 'text/plain', 1, ${path}, 'file')
      `;
      await queueProjectSourceDeletions(transaction, [path]);
    });

    const firstCleanup = cleanup.cleanupNext(claim);
    try {
      await beforeAcknowledgement.promise;
      await store.deleteProject(userId, deletionProject);
      acknowledge.resolve();
      await expect(firstCleanup).resolves.toBe(true);
      expect(deleted).toEqual([]);
      await expect(cleanup.cleanupNext(claim)).resolves.toBe(true);
      expect(deleted).toEqual([path]);
    } finally {
      acknowledge.resolve();
      await firstCleanup;
      await db`delete from public.project_source_deletions where object_path = ${path}`;
      await db`delete from public.projects where user_id = ${userId} and id = ${deletionProject}`;
    }
  });

  test('cancellation during a source-less PostgreSQL import rolls back before commit', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const uploadId = randomUUID();
    const id = `cancelled-import-${randomUUID()}`;
    let cancellation: Promise<void> | undefined;
    const client = postgres(databaseUrl, {
      max: 1,
      debug: (_connection, statement) => {
        if (!cancellation && statement.includes('insert into public.project_snapshots'))
          cancellation = cancelProjectImportUpload(userId, uploadId);
      },
    });
    const store = new PostgresProjectStore(undefined, client);
    await storeProjectImportChunk({
      userId,
      uploadId,
      chunk: JSON.stringify({ ...projectSnapshot, id, source: null }),
      chunkCount: 1,
      chunkIndex: 0,
    });
    try {
      await expect(
        completeProjectImportUpload({
          userId,
          uploadId,
          importData: async (data, context) => ({
            ...(await store.importProject(userId, data, context)),
            projectId: id,
          }),
        })
      ).rejects.toThrow();
      expect(cancellation).toBeDefined();
      await cancellation;
      expect(getProjectImportUploadStatus(userId, uploadId)?.status).toBe('failed');
      const rows =
        await sql`select id from public.projects where user_id = ${userId} and id = ${id}`;
      expect(rows).toHaveLength(0);
      const snapshots =
        await sql`select id from public.project_snapshots where user_id = ${userId} and id = ${id}`;
      expect(snapshots).toHaveLength(0);
    } finally {
      await store.deleteProject(userId, id);
      await client.end();
    }
  });

  test('a committed PostgreSQL import wins over cancellation before its callback returns', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const store = new PostgresProjectStore(undefined, sql);
    const uploadId = randomUUID();
    const id = `committed-import-${randomUUID()}`;
    const snapshot = { ...projectSnapshot, id, source: null };
    await storeProjectImportChunk({
      userId,
      uploadId,
      chunk: JSON.stringify(snapshot),
      chunkCount: 1,
      chunkIndex: 0,
    });
    let imports = 0;
    try {
      const completed = await completeProjectImportUpload({
        userId,
        uploadId,
        importData: async (data, context) => {
          imports += 1;
          const imported = await store.importProject(userId, data, context);
          // A separate query observes the committed row before cancellation reaches the callback.
          const rows =
            await sql`select revision::integer from public.projects where user_id = ${userId} and id = ${id}`;
          expect(rows).toMatchObject([{ revision: imported.meta.revision }]);
          await cancelProjectImportUpload(userId, uploadId);
          expect(context.signal.aborted).toBe(true);
          return { ...imported, projectId: id };
        },
      });
      expect(getProjectImportUploadStatus(userId, uploadId)).toMatchObject({
        status: 'completed',
        completed,
      });
      expect(await completeProjectImportUpload({ userId, uploadId })).toEqual(completed);
      expect(imports).toBe(1);
      expect(await store.loadProjectWithRevision(userId, id)).toMatchObject({
        revision: completed.meta.revision,
        snapshot: { id },
      });
    } finally {
      await store.deleteProject(userId, id);
    }
  });

  test('opening without loading text preserves the database index through full save, patch and export', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const store = new PostgresProjectStore(undefined, sql);
    const id = `deferred-text-${randomUUID()}`;
    const documentIndex = {
      kind: 'pdf-text-index',
      parsedAt: createdAt,
      chunks: [
        {
          id: 'source-segment',
          text: 'Synthetic source text',
          headingPath: [],
          sequence: 0,
          startOffset: 0,
          endOffset: 21,
        },
      ],
    };
    try {
      await store.saveProject(userId, { ...projectSnapshot, id, source: null, documentIndex });
      const opened = await store.loadProjectWithRevision(userId, id);
      if (!opened) throw new Error('Project missing after creation.');
      const unopened = deferProjectDocumentText(opened.snapshot);
      expect(unopened.documentIndex).toMatchObject({ textDeferred: true });
      const saved = await store.saveProject(
        userId,
        { ...unopened, title: 'Reader edit' },
        { expectedRevision: opened.revision }
      );
      const [row] =
        await sql`select document_index from public.project_snapshots where user_id = ${userId} and id = ${id}`;
      expect(row.document_index).toEqual(documentIndex);
      const patched = await store.patchProject(
        userId,
        id,
        { documentIndex: unopened.documentIndex, title: 'Patch edit' },
        { expectedRevision: saved.meta.revision }
      );
      const savedWithoutIndex = await store.saveProject(
        userId,
        { ...unopened, documentIndex: null },
        { expectedRevision: patched.revision }
      );
      await store.patchProject(
        userId,
        id,
        { documentIndex: null },
        { expectedRevision: savedWithoutIndex.meta.revision }
      );
      const reloaded = await store.loadProject(userId, id);
      expect(reloaded?.documentIndex).toEqual(documentIndex);
      expect((await store.exportProject(userId, id))?.documentIndex).toEqual(documentIndex);
    } finally {
      await store.deleteProject(userId, id);
    }
  });
  test.each([
    true,
    false,
  ])('keeps canonical reads and exports after narrow writes (plan: %s)', async hasPlan => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const store = new PostgresProjectStore(undefined, sql);
    const id = `project-fields-${randomUUID()}`;
    const documentIndex = {
      kind: 'pdf-text-index',
      parsedAt: createdAt,
      chunks: [],
    };
    const updatedAt = '2026-07-01T10:00:00.000Z';
    try {
      const { meta: before } = await store.saveProject(userId, {
        ...projectSnapshot,
        id,
        source: null,
        documentIndex,
        learningPlan: hasPlan ? projectSnapshot.learningPlan : null,
      });
      await expect(
        store.patchProject(randomUUID(), id, { activeSectionId: 'private' })
      ).rejects.toBeInstanceOf(ProjectNotFoundError);
      const renamed = await store.patchProject(
        userId,
        id,
        { title: '  Nuovo titolo  ', updatedAt },
        { expectedRevision: before.revision }
      );
      expect(renamed).toEqual({ ...before, title: 'Nuovo titolo', updatedAt, revision: 2 });
      await expect(
        store.patchProject(userId, id, { activeSectionId: 'stale' }, { expectedRevision: 1 })
      ).rejects.toBeInstanceOf(ProjectRevisionConflictError);
      const navigated = await store.patchProject(
        userId,
        id,
        { activeSectionId: 'section-1', state: 'READING', updatedAt: createdAt },
        { expectedRevision: 1, rebaseMode: PROJECT_PATCH_REBASE_MODE.navigation }
      );
      expect(navigated).toEqual({ ...renamed, revision: 3 });
      await expect(store.loadProjectWithRevision(userId, id)).resolves.toMatchObject({
        revision: 3,
        snapshot: { activeSectionId: 'section-1', state: 'READING', updatedAt },
      });
      const cleared = await store.patchProject(userId, id, { activeSectionId: null, updatedAt });
      expect(cleared.revision).toBe(4);
      const loaded = await store.loadProjectWithRevision(userId, id);
      expect(loaded).toMatchObject({
        revision: 4,
        snapshot: {
          title: 'Nuovo titolo',
          learningPlan: hasPlan ? { ...projectSnapshot.learningPlan, title: 'Nuovo titolo' } : null,
          activeSectionId: null,
          updatedAt,
          documentIndex,
        },
      });
      await expect(store.exportProject(userId, id)).resolves.toEqual(loaded?.snapshot);
      const [row] = await sql`
        select document_index, snapshot -> 'learningPlan' as learning_plan
        from public.project_snapshots where user_id = ${userId} and id = ${id}
      `;
      expect(row.document_index).toEqual(documentIndex);
      expect(row.learning_plan).toEqual(loaded?.snapshot.learningPlan);
    } finally {
      await store.deleteProject(userId, id);
    }
  });

  beforeAll(async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    await sql`
      insert into auth.users (id, aud, role, created_at, updated_at)
      values (${userId}, 'authenticated', 'authenticated', now(), now())
    `;
    await sql`
      insert into public.projects
        (user_id, id, meta, updated_at, last_opened_at, revision)
      values
        (${userId}, ${projectId}, ${sql.json(projectMeta)}, ${createdAt}, ${createdAt}, 1)
    `;
    await sql`
      insert into public.project_snapshots
        (user_id, id, snapshot, document_index, updated_at)
      values
        (
          ${userId},
          ${projectId},
          ${sql.json(projectSnapshot)},
          ${sql.json({ pages: [{ pageNumber: 1 }] })},
          ${createdAt}
        )
    `;
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from auth.users where id = ${userId}`;
    await sql.end();
  });

  test('annotation saves rebase playback preparation under the lock and preserve the winning concurrent note', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const stores = [
      new PostgresProjectStore(undefined, sql),
      new PostgresProjectStore(undefined, sql),
    ];
    const id = `annotation-concurrency-${randomUUID()}`;
    const lesson = { id: 'lesson-a', kind: 'lesson', content: 'First sentence.' };
    const saved = await stores[0].saveProject(userId, {
      ...projectSnapshot,
      id,
      source: null,
      sourceKind: 'learn-mode',
      isLearnMode: true,
      learningPlan: { title: 'Annotations', sections: [lesson] },
    });
    const baseline = (await stores[0].loadProject(userId, id))?.learningPlan?.sections?.[0];
    if (!baseline) throw new Error('Saved annotation baseline is required.');
    const options = {
      expectedRevision: saved.meta.revision,
      rebaseMode: PROJECT_PATCH_REBASE_MODE.annotations,
      expectedAnnotationState: buildProjectAnnotationWriteState(baseline),
    };
    const prepared = preparedPlayback(lesson);
    const playback = {
      ...prepared,
      blocks: prepared.blocks.map(block => ({ ...block, audio: [] })),
    };
    await sql.begin(transaction =>
      patchProjectInTransaction(transaction, {
        projectId: id,
        userId,
        updatedAt: createdAt,
        playbackWrite: true,
        buildPatch: () => ({ section: { sectionId: lesson.id, playback } }),
      })
    );
    const writes = await Promise.allSettled(
      stores.map((store, index) =>
        store.patchProject(
          userId,
          id,
          {
            section: {
              sectionId: lesson.id,
              annotations: [
                { id: `note-${index}`, note: `Note ${index}`, createdAt, updatedAt: createdAt },
              ],
            },
          },
          options
        )
      )
    );
    expect(writes.filter(write => write.status === 'fulfilled')).toHaveLength(1);
    const rejected = writes.find(write => write.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason).toBeInstanceOf(
      ProjectRevisionConflictError
    );
    const persisted = await stores[0].loadProjectWithRevision(userId, id);
    expect(persisted?.revision).toBe(3);
    expect(persisted?.snapshot.learningPlan?.sections?.[0]).toMatchObject({
      playback: { lessonKey: playback.lessonKey },
      annotations: [expect.objectContaining({ id: expect.stringMatching(/^note-/) })],
    });
    await expect(
      stores[0].patchProject(
        randomUUID(),
        id,
        { section: { sectionId: lesson.id, annotations: [] } },
        options
      )
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
  });

  test('quiz writes preserve concurrent content and reject replaced lessons and other tenants', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const store = new PostgresProjectStore(undefined, sql);
    const id = `quiz-concurrency-${randomUUID()}`;
    const saved = await store.saveProject(userId, {
      ...projectSnapshot,
      id,
      source: null,
      sourceKind: 'learn-mode',
      isLearnMode: true,
      learningPlan: {
        title: 'Quiz',
        sections: [
          {
            id: 'lesson-a',
            content: 'A',
            quiz: [{ question: 'First?', options: ['A', 'B'], correctIndex: 0 }],
          },
          { id: 'lesson-b', content: 'B' },
        ],
      },
    });
    const staleRevision = saved.meta.revision;
    const quizState = { answers: [1], isSubmitted: true };
    const options = {
      expectedRevision: staleRevision,
      rebaseMode: PROJECT_PATCH_REBASE_MODE.quiz,
      expectedLessonGenerationRunId: null,
      expectedQuizState: null,
    };
    await sql.begin(transaction =>
      patchProjectInTransaction(transaction, {
        projectId: id,
        userId,
        updatedAt: createdAt,
        buildPatch: () => ({
          section: { sectionId: 'lesson-b', content: 'Generated B', lastGenerationRunId: 'b-run' },
        }),
      })
    );
    await store.patchProject(
      userId,
      id,
      { section: { sectionId: 'lesson-a', quizState } },
      options
    );
    const current = await store.loadProject(userId, id);
    expect(current?.learningPlan?.sections).toMatchObject([
      { id: 'lesson-a', quizState },
      { id: 'lesson-b', content: 'Generated B' },
    ]);
    await expect(
      store.patchProject(
        randomUUID(),
        id,
        { section: { sectionId: 'lesson-a', quizState } },
        options
      )
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
    await store.patchProject(userId, id, {
      section: { sectionId: 'lesson-a', lastGenerationRunId: 'a-run', quizState: null },
    });
    await expect(
      store.patchProject(userId, id, { section: { sectionId: 'lesson-a', quizState } }, options)
    ).rejects.toBeInstanceOf(ProjectRevisionConflictError);
    expect(
      (await store.loadProject(userId, id))?.learningPlan?.sections?.[0]?.quizState
    ).toBeUndefined();
  });

  test('serializes two database sessions answering the same quiz without losing the winning answer', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const sessions = [
      new PostgresProjectStore(undefined, sql),
      new PostgresProjectStore(undefined, sql),
    ];
    const id = `quiz-race-${randomUUID()}`;
    await sessions[0].saveProject(userId, {
      ...projectSnapshot,
      id,
      source: null,
      sourceKind: 'learn-mode',
      isLearnMode: true,
      learningPlan: {
        title: 'Quiz',
        sections: [
          {
            id: 'lesson-a',
            content: 'A',
            quiz: [
              { question: 'First?', options: ['A', 'B'], correctIndex: 0 },
              { question: 'Second?', options: ['A', 'B'], correctIndex: 1 },
            ],
          },
        ],
      },
    });
    const loaded = await Promise.all(
      sessions.map(session => session.loadProjectWithRevision(userId, id))
    );
    const answers = [
      [0, -1],
      [-1, 1],
    ];
    const writes = await Promise.allSettled(
      sessions.map((session, index) =>
        session.patchProject(
          userId,
          id,
          {
            section: {
              sectionId: 'lesson-a',
              quizState: { answers: answers[index], isSubmitted: false },
            },
          },
          {
            expectedRevision: loaded[index]?.revision,
            rebaseMode: PROJECT_PATCH_REBASE_MODE.quiz,
            expectedLessonGenerationRunId: null,
            expectedQuizState: null,
          }
        )
      )
    );
    expect(writes.filter(write => write.status === 'fulfilled')).toHaveLength(1);
    const rejected = writes.find(write => write.status === 'rejected');
    expect(rejected?.reason).toBeInstanceOf(ProjectRevisionConflictError);
    const winner = writes.findIndex(write => write.status === 'fulfilled');
    expect(
      (await sessions[0].loadProject(userId, id))?.learningPlan?.sections?.[0]?.quizState?.answers
    ).toEqual(answers[winner]);
  });

  test('commits the project patch and revision in the caller transaction', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const updatedAt = '2026-07-29T12:00:00.000Z';

    const result = await sql.begin(transaction =>
      patchProjectInTransaction(transaction, {
        buildPatch: ({ revision, snapshot }) => {
          expect(revision).toBe(1);
          expect(snapshot.documentIndex).toEqual({ pages: [{ pageNumber: 1 }] });
          return { title: 'Titolo aggiornato' };
        },
        projectId,
        updatedAt,
        userId,
      })
    );

    expect(result.meta).toMatchObject({
      isFavorite: true,
      revision: 2,
      title: 'Titolo aggiornato',
      updatedAt,
    });
    const rows = await sql<
      Array<{
        document_index: unknown;
        meta: SavedProjectMeta;
        revision: string;
        snapshot: unknown;
      }>
    >`
      select project.meta, project.revision, snapshot.snapshot, snapshot.document_index
      from public.projects project
      join public.project_snapshots snapshot
        on snapshot.user_id = project.user_id and snapshot.id = project.id
      where project.user_id = ${userId} and project.id = ${projectId}
    `;
    expect(Number(rows[0]?.revision)).toBe(2);
    expect(rows[0]?.meta).toMatchObject({ isFavorite: true, title: 'Titolo aggiornato' });
    expect(rows[0]?.snapshot).toMatchObject({ title: 'Titolo aggiornato', updatedAt });
    expect(rows[0]?.document_index).toEqual({ pages: [{ pageNumber: 1 }] });
  });

  test('rolls back every write when locked-snapshot validation fails', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const validationFailure = new Error('stale lesson result');

    await expect(
      sql.begin(transaction =>
        patchProjectInTransaction(transaction, {
          buildPatch: () => {
            throw validationFailure;
          },
          projectId,
          updatedAt: '2026-07-29T13:00:00.000Z',
          userId,
        })
      )
    ).rejects.toBe(validationFailure);
    const rows = await sql<Array<{ revision: string; title: string }>>`
      select revision, meta ->> 'title' as title
      from public.projects
      where user_id = ${userId} and id = ${projectId}
    `;
    expect(rows[0]).toEqual({ revision: '2', title: 'Titolo aggiornato' });
  });

  test('keeps every sibling order complete during concurrent project moves', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const projectIds = [
      `library-order-a-${randomUUID()}`,
      `library-order-b-${randomUUID()}`,
      `library-order-c-${randomUUID()}`,
    ];
    for (const [index, siblingProjectId] of projectIds.entries()) {
      const siblingMeta = {
        ...projectMeta,
        id: siblingProjectId,
        title: `Corso ${index + 1}`,
      };
      const siblingSnapshot = {
        ...projectSnapshot,
        id: siblingProjectId,
        title: siblingMeta.title,
      };
      await sql`
        insert into public.projects
          (user_id, id, meta, updated_at, last_opened_at, revision)
        values
          (${userId}, ${siblingProjectId}, ${sql.json(siblingMeta)}, ${createdAt}, ${createdAt}, 1)
      `;
      await sql`
        insert into public.project_snapshots
          (user_id, id, snapshot, updated_at)
        values
          (${userId}, ${siblingProjectId}, ${sql.json(siblingSnapshot)}, ${createdAt})
      `;
    }
    const store = new PostgresProjectStore(undefined, sql);
    const folder = await store.createFolder(userId, { name: 'Concorrenza' });
    await store.moveProjects(userId, projectIds, folder.id, 0);

    const results = await Promise.allSettled([
      store.moveProjects(userId, [projectIds[0]], folder.id, 3),
      store.moveProjects(userId, [projectIds[2]], folder.id, 0),
    ]);

    expect(results.every(result => result.status === 'fulfilled')).toBe(true);
    const rows = await sql<Array<{ order_index: number; placement: { order: number } }>>`
      select order_index, placement
      from public.library_placements
      where user_id = ${userId} and folder_id = ${folder.id} and project_id in ${sql(projectIds)}
      order by order_index, project_id
    `;
    expect(rows).toHaveLength(projectIds.length);
    expect(rows.map(row => row.order_index)).toEqual([
      SIBLING_ORDER_STEP,
      SIBLING_ORDER_STEP * 2,
      SIBLING_ORDER_STEP * 3,
    ]);
    expect(rows.every(row => row.placement.order === row.order_index)).toBe(true);
  });

  test('rejects a move when its observed source parent becomes stale', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const staleProjectId = `library-order-stale-source-${randomUUID()}`;
    const staleMeta = { ...projectMeta, id: staleProjectId, title: 'Sorgente stale' };
    const staleSnapshot = { ...projectSnapshot, id: staleProjectId, title: staleMeta.title };
    await sql`
      insert into public.projects
        (user_id, id, meta, updated_at, last_opened_at, revision)
      values
        (${userId}, ${staleProjectId}, ${sql.json(staleMeta)}, ${createdAt}, ${createdAt}, 1)
    `;
    await sql`
      insert into public.project_snapshots
        (user_id, id, snapshot, updated_at)
      values
        (${userId}, ${staleProjectId}, ${sql.json(staleSnapshot)}, ${createdAt})
    `;

    const store = new PostgresProjectStore(undefined, sql);
    const originalSource = await store.createFolder(userId, { name: 'Sorgente osservata' });
    const destination = await store.createFolder(userId, { name: 'Destinazione stale' });
    const currentSource = await store.createFolder(userId, { name: 'Sorgente corrente' });
    await store.moveProjects(userId, [staleProjectId], originalSource.id, 0);

    const destinationRead = createDeferred();
    const continueStaleMove = createDeferred();
    const delayedSql = Object.assign(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const result = sql(strings, ...values);
        const statement = strings.join('?');
        if (
          statement.includes('from public.library_folders') &&
          statement.includes('limit 1') &&
          values.includes(destination.id)
        ) {
          return result.then(async rows => {
            destinationRead.resolve();
            await continueStaleMove.promise;
            return rows;
          });
        }
        return result;
      },
      {
        begin: sql.begin.bind(sql),
        json: sql.json.bind(sql),
      }
    ) as typeof sql;
    const delayedStore = new PostgresProjectStore(undefined, delayedSql);
    const staleMove = delayedStore.moveProjects(userId, [staleProjectId], destination.id, 0);

    await destinationRead.promise;
    try {
      await store.moveProjects(userId, [staleProjectId], currentSource.id, 0);
    } finally {
      continueStaleMove.resolve();
    }

    await expect(staleMove).rejects.toBeInstanceOf(LibrarySiblingSetChangedError);
    const placement = (await store.listPlacements(userId)).find(
      candidate => candidate.projectId === staleProjectId
    );
    expect(placement?.folderId).toBe(currentSource.id);
  });

  test('serializes a project added while its destination siblings are being reordered', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const existingProjectIds = [
      `library-order-blocked-${randomUUID()}`,
      `library-order-existing-${randomUUID()}`,
    ];
    const addedProjectId = `library-order-added-${randomUUID()}`;
    for (const [index, siblingProjectId] of [...existingProjectIds, addedProjectId].entries()) {
      const siblingMeta = {
        ...projectMeta,
        id: siblingProjectId,
        title: `Inserimento concorrente ${index + 1}`,
      };
      const siblingSnapshot = {
        ...projectSnapshot,
        id: siblingProjectId,
        title: siblingMeta.title,
      };
      await sql`
        insert into public.projects
          (user_id, id, meta, updated_at, last_opened_at, revision)
        values
          (${userId}, ${siblingProjectId}, ${sql.json(siblingMeta)}, ${createdAt}, ${createdAt}, 1)
      `;
      await sql`
        insert into public.project_snapshots
          (user_id, id, snapshot, updated_at)
        values
          (${userId}, ${siblingProjectId}, ${sql.json(siblingSnapshot)}, ${createdAt})
      `;
    }

    const store = new PostgresProjectStore(undefined, sql);
    await store.listPlacements(userId);
    const folder = await store.createFolder(userId, { name: 'Inserimento concorrente' });
    await store.moveProjects(userId, existingProjectIds, folder.id, 0);

    const identifierSuffix = randomUUID().replaceAll('-', '_');
    const functionName = `test_block_library_reorder_${identifierSuffix}`;
    const triggerName = `test_block_library_reorder_${identifierSuffix}`;
    const blockerLockKey = 'library-order-concurrent-addition-test';
    const siblingLockKey = JSON.stringify(['library-sibling-order', userId, folder.id]);
    await sql`
      create function ${sql(functionName)}()
      returns trigger
      language plpgsql
      as $function$
      begin
        if new.project_id like 'library-order-blocked-%' then
          perform pg_advisory_xact_lock(
            hashtextextended('library-order-concurrent-addition-test', 0)
          );
        end if;
        return new;
      end;
      $function$
    `;
    await sql`
      create trigger ${sql(triggerName)}
      before update on public.library_placements
      for each row execute function ${sql(functionName)}()
    `;

    const blocker = await sql.reserve();
    let blockerLocked = false;
    let reorderPromise: Promise<LibraryPlacement[]> | undefined;
    let additionPromise: Promise<LibraryPlacement[]> | undefined;
    const readAdvisoryWaiterCount = async (lockKey: string) => {
      const rows = await blocker<Array<{ waiter_count: number | string }>>`
        with target_lock as (
          select hashtextextended(${lockKey}, 0) as lock_id
        )
        select count(*) as waiter_count
        from pg_locks advisory_lock
        cross join target_lock
        where advisory_lock.locktype = 'advisory'
          and advisory_lock.database = (select oid from pg_database where datname = current_database())
          and advisory_lock.classid::bigint = (
            (target_lock.lock_id >> 32) & ${ADVISORY_LOCK_HALF_MASK}::bigint
          )
          and advisory_lock.objid::bigint = (
            target_lock.lock_id & ${ADVISORY_LOCK_HALF_MASK}::bigint
          )
          and advisory_lock.objsubid = 1
          and not advisory_lock.granted
      `;
      return Number(rows[0]?.waiter_count ?? 0);
    };
    const waitForAdvisoryWaiter = async (
      lockKey: string,
      operation: Promise<LibraryPlacement[]>
    ) => {
      let cancelled = false;
      const pollForWaiter = async () => {
        while (!cancelled && (await readAdvisoryWaiterCount(lockKey)) === 0) {
          // Each database query yields to the operation and the suite-level timeout policy.
        }
      };
      const waiter = pollForWaiter();
      try {
        await Promise.race([
          waiter,
          operation.then(
            () => {
              throw new Error('Library operation completed before reaching the expected lock.');
            },
            error => {
              throw error;
            }
          ),
        ]);
      } finally {
        cancelled = true;
        await waiter;
      }
    };

    try {
      await blocker`
        select pg_advisory_lock(hashtextextended(${blockerLockKey}, 0))
      `;
      blockerLocked = true;
      reorderPromise = store.moveProjects(userId, [existingProjectIds[0]], folder.id, 2);
      await waitForAdvisoryWaiter(blockerLockKey, reorderPromise);

      additionPromise = store.moveProjects(userId, [addedProjectId], folder.id, 1);
      await waitForAdvisoryWaiter(siblingLockKey, additionPromise);

      await blocker`
        select pg_advisory_unlock(hashtextextended(${blockerLockKey}, 0))
      `;
      blockerLocked = false;
      await Promise.all([reorderPromise, additionPromise]);
    } finally {
      if (blockerLocked) {
        await blocker`
          select pg_advisory_unlock(hashtextextended(${blockerLockKey}, 0))
        `;
      }
      await Promise.allSettled([reorderPromise, additionPromise].filter(Boolean));
      blocker.release();
      await sql`drop trigger if exists ${sql(triggerName)} on public.library_placements`;
      await sql`drop function if exists ${sql(functionName)}()`;
    }

    const rows = await sql<Array<{ order_index: number; placement: { order: number } }>>`
      select order_index, placement
      from public.library_placements
      where user_id = ${userId}
        and folder_id = ${folder.id}
        and project_id in ${sql([...existingProjectIds, addedProjectId])}
      order by order_index, project_id
    `;
    expect(rows).toHaveLength(3);
    expect(rows.map(row => row.order_index)).toEqual([
      SIBLING_ORDER_STEP,
      SIBLING_ORDER_STEP * 2,
      SIBLING_ORDER_STEP * 3,
    ]);
    expect(rows.every(row => row.placement.order === row.order_index)).toBe(true);
  });

  test('rolls back the complete sibling order when one row update fails', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const projectIds = [
      `library-order-safe-${randomUUID()}`,
      `library-order-failure-${randomUUID()}`,
    ];
    for (const [index, siblingProjectId] of projectIds.entries()) {
      const siblingMeta = {
        ...projectMeta,
        id: siblingProjectId,
        title: `Rollback ${index + 1}`,
      };
      const siblingSnapshot = {
        ...projectSnapshot,
        id: siblingProjectId,
        title: siblingMeta.title,
      };
      await sql`
        insert into public.projects
          (user_id, id, meta, updated_at, last_opened_at, revision)
        values
          (${userId}, ${siblingProjectId}, ${sql.json(siblingMeta)}, ${createdAt}, ${createdAt}, 1)
      `;
      await sql`
        insert into public.project_snapshots
          (user_id, id, snapshot, updated_at)
        values
          (${userId}, ${siblingProjectId}, ${sql.json(siblingSnapshot)}, ${createdAt})
      `;
    }

    const store = new PostgresProjectStore(undefined, sql);
    const folder = await store.createFolder(userId, { name: 'Rollback' });
    await store.createFolder(userId, { name: 'Cartella figlia', parentFolderId: folder.id });
    await store.moveProjects(userId, projectIds, folder.id, 0);
    const readSiblingState = () => sql`
      select 'folder' as kind, id, parent_folder_id as parent_id, order_index, folder as value
      from public.library_folders
      where user_id = ${userId} and parent_folder_id = ${folder.id}
      union all
      select 'project' as kind, project_id as id, folder_id as parent_id, order_index, placement as value
      from public.library_placements
      where user_id = ${userId} and folder_id = ${folder.id}
      order by kind, id
    `;
    const stateBeforeFailure = await readSiblingState();
    const identifierSuffix = randomUUID().replaceAll('-', '_');
    const functionName = `test_reject_library_reorder_${identifierSuffix}`;
    const triggerName = `test_reject_library_reorder_${identifierSuffix}`;

    await sql`
      create function ${sql(functionName)}()
      returns trigger
      language plpgsql
      as $function$
      begin
        if new.project_id like 'library-order-failure-%' then
          raise exception 'forced library reorder failure';
        end if;
        return new;
      end;
      $function$
    `;
    await sql`
      create trigger ${sql(triggerName)}
      before update on public.library_placements
      for each row execute function ${sql(functionName)}()
    `;

    try {
      await expect(store.moveProjects(userId, [projectIds[1]], folder.id, 0)).rejects.toThrow(
        'forced library reorder failure'
      );
    } finally {
      await sql`drop trigger if exists ${sql(triggerName)} on public.library_placements`;
      await sql`drop function if exists ${sql(functionName)}()`;
    }

    expect(await readSiblingState()).toEqual(stateBeforeFailure);
  });

  test('releases workflow locks instead of deadlocking with project deletion cascade', async () => {
    if (!sql) throw new Error('Workflow integration database is required.');
    const lockOrderProjectId = `workflow-lock-order-${randomUUID()}`;
    const runId = randomUUID();
    const nodeInstanceId = 'lock-order-step';
    const lockOrderMeta = { ...projectMeta, id: lockOrderProjectId };
    const lockOrderSnapshot = { ...projectSnapshot, id: lockOrderProjectId };
    await sql`
      insert into public.projects
        (user_id, id, meta, updated_at, last_opened_at, revision)
      values
        (
          ${userId},
          ${lockOrderProjectId},
          ${sql.json(lockOrderMeta)},
          ${createdAt},
          ${createdAt},
          1
        )
    `;
    await sql`
      insert into public.project_snapshots
        (user_id, id, snapshot, updated_at)
      values
        (${userId}, ${lockOrderProjectId}, ${sql.json(lockOrderSnapshot)}, ${createdAt})
    `;
    await sql`
      insert into public.workflow_runs
        (
          id,
          user_id,
          project_id,
          workflow_id,
          definition_hash,
          definition_hash_version,
          request_key,
          input,
          resolved_config,
          step_policies
        )
      values
        (
          ${runId},
          ${userId},
          ${lockOrderProjectId},
          'lock-order-workflow',
          ${'0'.repeat(64)},
          1,
          ${`lock-order-${runId}`},
          ${sql.json({})},
          ${sql.json({})},
          ${sql.json({})}
        )
    `;
    await sql`
      insert into public.workflow_node_runs
        (run_id, node_instance_id, node_definition_id, kind, input, max_attempts, timeout_ms)
      values
        (${runId}, ${nodeInstanceId}, 'lock-order-step', 'step', ${sql.json({})}, 1, 1)
    `;

    const workflowRowsLocked = createDeferred();
    const projectRowLocked = createDeferred();
    const attemptProjectPatch = createDeferred();
    const checkpointTransaction = sql.begin(async transaction => {
      await transaction`
        select node_instance_id
        from public.workflow_node_runs
        where run_id = ${runId} and node_instance_id = ${nodeInstanceId}
        for update
      `;
      await transaction`
        select id
        from public.workflow_runs
        where id = ${runId}
        for update
      `;
      workflowRowsLocked.resolve();
      await attemptProjectPatch.promise;
      return patchProjectInTransaction(transaction, {
        buildPatch: () => ({ title: 'Titolo durante checkpoint' }),
        projectId: lockOrderProjectId,
        updatedAt: '2026-07-29T15:00:00.000Z',
        userId,
      });
    });
    const checkpointError = checkpointTransaction.then(
      () => undefined,
      error => error as unknown
    );

    await workflowRowsLocked.promise;
    const deleteTransaction = sql.begin(async transaction => {
      await transaction`
        select id
        from public.projects
        where user_id = ${userId} and id = ${lockOrderProjectId}
        for update
      `;
      projectRowLocked.resolve();
      await transaction`
        delete from public.projects
        where user_id = ${userId} and id = ${lockOrderProjectId}
      `;
    });
    const deleteError = deleteTransaction.then(
      () => undefined,
      error => error as unknown
    );

    await projectRowLocked.promise;
    attemptProjectPatch.resolve();

    expect(await checkpointError).toMatchObject({ code: '55P03' });
    expect(await deleteError).toBeUndefined();
    expect(
      await sql`
        select id
        from public.projects
        where user_id = ${userId} and id = ${lockOrderProjectId}
      `
    ).toHaveLength(0);
  });
});
