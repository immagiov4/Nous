import type { ReservedSql, Sql, TransactionSql } from 'postgres';
import { measureRequestPhase } from '../../utils/requestObservability.js';
import { releaseAdvisoryLockSession } from '../persistence/projectAdvisoryLockSession.js';
import { ProjectSourceStorageError, SupabaseProjectSourceStorage } from './projectSourceStorage.js';

export const getProjectSourceLockKey = (objectPath: string): string => {
  const entrySegmentIndex = objectPath.indexOf('/entries/');
  if (entrySegmentIndex >= 0) return objectPath.slice(0, entrySegmentIndex);
  const originalSuffix = '/original';
  return objectPath.endsWith(originalSuffix)
    ? objectPath.slice(0, -originalSuffix.length)
    : objectPath;
};

export const queueProjectSourceDeletions = async (
  sql: ReservedSql | TransactionSql,
  paths: readonly string[]
): Promise<void> => {
  if (paths.length === 0) return;
  // Removal and requeue commit together. Fence any cleaner that saw the old reference.
  await measureRequestPhase(
    'query',
    () => sql`
    insert into public.project_source_deletions (object_path, created_at)
    select distinct queued.object_path, now()
    from jsonb_to_recordset(${sql.json(paths.map(object_path => ({ object_path })))})
      as queued(object_path text)
    order by queued.object_path
    on conflict (object_path) do update
    set cleanup_worker_id = null,
        cleanup_lease_expires_at = null,
        cleanup_fencing_token = project_source_deletions.cleanup_fencing_token + 1
  `
  );
};

interface SourceDeletionClaim {
  cleanup_fencing_token: string;
  object_path: string;
}

export class PostgresProjectSourceDeletionQueue {
  constructor(
    private readonly sql: Sql,
    private storage?: Pick<SupabaseProjectSourceStorage, 'delete'>
  ) {}

  async cleanupNext({
    leaseMs,
    objectPaths,
    workerId,
  }: {
    leaseMs: number;
    objectPaths?: readonly string[];
    workerId: string;
  }): Promise<boolean> {
    if (!workerId.trim() || !Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
      throw new Error('Source cleanup requires a worker ID and a positive integer lease.');
    }
    const filter =
      objectPaths === undefined
        ? this.sql`true`
        : this.sql`object_path = any(${this.sql.array([...objectPaths])}::text[])`;
    const [claim] = await this.sql<SourceDeletionClaim[]>`
      with candidate as (
        select object_path
        from public.project_source_deletions
        where (cleanup_lease_expires_at is null or cleanup_lease_expires_at <= clock_timestamp())
          and ${filter}
        order by attempt_count, created_at, object_path
        for update skip locked
        limit 1
      )
      update public.project_source_deletions deletion
      set attempt_count = attempt_count + 1,
          cleanup_worker_id = ${workerId},
          cleanup_lease_expires_at = clock_timestamp() + ${leaseMs} * interval '1 millisecond',
          cleanup_fencing_token = cleanup_fencing_token + 1
      from candidate
      where deletion.object_path = candidate.object_path
      returning deletion.object_path, deletion.cleanup_fencing_token::text
    `;
    if (!claim) return false;

    const path = claim.object_path;
    const sql = await this.sql.reserve();
    try {
      const [lock] = await sql<Array<{ acquired: boolean }>>`
        select pg_try_advisory_lock(hashtextextended(${getProjectSourceLockKey(path)}, 0)) as acquired
      `;
      if (!lock?.acquired) return true;

      const ownedClaim = sql`
        object_path = ${path}
        and cleanup_worker_id = ${workerId}
        and cleanup_fencing_token = ${claim.cleanup_fencing_token}::bigint
      `;
      const [current] = await sql<Array<{ referenced: boolean }>>`
        select (
          exists (select 1 from public.project_sources where object_path = ${path})
          or exists (select 1 from public.project_source_files where object_path = ${path})
          or exists (select 1 from public.project_source_entries where object_path = ${path})
        ) as referenced
        from public.project_source_deletions
        where ${ownedClaim} and cleanup_lease_expires_at > clock_timestamp()
      `;
      if (!current) return true;

      if (!current.referenced) {
        try {
          this.storage ??= new SupabaseProjectSourceStorage({
            serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
            supabaseUrl: process.env.SUPABASE_URL || '',
          });
          await this.storage.delete(path, AbortSignal.timeout(leaseMs));
        } catch (error) {
          if (!(error instanceof ProjectSourceStorageError) || error.status !== 404) {
            const diagnostic =
              error instanceof ProjectSourceStorageError
                ? { code: error.code, status: error.status }
                : { code: 'unknown' };
            await sql`
              update public.project_source_deletions
              set last_error = ${JSON.stringify(diagnostic)}
              where ${ownedClaim}
            `;
            // Keep the failed claim behind its lease deadline so later rows can run.
            return true;
          }
        }
      }

      await sql`delete from public.project_source_deletions where ${ownedClaim}`;
      return true;
    } finally {
      await releaseAdvisoryLockSession(sql);
    }
  }
}
