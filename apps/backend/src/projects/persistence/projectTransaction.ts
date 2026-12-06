import {
  PROJECT_PATCH_REBASE_MODE,
  type ProjectWriteOptions,
} from '@shared/project/projectContract';
import { measureRequestPhase } from '../../utils/requestObservability.js';
import { buildProjectMeta } from './projectMeta.js';
import { applyProjectPatch, isNavigationProjectPatch } from './projectPatch.js';
import {
  mergeProjectMetaRow,
  mergeProjectSnapshotRow,
  type StoredProjectMetaRow,
} from './projectPersistence.js';
import { ProjectRevisionConflictError } from './projectRevision.js';
import { commitProjectRevision, type ProjectWriteSql } from './projectRevisionWrite.js';
import type {
  ProjectPatch,
  ProjectSaveResult,
  ProjectSnapshot,
  SavedProjectMeta,
} from './types.js';

type TransactionProjectPatch = Omit<ProjectPatch, 'updatedAt'>;

interface LockedProjectRow {
  incarnation_id: string;
  document_index: unknown;
  meta: SavedProjectMeta;
  revision: number | string;
  snapshot: Omit<ProjectSnapshot, 'documentIndex'>;
}

export interface LockedProjectSnapshot {
  incarnationId: string;
  revision: number;
  snapshot: ProjectSnapshot;
}

export interface TransactionalProjectPatchInput {
  beforeRevisionWrite?: (snapshot: ProjectSnapshot) => Promise<void>;
  playbackWrite?: boolean;
  buildPatch: (project: LockedProjectSnapshot) => TransactionProjectPatch | null;
  observe?: <Result>(
    phase: 'load' | 'patch' | 'write',
    operation: () => Promise<Result>
  ) => Promise<Result>;
  projectId: string;
  updatedAt: string;
  userId: string;
  waitForProjectLock?: boolean;
}

export interface TransactionalProjectSaveResult extends ProjectSaveResult {
  projectChanged: boolean;
}

export class ProjectTransactionTargetNotFoundError extends Error {
  constructor(projectId: string) {
    super(`Progetto ${projectId} non trovato per aggiornamento transazionale.`);
    this.name = 'ProjectTransactionTargetNotFoundError';
  }
}

type ProjectFieldPatch = { activeSectionId: string | null; state?: string } | { title: string };

export const selectProjectFieldPatch = (
  patch: ProjectPatch,
  { rebaseMode }: ProjectWriteOptions
): ProjectFieldPatch | undefined => {
  if (
    (rebaseMode === undefined || rebaseMode === PROJECT_PATCH_REBASE_MODE.navigation) &&
    patch.activeSectionId !== undefined &&
    isNavigationProjectPatch(patch) &&
    (patch.state === undefined || patch.state.trim())
  ) {
    return {
      activeSectionId: patch.activeSectionId,
      ...(patch.state !== undefined && { state: patch.state.trim() }),
    };
  }
  const title = patch.title?.trim();
  if (
    rebaseMode === undefined &&
    title &&
    Object.entries(patch).every(
      ([key, value]) => key === 'title' || key === 'updatedAt' || value === undefined
    )
  ) {
    return { title };
  }
};

/** Changes project fields under the same row locks as a full revision write. */
export const patchProjectFieldsInTransaction = async (
  sql: ProjectWriteSql,
  {
    expectedRevision,
    patch,
    projectId,
    rebaseMode,
    updatedAt,
    userId,
  }: Pick<ProjectWriteOptions, 'expectedRevision' | 'rebaseMode'> &
    Pick<TransactionalProjectPatchInput, 'projectId' | 'updatedAt' | 'userId'> & {
      patch: ProjectFieldPatch;
    }
): Promise<SavedProjectMeta> => {
  const rebase = rebaseMode === PROJECT_PATCH_REBASE_MODE.navigation;
  const [locked] = await measureRequestPhase(
    'query',
    () => sql<{ revision: number | string; snapshot_updated_at: string | null }[]>`
    select project.revision,
      case when ${rebase}::boolean then project_snapshot.snapshot ->> 'updatedAt' end
        as snapshot_updated_at
    from public.projects project
    join public.project_snapshots project_snapshot
      on project_snapshot.user_id = project.user_id and project_snapshot.id = project.id
    where project.user_id = ${userId} and project.id = ${projectId}
    for update of project, project_snapshot
  `
  );
  if (!locked) throw new ProjectTransactionTargetNotFoundError(projectId);
  const currentRevision = Number(locked.revision);
  if (!rebase && expectedRevision !== undefined && expectedRevision !== currentRevision) {
    throw new ProjectRevisionConflictError({ expectedRevision, currentRevision });
  }
  const effectiveUpdatedAt =
    rebase &&
    locked.snapshot_updated_at &&
    Date.parse(locked.snapshot_updated_at) > Date.parse(updatedAt)
      ? locked.snapshot_updated_at
      : updatedAt;
  const [saved] = await measureRequestPhase(
    'query',
    () => sql<StoredProjectMetaRow[]>`
    with patch as (
      select ${sql.json({ ...patch, updatedAt: effectiveUpdatedAt })}::jsonb as fields
    ), snapshot_write as (
      update public.project_snapshots
      set snapshot = case
        when patch.fields ? 'title' and jsonb_typeof(snapshot -> 'learningPlan') = 'object'
          then jsonb_set(snapshot || patch.fields, '{learningPlan,title}', patch.fields -> 'title')
        when patch.fields ? 'activeSectionId'
          then jsonb_set(
            jsonb_set(snapshot, '{activeSectionId}', patch.fields -> 'activeSectionId'),
            '{updatedAt}', patch.fields -> 'updatedAt'
          ) || (patch.fields - 'activeSectionId' - 'updatedAt')
        else snapshot || patch.fields
      end,
      updated_at = (patch.fields ->> 'updatedAt')::timestamptz,
      server_updated_at = now()
      from patch
      where user_id = ${userId} and id = ${projectId}
      returning 1
    )
    update public.projects
    set meta = meta || (patch.fields - 'activeSectionId' - 'state'),
        updated_at = (patch.fields ->> 'updatedAt')::timestamptz,
        server_updated_at = now(),
        revision = revision + 1
    from patch, snapshot_write
    where user_id = ${userId} and id = ${projectId}
    returning meta, revision
  `
  );
  return mergeProjectMetaRow(saved);
};

const lockProjectInTransaction = async (
  transaction: ProjectWriteSql,
  input: Pick<TransactionalProjectPatchInput, 'projectId' | 'userId' | 'waitForProjectLock'>
): Promise<{
  currentRevision: number;
  currentSnapshot: ProjectSnapshot;
  row: LockedProjectRow;
}> => {
  const rows = input.waitForProjectLock
    ? await measureRequestPhase(
        'query',
        () => transaction<LockedProjectRow[]>`
      select
        project.incarnation_id,
        project.meta,
        project.revision,
        project_snapshot.snapshot,
        project_snapshot.document_index
      from public.projects project
      join public.project_snapshots project_snapshot
        on project_snapshot.user_id = project.user_id and project_snapshot.id = project.id
      where project.user_id = ${input.userId} and project.id = ${input.projectId}
      for update of project, project_snapshot
    `
      )
    : await measureRequestPhase(
        'query',
        () => transaction<LockedProjectRow[]>`
      select
        project.incarnation_id,
        project.meta,
        project.revision,
        project_snapshot.snapshot,
        project_snapshot.document_index
      from public.projects project
      join public.project_snapshots project_snapshot
        on project_snapshot.user_id = project.user_id and project_snapshot.id = project.id
      where project.user_id = ${input.userId} and project.id = ${input.projectId}
      for update of project, project_snapshot nowait
    `
      );
  const row = rows[0];
  if (!row) throw new ProjectTransactionTargetNotFoundError(input.projectId);
  return {
    currentRevision: Number(row.revision),
    currentSnapshot: mergeProjectSnapshotRow(row),
    row,
  };
};

export interface PlannedProjectRevision {
  meta: SavedProjectMeta;
  snapshot: ProjectSnapshot;
}

/**
 * Computes the next project revision from a locked project, or null when the patch
 * builder declines. Pure, so the Postgres transaction and test adapters share the
 * same timestamp, patch and metadata rules.
 */
export const planProjectPatch = (
  locked: LockedProjectSnapshot & { meta: SavedProjectMeta },
  { buildPatch, updatedAt }: Pick<TransactionalProjectPatchInput, 'buildPatch' | 'updatedAt'>
): PlannedProjectRevision | null => {
  const patch = buildPatch({
    incarnationId: locked.incarnationId,
    revision: locked.revision,
    snapshot: locked.snapshot,
  });
  if (patch === null) return null;
  const effectiveUpdatedAt =
    Date.parse(locked.snapshot.updatedAt) > Date.parse(updatedAt)
      ? locked.snapshot.updatedAt
      : updatedAt;
  const snapshot = applyProjectPatch(locked.snapshot, patch, effectiveUpdatedAt);
  return {
    meta: buildProjectMeta(snapshot, { ...locked.meta, revision: locked.revision }),
    snapshot,
  };
};

/**
 * Applies a project patch while the workflow checkpoint transaction owns the
 * project row lock. The callback performs only synchronous validation and
 * transformation. Transactional preparation may run before saving a planned revision.
 */
export const patchProjectInTransaction = async (
  transaction: ProjectWriteSql,
  input: TransactionalProjectPatchInput
): Promise<TransactionalProjectSaveResult> => {
  // Checkpoints already hold workflow rows; waiting behind project deletion would
  // invert the cascade lock order and deadlock both transactions.
  const observe = input.observe ?? ((_phase, operation) => operation());
  const { currentRevision, currentSnapshot, row } = await observe('load', () =>
    lockProjectInTransaction(transaction, input)
  );
  const planned = await observe('patch', async () =>
    planProjectPatch(
      {
        incarnationId: row.incarnation_id,
        meta: row.meta,
        revision: currentRevision,
        snapshot: currentSnapshot,
      },
      input
    )
  );
  if (!planned) {
    return {
      projectChanged: false,
      meta: { ...row.meta, revision: currentRevision },
      snapshot: currentSnapshot,
    };
  }
  await input.beforeRevisionWrite?.(planned.snapshot);
  const meta = await observe('write', () =>
    commitProjectRevision(transaction, {
      playbackWrite: input.playbackWrite,
      expectedRevision: currentRevision,
      isNewProject: false,
      meta: planned.meta,
      projectId: input.projectId,
      readPreviousSnapshot: async () => currentSnapshot,
      snapshot: planned.snapshot,
      userId: input.userId,
    })
  );
  return { projectChanged: true, meta, snapshot: planned.snapshot };
};
