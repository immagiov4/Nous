import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PersistedValue } from '@shared/account/persistedValueSets';
import {
  buildOrderedSiblingItems,
  buildSiblingItemIdentity,
  collectFolderDescendantIds,
  insertMovedSiblingItems,
  resolveNextFolderOrder,
  resolveNextPlacementOrder,
  SIBLING_ORDER_STEP,
  type SiblingItem,
} from '@shared/project/libraryOrdering';
import {
  decodeProjectBackupArchive,
  PROJECT_BACKUP_MAX_ENTRIES,
  PROJECT_BACKUP_MAX_MANIFEST_BYTES,
  PROJECT_BACKUP_MAX_TOTAL_ATTACHMENT_BYTES,
} from '@shared/project/projectBackupArchive';
import { assertValidProjectArtifactScope } from '@shared/project/projectBackupAssets';
import { COURSE_SOURCE_UPLOAD_LIMITS } from '@shared/source/courseSourceUpload';
import type { SourceArchivePdfWarningReason } from '@shared/source/sourceArchiveWarnings';
import postgres from 'postgres';
import { createEntityId } from '../../utils/ids.js';
import { timestampIso } from '../../utils/time.js';
import { isRecord } from '../../utils/validation.js';
import { measureRequestPhase } from '../../workflows/diagnostics/requestObservability.js';
import { hasAcceptedDiagnosticSubmission } from '../../workflows/persistence/postgresDiagnosticSnapshotStore.js';
import {
  PostgresProjectAssetDeletionQueue,
  type ProjectAssetDeletionQueue,
} from '../assets/projectAssetDeletionQueue.js';
import {
  PostgresProjectAssetImporter,
  publishImportedProjectAssets,
} from '../assets/projectAssetImport.js';
import { resolveAvailableFolderName } from '../library/folderNames.js';
import { LibrarySiblingSetChangedError } from '../library/librarySiblingOrder.js';
import { restoreProjectDocumentText } from '../sources/projectDocumentText.js';
import { projectImportConfig } from '../sources/projectImportConfig.js';
import {
  attachProjectSource,
  attachProjectSources,
  buildProjectSourceEntryObjectPath,
  buildProjectSourceObjectPath,
  detachProjectSource,
  detachProjectSources,
  prepareProjectSource,
  prepareProjectSourceBytes,
  preserveStoredProjectSource,
  readEmbeddedProjectSource,
  readEmbeddedProjectSources,
  restoreStoredPreparedPdfText,
} from '../sources/projectSource.js';
import {
  type ProjectSourceDiskFile,
  ProjectSourceStorageError,
  SupabaseProjectSourceStorage,
} from '../sources/projectSourceStorage.js';
import {
  acquireSourceArchivePreparationAdmission,
  assertSourceArchiveCompressedSize,
  PROJECT_SOURCE_ARCHIVE_LIMITS,
  SourceArchiveUnusableError,
  streamSourceArchive,
} from '../sources/sourceArchive.js';
import type { SourcePreparationJobContext } from '../sources/sourcePreparationContext.js';
import { collectReleasedSourceMemory } from '../sources/sourcePreparationMemory.js';
import { buildProjectMeta, normalizeProjectSnapshot } from './projectMeta.js';
import { applyProjectPatch, assertRebasedProjectPatch } from './projectPatch.js';
import {
  mergeProjectMetaRow,
  mergeProjectSnapshotRow,
  type StoredProjectSnapshotRow,
  toPostgresJson,
} from './projectPersistence.js';
import { ProjectNotFoundError, ProjectRevisionConflictError } from './projectRevision.js';
import { commitProjectRevision, writeProjectMetaRevision } from './projectRevisionWrite.js';
import {
  ProjectTransactionTargetNotFoundError,
  patchProjectInTransaction,
} from './projectTransaction.js';
import type {
  LibraryExportSnapshot,
  LibraryFolder,
  LibraryPlacement,
  ProjectCoverFile,
  ProjectCoverWriteOptions,
  ProjectId,
  ProjectImportDiagnostic,
  ProjectImportDiagnosticInput,
  ProjectPatch,
  ProjectSaveOptions,
  ProjectSaveResult,
  ProjectSnapshot,
  ProjectSnapshotWithRevision,
  ProjectSourceArchiveIndex,
  ProjectSourceFile,
  ProjectSourceRef,
  ProjectStore,
  ProjectWriteOptions,
  SavedProjectMeta,
  StoredProjectSourceFile,
} from './types.js';

type PostgresSql = ReturnType<typeof postgres>;
type PostgresMutationSql = PostgresSql | postgres.TransactionSql;
type ProjectTransactionSql = postgres.ReservedSql | postgres.TransactionSql;
type LibraryItem = SiblingItem;

const PROJECT_SOURCE_ARCHIVE_INDEX_PROJECTION_AND_JOIN = `
  source.representation_hash as archive_representation_hash,
  source.source_id as archive_source_id,
  source.source_hash as archive_source_hash,
  source.source_kind,
  entry.path,
  entry.kind,
  entry.content_kind,
  entry.source_hash,
  entry.byte_size,
  entry.preview,
  entry.warning_reason
from public.project_sources source
left join public.project_source_entries entry
  on entry.user_id = source.user_id and entry.project_id = source.project_id
`;

const buildSiblingOrderLockKey = (userId: string, parentFolderId: string | null): string =>
  JSON.stringify(['library-sibling-order', userId, parentFolderId]);

const readLegacySourceArchiveIdentity = (
  snapshot: unknown
): { sourceHash: string; sourceId: string } | null => {
  const source = isRecord(snapshot) && isRecord(snapshot.source) ? snapshot.source : null;
  const sourceIndex = source && isRecord(source.index) ? source.index : null;
  const sourceRef = source && isRecord(source.ref) ? source.ref : null;
  if (
    source?.kind !== 'archive' ||
    (Object.hasOwn(source, 'index') && source.index !== null && !sourceIndex) ||
    sourceIndex?.version ||
    !sourceRef ||
    typeof sourceRef.id !== 'string' ||
    typeof sourceRef.hash !== 'string'
  ) {
    return null;
  }
  return { sourceHash: sourceRef.hash, sourceId: sourceRef.id };
};

interface ProjectMetaRow {
  meta: SavedProjectMeta;
  revision: number;
}

interface LibraryExportProjectMetaRow extends ProjectMetaRow {
  incarnation_id: string;
}

interface ProjectImportDiagnosticRow {
  code: string;
  correlation_id: string;
  created_at: Date | string;
  file_bytes: number | string | null;
  id: number | string;
  limit_bytes: number | string | null;
  project_count: number | null;
  project_index: number | null;
  stage: string;
  user_id: string;
}

interface ProjectSnapshotRow {
  document_index: unknown;
  snapshot: Omit<ProjectSnapshot, 'documentIndex'>;
}

interface ProjectSnapshotWithRevisionRow extends ProjectSnapshotRow {
  incarnation_id: string;
  revision: number | string;
}

interface ProjectSnapshotByIdRow extends ProjectSnapshotRow {
  id: ProjectId;
}

interface ProjectSourceRow {
  byte_size: number | string;
  mime_type: string;
  name: string;
  object_path: string;
  source_hash: string;
}

interface ProjectSourceMetadataRow extends ProjectSourceRow {
  source_id: string;
  source_kind: StoredProjectSourceKind;
}

interface ProjectSourceFileRow extends ProjectSourceRow {
  position: number;
  source_id: string;
}

interface ProjectCoverRow {
  data: Uint8Array;
  mime_type: string;
  name: string;
}

interface ProjectSourceObjectPathRow {
  object_path: string;
}

type StoredProjectSourceKind = PersistedValue<'project_sources.source_kind'>;
type StoredProjectSourceEntryKind = PersistedValue<'project_source_entries.kind'>;
type StoredProjectSourceContentKind = PersistedValue<'project_source_entries.content_kind'>;

interface ProjectSourceArchiveEntryRow {
  byte_size: number | string | null;
  content_kind: StoredProjectSourceContentKind | null;
  kind: StoredProjectSourceEntryKind;
  path: string;
  preview: string | null;
  source_hash: string | null;
  warning_reason: SourceArchivePdfWarningReason | null;
}

interface ProjectSourceArchiveIndexRow {
  archive_representation_hash: string | null;
  archive_source_hash: string;
  archive_source_id: string;
  byte_size: number | string | null;
  content_kind: StoredProjectSourceContentKind | null;
  kind: StoredProjectSourceEntryKind | null;
  path: string | null;
  preview: string | null;
  source_hash: string | null;
  source_kind: StoredProjectSourceKind;
  warning_reason: SourceArchivePdfWarningReason | null;
}

interface ProjectSourceArchiveIndexByProjectRow extends ProjectSourceArchiveIndexRow {
  project_id: ProjectId;
}

interface ProjectSourceArchiveBatchRepair {
  archive_index: ProjectSourceArchiveIndex;
  archive_version: ProjectSourceArchiveIndex['version'];
  project_id: ProjectId;
  representation_hash: string;
  source_hash: string;
  source_id: string;
}

interface ProjectSourceArchiveStoredFileRow {
  byte_size: number;
  content_kind: StoredProjectSourceContentKind;
  object_path: string;
  source_hash: string;
}

interface ProjectSourceArchiveEntryMetadata {
  byte_size: number | null;
  content_kind: StoredProjectSourceContentKind | null;
  kind: StoredProjectSourceEntryKind;
  object_path: string | null;
  path: string;
  preview: string | null;
  source_hash: string | null;
  warning_reason: SourceArchivePdfWarningReason | null;
}

type PreparedProjectSourceObject = {
  byteSize: number;
  mimeType: string;
  path: string;
  hash?: string;
  stream?: boolean;
  offset?: number;
} & ({ bytes: Uint8Array; temporaryPath?: never } | { bytes?: never; temporaryPath: string });

interface PreparedProjectSource {
  archiveEntries: ProjectSourceArchiveEntryMetadata[];
  files: Array<{ position: number; ref: ProjectSourceRef }>;
  objects: PreparedProjectSourceObject[];
  primaryRef: ProjectSourceRef;
  releaseAdmission?: () => void;
  sourceKind: StoredProjectSourceKind;
  temporaryDirectory?: string;
}

interface ProjectSourceObjectStorage {
  delete(path: string): Promise<void>;
  download(path: string, expected: { byteSize: number; hash: string }): Promise<Uint8Array>;
  downloadRange(
    path: string,
    expectedByteSize: number,
    start: number,
    endExclusive: number
  ): Promise<Uint8Array>;
  upload(path: string, bytes: Uint8Array | ProjectSourceDiskFile, mimeType: string): Promise<void>;
}

interface FolderRow {
  folder: LibraryFolder;
}

interface PlacementRow {
  placement: LibraryPlacement;
}

interface SiblingOrderUpdateCounts {
  folder_count: number | string;
  missing_folder_count: number | string;
  missing_project_count: number | string;
  parent_exists: boolean;
  project_count: number | string;
  unexpected_folder_count: number | string;
  unexpected_project_count: number | string;
}

interface PersistSiblingOrdersInput {
  items: LibraryItem[];
  movedItems: MovedSiblingItem[];
  parentFolderId: string | null;
  updatedAt: string;
  userId: string;
}

type MovedSiblingItem = Pick<SiblingItem, 'id' | 'kind'> & {
  sourceParentFolderId: string | null;
};

interface MovedSiblingParentMismatchCount {
  mismatch_count: number | string;
}

const createFolderId = (): string => createEntityId('folder');
const ZIP_SOURCE_MIME_TYPES = new Set(['application/x-zip-compressed', 'application/zip']);
const SOURCE_DELETION_DRAIN_LIMIT = 100;
const SOURCE_UPLOAD_MAX_CONCURRENCY = 4;
const SOURCE_UPLOAD_MAX_IN_FLIGHT_BYTES = 64_000_000;
const SOURCE_ENTRY_PATH_SEGMENT = '/entries/';
const SOURCE_ORIGINAL_PATH_SUFFIX = '/original';
const SOURCE_PREPARATION_TMP_PREFIX = 'nous-source-archive-';
const PROJECT_IMPORT_DIAGNOSTIC_RETENTION_DAYS = 30;
const PROJECT_IMPORT_DIAGNOSTIC_LIST_LIMIT = 200;
const INVALID_PROJECT_BACKUP_MESSAGE = 'Project backup archive is invalid.';
const activeSourcePreparationDirectories = new Set<string>();

const cleanupOrphanedSourcePreparationDirectories = async (): Promise<void> => {
  const temporaryRoot = os.tmpdir();
  const entries = await readdir(temporaryRoot, { withFileTypes: true });
  const now = Date.now();
  await Promise.all(
    entries
      .filter(entry => entry.isDirectory() && entry.name.startsWith(SOURCE_PREPARATION_TMP_PREFIX))
      .map(async entry => {
        const temporaryPath = path.join(temporaryRoot, entry.name);
        if (activeSourcePreparationDirectories.has(temporaryPath)) return;
        try {
          const stats = await lstat(temporaryPath);
          if (now - stats.mtimeMs > projectImportConfig.receivingUploadTtlMs) {
            await rm(temporaryPath, { force: true, recursive: true });
          }
        } catch {
          // The directory may disappear between discovery and cleanup.
        }
      })
  );
};

setInterval(() => {
  void cleanupOrphanedSourcePreparationDirectories().catch(error => {
    console.warn('[Projects] Failed to clean up orphaned source preparation directories.', {
      error,
    });
  });
}, projectImportConfig.cleanupIntervalMs).unref();

const compareLockKeysByCodeUnit = (left: string, right: string): number => {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
};

const toEpochMillis = (value: string | undefined): number => {
  const timestamp = Date.parse(value || '');
  return Number.isFinite(timestamp) ? timestamp : 0;
};

export class PostgresProjectStore implements ProjectStore {
  private readonly projectAssetDeletions: ProjectAssetDeletionQueue;
  private readonly projectAssetImporter: PostgresProjectAssetImporter;
  private readonly sql: PostgresSql;
  private sourceDeletionDrainPromise: Promise<void> | undefined;
  private sourceStorage: ProjectSourceObjectStorage | undefined;

  constructor(
    databaseUrl = process.env.DATABASE_URL?.trim(),
    sqlClient?: PostgresSql,
    sourceStorage?: ProjectSourceObjectStorage,
    projectAssetDeletions?: ProjectAssetDeletionQueue,
    projectAssetImporter?: PostgresProjectAssetImporter
  ) {
    if (!databaseUrl && !sqlClient) {
      throw new Error('DATABASE_URL is required for project storage.');
    }

    this.sql = sqlClient ?? postgres(databaseUrl as string, { max: 10 });
    this.projectAssetDeletions =
      projectAssetDeletions ?? new PostgresProjectAssetDeletionQueue(this.sql);
    this.projectAssetImporter = projectAssetImporter ?? new PostgresProjectAssetImporter(this.sql);
    this.sourceStorage = sourceStorage;
  }

  private async withMeasuredConnection<T>(
    operation: (sql: postgres.ReservedSql) => Promise<T>
  ): Promise<T> {
    const sql = await measureRequestPhase('poolWait', () => this.sql.reserve());
    try {
      return await operation(sql);
    } finally {
      sql.release();
    }
  }

  private queryProject<T>(query: (sql: postgres.ReservedSql) => PromiseLike<T>): Promise<T> {
    return this.withMeasuredConnection(sql => measureRequestPhase('query', () => query(sql)));
  }

  async close(): Promise<void> {
    await this.sql.end({ timeout: 5 });
  }

  async listProjects(userId: string): Promise<SavedProjectMeta[]> {
    this.startQueuedSourceDeletionDrain();
    return this.listProjectsWithClient(this.sql, userId);
  }

  async listLibraryExportProjects(userId: string): Promise<LibraryExportSnapshot['projects']> {
    this.startQueuedSourceDeletionDrain();
    return this.listLibraryExportProjectsWithClient(this.sql, userId);
  }

  private async listProjectsWithClient(
    sql: PostgresMutationSql,
    userId: string
  ): Promise<SavedProjectMeta[]> {
    const rows = await sql<ProjectMetaRow[]>`
      select meta, revision
      from public.projects
      where user_id = ${userId}
      order by last_opened_at desc nulls last, updated_at desc, id asc
    `;

    return rows
      .map(mergeProjectMetaRow)
      .sort((left, right) => toEpochMillis(right.lastOpenedAt) - toEpochMillis(left.lastOpenedAt));
  }

  private async listLibraryExportProjectsWithClient(
    sql: PostgresMutationSql,
    userId: string
  ): Promise<LibraryExportSnapshot['projects']> {
    const rows = await sql<LibraryExportProjectMetaRow[]>`
      select incarnation_id, meta, revision
      from public.projects
      where user_id = ${userId}
      order by last_opened_at desc nulls last, updated_at desc, id asc
    `;

    return rows
      .map(row => ({
        ...mergeProjectMetaRow(row),
        incarnationId: row.incarnation_id,
        revision: Number(row.revision),
      }))
      .sort((left, right) => toEpochMillis(right.lastOpenedAt) - toEpochMillis(left.lastOpenedAt));
  }

  async readLibraryExportSnapshot(userId: string): Promise<LibraryExportSnapshot> {
    this.startQueuedSourceDeletionDrain();
    await this.ensureAllProjectPlacements(userId);
    return this.sql.begin('isolation level repeatable read read only', async sql => ({
      folders: await this.listFoldersWithClient(sql, userId),
      placements: await this.listPlacementsWithoutRepairWithClient(sql, userId),
      projects: await this.listLibraryExportProjectsWithClient(sql, userId),
    }));
  }

  async listProjectImportDiagnostics(correlationId?: string): Promise<ProjectImportDiagnostic[]> {
    await this.deleteExpiredProjectImportDiagnostics();
    const rows = await this.sql<ProjectImportDiagnosticRow[]>`
      select
        id,
        user_id,
        correlation_id,
        code,
        stage,
        file_bytes,
        limit_bytes,
        project_count,
        project_index,
        created_at
      from public.project_import_diagnostics
      where created_at >= now() - ${PROJECT_IMPORT_DIAGNOSTIC_RETENTION_DAYS} * interval '1 day'
        and correlation_id = coalesce(${correlationId ?? null}::uuid, correlation_id)
      order by created_at desc, id desc
      limit ${PROJECT_IMPORT_DIAGNOSTIC_LIST_LIMIT}
    `;

    return rows.map(row => ({
      id: Number(row.id),
      userId: row.user_id,
      correlationId: row.correlation_id,
      code: row.code,
      stage: row.stage,
      ...(row.file_bytes === null ? {} : { fileBytes: Number(row.file_bytes) }),
      ...(row.limit_bytes === null ? {} : { limitBytes: Number(row.limit_bytes) }),
      ...(row.project_count === null ? {} : { projectCount: row.project_count }),
      ...(row.project_index === null ? {} : { projectIndex: row.project_index }),
      createdAt: new Date(row.created_at).toISOString(),
    }));
  }

  async recordProjectImportDiagnostic(
    userId: string,
    diagnostic: ProjectImportDiagnosticInput
  ): Promise<void> {
    await this.sql.begin(async sql => {
      await this.deleteExpiredProjectImportDiagnostics(sql);
      await sql`
        insert into public.project_import_diagnostics (
          user_id,
          correlation_id,
          code,
          stage,
          file_bytes,
          limit_bytes,
          project_count,
          project_index
        ) values (
          ${userId},
          ${diagnostic.correlationId},
          ${diagnostic.code},
          ${diagnostic.stage},
          ${diagnostic.fileBytes ?? null},
          ${diagnostic.limitBytes ?? null},
          ${diagnostic.projectCount ?? null},
          ${diagnostic.projectIndex ?? null}
        )
      `;
    });
  }

  async loadProject(userId: string, id: ProjectId): Promise<ProjectSnapshot | null> {
    const rows = await this.queryProject(
      sql => sql<ProjectSnapshotRow[]>`
      select snapshot, document_index
      from public.project_snapshots
      where user_id = ${userId} and id = ${id}
      limit 1
    `
    );

    if (!rows[0]) {
      return null;
    }

    return this.hydrateLegacySourceArchiveVersion(userId, id, rows[0]);
  }

  private async hydrateLegacySourceArchiveVersion(
    userId: string,
    id: ProjectId,
    row: ProjectSnapshotRow
  ): Promise<ProjectSnapshot | null> {
    const sourceIdentity = readLegacySourceArchiveIdentity(row.snapshot);
    if (!sourceIdentity) {
      return mergeProjectSnapshotRow(row);
    }

    const repairs = await this.buildLegacySourceArchiveRepairs(userId, [{ ...row, id }]);
    if (repairs.length > 0) {
      await this.repairLegacySourceArchiveVersions(userId, repairs);
    }

    const currentRows = await this.queryProject(
      sql => sql<ProjectSnapshotRow[]>`
      select snapshot, document_index
      from public.project_snapshots
      where user_id = ${userId} and id = ${id}
      limit 1
    `
    );
    return currentRows[0] ? mergeProjectSnapshotRow(currentRows[0]) : null;
  }

  async loadProjectWithRevision(
    userId: string,
    id: ProjectId
  ): Promise<ProjectSnapshotWithRevision | null> {
    const rows = await this.queryProject(
      sql => sql<ProjectSnapshotWithRevisionRow[]>`
      select project_snapshots.snapshot, project_snapshots.document_index,
             projects.incarnation_id, projects.revision
      from public.project_snapshots
      join public.projects
        on projects.user_id = project_snapshots.user_id and projects.id = project_snapshots.id
      where project_snapshots.user_id = ${userId} and project_snapshots.id = ${id}
      limit 1
    `
    );
    const row = rows[0];
    if (!row) return null;
    if (!readLegacySourceArchiveIdentity(row.snapshot)) {
      return {
        incarnationId: row.incarnation_id,
        revision: Number(row.revision),
        snapshot: mergeProjectSnapshotRow(row),
      };
    }

    await this.hydrateLegacySourceArchiveVersion(userId, id, row);
    const currentRows = await this.queryProject(
      sql => sql<ProjectSnapshotWithRevisionRow[]>`
      select project_snapshots.snapshot, project_snapshots.document_index,
             projects.incarnation_id, projects.revision
      from public.project_snapshots
      join public.projects
        on projects.user_id = project_snapshots.user_id and projects.id = project_snapshots.id
      where project_snapshots.user_id = ${userId} and project_snapshots.id = ${id}
      limit 1
    `
    );
    const currentRow = currentRows[0];
    if (!currentRow) return null;
    return {
      incarnationId: currentRow.incarnation_id,
      revision: Number(currentRow.revision),
      snapshot: mergeProjectSnapshotRow(currentRow),
    };
  }

  async loadProjectSource(userId: string, id: ProjectId): Promise<ProjectSourceFile | null> {
    const rows = await this.sql<ProjectSourceRow[]>`
      select name, mime_type, source_hash, byte_size, object_path
      from public.project_sources
      where user_id = ${userId} and project_id = ${id}
      limit 1
    `;
    const row = rows[0];
    if (!row) {
      return null;
    }

    const bytes = await this.getSourceStorage().download(row.object_path, {
      byteSize: Number(row.byte_size),
      hash: row.source_hash,
    });
    return {
      name: row.name,
      mimeType: row.mime_type,
      data: Buffer.from(bytes).toString('base64'),
    };
  }

  async loadProjectSourceById(
    userId: string,
    id: ProjectId,
    sourceId: string
  ): Promise<ProjectSourceFile | null> {
    const rows = await this.sql<ProjectSourceFileRow[]>`
      select source_id, source_hash, name, mime_type, byte_size, object_path, position
      from public.project_source_files
      where user_id = ${userId} and project_id = ${id} and source_id = ${sourceId}
      limit 1
    `;
    const row = rows[0];
    if (!row) {
      return null;
    }

    return this.downloadProjectSourceFile(row);
  }

  async loadProjectSources(
    userId: string,
    id: ProjectId,
    { includeData = true }: { includeData?: boolean } = {}
  ): Promise<StoredProjectSourceFile[]> {
    const rows = await this.sql<ProjectSourceFileRow[]>`
      select source_id, source_hash, name, mime_type, byte_size, object_path, position
      from public.project_source_files
      where user_id = ${userId} and project_id = ${id}
      order by position
    `;
    return Promise.all(
      rows.map(async row => {
        return {
          file: includeData
            ? await this.downloadProjectSourceFile(row)
            : { data: '', name: row.name, mimeType: row.mime_type, sourceId: row.source_id },
          ref: {
            byteSize: Number(row.byte_size),
            hash: row.source_hash,
            id: row.source_id,
            mimeType: row.mime_type,
            name: row.name,
            objectPath: row.object_path,
          },
        };
      })
    );
  }

  private async downloadProjectSourceFile(row: ProjectSourceFileRow): Promise<ProjectSourceFile> {
    const bytes = await this.getSourceStorage().download(row.object_path, {
      byteSize: Number(row.byte_size),
      hash: row.source_hash,
    });
    return {
      data: Buffer.from(bytes).toString('base64'),
      mimeType: row.mime_type,
      name: row.name,
      sourceId: row.source_id,
    };
  }

  async loadProjectSourceArchiveIndex(
    userId: string,
    id: ProjectId
  ): Promise<ProjectSourceArchiveIndex | null> {
    const rows = await this.sql.unsafe<ProjectSourceArchiveIndexRow[]>(
      `
        select ${PROJECT_SOURCE_ARCHIVE_INDEX_PROJECTION_AND_JOIN}
        where source.user_id = $1 and source.project_id = $2
        order by entry.path
      `,
      [userId, id]
    );
    const index = this.buildProjectSourceArchiveIndexFromRows(rows);
    if (index && rows[0]?.archive_representation_hash === null) {
      await this.sql`
        update public.project_sources
        set representation_hash = ${index.version.representationHash}
        where user_id = ${userId}
          and project_id = ${id}
          and source_id = ${index.version.sourceId}
          and source_hash = ${index.version.sourceHash}
          and representation_hash is null
      `;
    }
    return index;
  }

  private async loadProjectSourceArchiveIndexes(
    userId: string,
    ids: readonly ProjectId[]
  ): Promise<Map<ProjectId, ProjectSourceArchiveIndex>> {
    if (ids.length === 0) return new Map();

    const rows = await this.sql.unsafe<ProjectSourceArchiveIndexByProjectRow[]>(
      `
        select source.project_id, ${PROJECT_SOURCE_ARCHIVE_INDEX_PROJECTION_AND_JOIN}
        where source.user_id = $1 and source.project_id = any($2::text[])
        order by source.project_id, entry.path
      `,
      [userId, ids]
    );
    const rowsByProjectId = new Map<ProjectId, ProjectSourceArchiveIndexByProjectRow[]>();
    for (const row of rows) {
      const projectRows = rowsByProjectId.get(row.project_id) ?? [];
      projectRows.push(row);
      rowsByProjectId.set(row.project_id, projectRows);
    }
    const indexes = new Map<ProjectId, ProjectSourceArchiveIndex>();
    for (const [projectId, projectRows] of rowsByProjectId) {
      const index = this.buildProjectSourceArchiveIndexFromRows(projectRows);
      if (index) indexes.set(projectId, index);
    }
    return indexes;
  }

  async loadProjectSourceArchiveEntry(
    userId: string,
    id: ProjectId,
    path: string,
    version: ProjectSourceArchiveIndex['version']
  ): Promise<Uint8Array | null> {
    const row = await this.loadProjectSourceArchiveFileRow(userId, id, path, version);
    if (!row) {
      return null;
    }
    return this.getSourceStorage().download(row.object_path, {
      byteSize: Number(row.byte_size),
      hash: row.source_hash,
    });
  }

  async loadProjectSourceArchiveEntryRange(
    userId: string,
    id: ProjectId,
    path: string,
    version: ProjectSourceArchiveIndex['version'],
    start: number,
    endExclusive: number
  ): Promise<Uint8Array | null> {
    const row = await this.loadProjectSourceArchiveFileRow(userId, id, path, version);
    if (!row) {
      return null;
    }
    return this.getSourceStorage().downloadRange(
      row.object_path,
      Number(row.byte_size),
      start,
      endExclusive
    );
  }

  private async loadProjectSourceArchiveFileRow(
    userId: string,
    id: ProjectId,
    path: string,
    version: ProjectSourceArchiveIndex['version']
  ): Promise<ProjectSourceArchiveStoredFileRow | null> {
    const rows = await this.sql<ProjectSourceArchiveStoredFileRow[]>`
      select entry.content_kind, entry.source_hash, entry.byte_size, entry.object_path
      from public.project_source_entries entry
      join public.project_sources source
        on source.user_id = entry.user_id and source.project_id = entry.project_id
      where entry.user_id = ${userId}
        and entry.project_id = ${id}
        and entry.path = ${path}
        and entry.kind = 'file'
        and source.source_id = ${version.sourceId}
        and source.source_hash = ${version.sourceHash}
        and source.representation_hash = ${version.representationHash}
      limit 1
    `;
    return rows[0] ?? null;
  }

  async loadProjectCover(userId: string, id: ProjectId): Promise<ProjectCoverFile | null> {
    const rows = await this.sql<ProjectCoverRow[]>`
      select name, mime_type, data
      from public.project_covers
      where user_id = ${userId} and project_id = ${id}
      limit 1
    `;
    const row = rows[0];
    return row
      ? { name: row.name, mimeType: row.mime_type, data: Buffer.from(row.data).toString('base64') }
      : null;
  }

  async saveProjectCover(
    userId: string,
    id: ProjectId,
    cover: ProjectCoverFile,
    { expectedRevision }: ProjectCoverWriteOptions = {}
  ): Promise<SavedProjectMeta | null> {
    const bytes = Buffer.from(cover.data, 'base64');
    return this.sql.begin(async sql => {
      const revisionRows = await sql<ProjectMetaRow[]>`
        update public.projects
        set server_updated_at = now(), revision = revision + 1
        where user_id = ${userId}
          and id = ${id}
          and (${expectedRevision ?? null}::bigint is null or revision = ${expectedRevision ?? null})
        returning meta, revision
      `;
      const revisionRow = revisionRows[0];
      if (!revisionRow) {
        const projectRows = await sql<Array<{ id: string }>>`
          select id
          from public.projects
          where user_id = ${userId} and id = ${id}
          limit 1
        `;
        if (!projectRows[0]) throw new ProjectNotFoundError();
        return null;
      }

      await sql`
        insert into public.project_covers
          (user_id, project_id, name, mime_type, byte_size, data, updated_at)
        values
          (${userId}, ${id}, ${cover.name}, ${cover.mimeType}, ${bytes.byteLength}, ${bytes}, now())
        on conflict (user_id, project_id) do update set
          name = excluded.name,
          mime_type = excluded.mime_type,
          byte_size = excluded.byte_size,
          data = excluded.data,
          updated_at = excluded.updated_at
      `;
      return mergeProjectMetaRow(revisionRow);
    });
  }

  private async writeImportedProjectCover(
    sql: ProjectTransactionSql,
    userId: string,
    projectId: ProjectId,
    cover: ProjectCoverFile
  ): Promise<void> {
    const bytes = Buffer.from(cover.data, 'base64');
    await sql`
      insert into public.project_covers
        (user_id, project_id, name, mime_type, byte_size, data, updated_at)
      values
        (${userId}, ${projectId}, ${cover.name}, ${cover.mimeType}, ${bytes.byteLength}, ${bytes}, now())
      on conflict (user_id, project_id) do update set
        name = excluded.name,
        mime_type = excluded.mime_type,
        byte_size = excluded.byte_size,
        data = excluded.data,
        updated_at = excluded.updated_at
    `;
  }

  async loadProjectsById(userId: string, ids: ProjectId[]): Promise<ProjectSnapshot[]> {
    if (ids.length === 0) return [];

    const rows = await this.sql<ProjectSnapshotByIdRow[]>`
      select id, snapshot, document_index
      from public.project_snapshots
      where user_id = ${userId} and id = any(${ids}::text[])
    `;
    const rowsById = new Map(rows.map(row => [row.id, row] as const));
    const legacyRows = rows.filter(row => readLegacySourceArchiveIdentity(row.snapshot));
    if (legacyRows.length > 0) {
      const repairs = await this.buildLegacySourceArchiveRepairs(userId, legacyRows);
      if (repairs.length > 0) {
        await this.repairLegacySourceArchiveVersions(userId, repairs);
      }
      const currentRows = await this.sql<ProjectSnapshotByIdRow[]>`
        select id, snapshot, document_index
        from public.project_snapshots
        where user_id = ${userId}
          and id = any(${legacyRows.map(row => row.id)}::text[])
      `;
      for (const row of legacyRows) rowsById.delete(row.id);
      for (const row of currentRows) rowsById.set(row.id, row);
    }
    const snapshotsById = new Map(
      [...rowsById].map(([id, row]) => [id, mergeProjectSnapshotRow(row)] as const)
    );
    return ids.flatMap(id => {
      const snapshot = snapshotsById.get(id);
      return snapshot ? [snapshot] : [];
    });
  }

  private async buildLegacySourceArchiveRepairs(
    userId: string,
    rows: readonly ProjectSnapshotByIdRow[]
  ): Promise<ProjectSourceArchiveBatchRepair[]> {
    const indexesByProjectId = await this.loadProjectSourceArchiveIndexes(
      userId,
      rows.map(row => row.id)
    );
    return rows.flatMap<ProjectSourceArchiveBatchRepair>(row => {
      const sourceIdentity = readLegacySourceArchiveIdentity(row.snapshot);
      const index = indexesByProjectId.get(row.id);
      if (
        !sourceIdentity ||
        sourceIdentity.sourceId !== index?.version.sourceId ||
        sourceIdentity.sourceHash !== index?.version.sourceHash
      ) {
        return [];
      }
      return [
        {
          archive_index: index,
          archive_version: index.version,
          project_id: row.id,
          representation_hash: index.version.representationHash,
          source_hash: index.version.sourceHash,
          source_id: index.version.sourceId,
        },
      ];
    });
  }

  private async repairLegacySourceArchiveVersions(
    userId: string,
    repairs: readonly ProjectSourceArchiveBatchRepair[]
  ): Promise<void> {
    await this.sql`
      with repair_input as (
        select *
        from jsonb_to_recordset(${this.sql.json(toPostgresJson(repairs))}::jsonb) as repair(
          archive_index jsonb,
          archive_version jsonb,
          project_id text,
          representation_hash text,
          source_hash text,
          source_id text
        )
      ), locked_snapshots as materialized (
        select snapshot.id
        from public.project_snapshots snapshot
        join repair_input repair on repair.project_id = snapshot.id
        where snapshot.user_id = ${userId}
          and (
            snapshot.snapshot #> '{source,index,version}' is null or
            snapshot.snapshot #> '{source,index,version}' = 'null'::jsonb
          )
          and snapshot.snapshot #>> '{source,ref,id}' = repair.source_id
          and snapshot.snapshot #>> '{source,ref,hash}' = repair.source_hash
        order by snapshot.id
        for update of snapshot
      ), current_sources as (
        update public.project_sources source
        set representation_hash = repair.representation_hash
        from repair_input repair
        join locked_snapshots snapshot on snapshot.id = repair.project_id
        where source.user_id = ${userId}
          and source.project_id = repair.project_id
          and source.source_kind = 'archive'
          and source.source_id = repair.source_id
          and source.source_hash = repair.source_hash
          and (
            source.representation_hash is null or
            source.representation_hash = repair.representation_hash
          )
        returning
          source.project_id,
          source.representation_hash,
          source.source_hash,
          source.source_id
      )
      update public.project_snapshots snapshot
      set snapshot = jsonb_set(
        snapshot.snapshot,
        '{source,index}',
        coalesce(
          nullif(snapshot.snapshot #> '{source,index}', 'null'::jsonb),
          repair.archive_index
        ) ||
          jsonb_build_object('version', repair.archive_version)
      )
      from repair_input repair
      join locked_snapshots locked_snapshot on locked_snapshot.id = repair.project_id
      join current_sources source
        on source.project_id = repair.project_id
          and source.source_id = repair.source_id
          and source.source_hash = repair.source_hash
          and source.representation_hash = repair.representation_hash
      where snapshot.user_id = ${userId}
        and snapshot.id = repair.project_id
    `;
  }

  async saveProject(
    userId: string,
    data: ProjectSnapshot,
    {
      expectedRevision,
      importedAssets = [],
      importedCover,
      sourceFile,
      sourceFiles,
      sourcePreparation,
    }: ProjectSaveOptions = {}
  ): Promise<ProjectSaveResult> {
    let snapshot = normalizeProjectSnapshot(data, false, {
      externalArchiveBytesAvailable: Boolean(sourceFile?.bytes?.byteLength || sourceFile?.path),
      externalSourceFilesAvailable: Boolean(sourceFiles),
    });
    const existingMeta = await this.readProjectMeta(userId, snapshot.id);
    if (expectedRevision !== undefined && !existingMeta) {
      throw new ProjectNotFoundError();
    }
    if (expectedRevision !== undefined && existingMeta?.revision !== expectedRevision) {
      throw new ProjectRevisionConflictError({
        expectedRevision,
        currentRevision: existingMeta?.revision,
      });
    }
    const existingSnapshot = await this.loadProject(userId, snapshot.id);
    if (expectedRevision !== undefined && !existingSnapshot) {
      throw new ProjectNotFoundError();
    }
    if (existingSnapshot) {
      snapshot = preserveStoredProjectSource(snapshot, existingSnapshot);
    }
    if (existingSnapshot?.source) {
      snapshot = await this.detachUnchangedEmbeddedSource(userId, snapshot, existingSnapshot);
    }

    sourcePreparation?.signal.throwIfAborted();

    if (
      expectedRevision === undefined &&
      existingSnapshot &&
      toEpochMillis(existingSnapshot.updatedAt) > toEpochMillis(snapshot.updatedAt)
    ) {
      const meta = buildProjectMeta(existingSnapshot, existingMeta, {
        touchedAt: existingMeta?.updatedAt || existingSnapshot.updatedAt,
      });
      return {
        meta: mergeProjectMetaRow(
          await this.withMeasuredConnection(sql =>
            this.runReservedTransaction(
              sql,
              transaction =>
                writeProjectMetaRevision(transaction, {
                  isNewProject: false,
                  meta,
                  projectId: meta.id,
                  userId,
                }),
              sourcePreparation?.signal
            )
          )
        ),
        snapshot: existingSnapshot,
      };
    }

    const sourceWrite = sourceFiles
      ? await this.prepareProjectSourceFiles(userId, snapshot, sourceFiles, existingSnapshot)
      : await this.prepareProjectSourceWrite(userId, snapshot, sourceFile);
    if (sourceWrite) {
      snapshot = sourceWrite.snapshot;
    } else if (snapshot.source != null && existingSnapshot?.source == null) {
      throw new Error('Detached project source has no stored metadata.');
    }
    const uploadedObjectPaths: string[] = [];
    const lockedObjectPaths: string[] = [];
    let replacedObjectPaths: string[] = [];
    let sourceUploadSql: postgres.ReservedSql | undefined;
    let savedMeta: SavedProjectMeta | undefined;
    let saveError: unknown;

    try {
      if (sourceWrite) {
        sourceUploadSql = await measureRequestPhase('poolWait', () => this.sql.reserve());
        await this.uploadPreparedProjectSource({
          sql: sourceUploadSql,
          storage: this.getSourceStorage(),
          prepared: sourceWrite.prepared,
          uploadedObjectPaths,
          lockedObjectPaths,
          context: sourcePreparation,
        });
        snapshot = this.applyPreparedArchiveIndex(snapshot, sourceWrite.prepared);
      }

      const persistProject = async (sql: ProjectTransactionSql) => {
        sourcePreparation?.signal.throwIfAborted();
        if (sourceWrite && lockedObjectPaths.length === 0) {
          throw new Error('Project source upload locks are missing.');
        }

        let previousSnapshot: ProjectSnapshot | null = null;
        const lockPreviousSnapshot = async (): Promise<ProjectSnapshot> => {
          const previousRows = await measureRequestPhase(
            'query',
            () => sql<StoredProjectSnapshotRow[]>`
            select snapshot, document_index
            from public.project_snapshots
            where user_id = ${userId} and id = ${snapshot.id}
            for update
          `
          );
          if (!previousRows[0]) {
            throw new Error('Stored project snapshot is missing.');
          }
          return mergeProjectSnapshotRow(previousRows[0]);
        };
        if (existingMeta) {
          const lockedRows = await measureRequestPhase(
            'query',
            () => sql<{ id: string }[]>`
            select id
            from public.projects
            where user_id = ${userId} and id = ${snapshot.id}
            for update
          `
          );
          if (!lockedRows[0]) throw new ProjectNotFoundError();
          if (!sourceWrite) {
            previousSnapshot = await lockPreviousSnapshot();
          }
        }
        const canonicalSnapshot =
          !sourceWrite && snapshot.source != null
            ? await this.canonicalizeDetachedProjectSource(sql, userId, snapshot)
            : snapshot;
        const snapshotToPersist = restoreStoredPreparedPdfText(
          sourceWrite
            ? canonicalSnapshot
            : restoreProjectDocumentText(canonicalSnapshot, previousSnapshot ?? existingSnapshot),
          previousSnapshot ?? existingSnapshot,
          new Set(sourcePreparation ? sourceFiles?.files.map(file => file.id) : [])
        );
        let sourceObjectPaths: string[] = [];
        const meta = await commitProjectRevision(sql, {
          expectedRevision,
          isNewProject: !existingMeta,
          meta: buildProjectMeta(snapshotToPersist, existingMeta),
          projectId: snapshot.id,
          readPreviousSnapshot: async () =>
            previousSnapshot ?? (existingMeta ? lockPreviousSnapshot() : null),
          snapshot: snapshotToPersist,
          userId,
          writeAttachments: async () => {
            if (sourceWrite) {
              sourceObjectPaths = await this.writePreparedProjectSource(
                sql,
                userId,
                snapshot.id,
                sourceWrite.prepared
              );
            }
            await publishImportedProjectAssets(sql as postgres.TransactionSql, {
              assets: importedAssets,
              projectId: snapshot.id,
              userId,
            });
            if (importedCover) {
              await this.writeImportedProjectCover(sql, userId, snapshot.id, importedCover);
            }
          },
        });
        await this.ensurePlacementWithClient(sql, userId, snapshot.id);
        return {
          meta,
          replacedObjectPaths: sourceObjectPaths,
          snapshot: snapshotToPersist,
        };
      };
      const transactionResult = sourceUploadSql
        ? await this.runReservedTransaction(
            sourceUploadSql,
            persistProject,
            sourcePreparation?.signal
          )
        : await this.withMeasuredConnection(sql =>
            this.runReservedTransaction(sql, persistProject, sourcePreparation?.signal)
          );
      replacedObjectPaths = transactionResult.replacedObjectPaths;
      savedMeta = transactionResult.meta;
      snapshot = transactionResult.snapshot;
    } catch (error) {
      saveError = error;
    } finally {
      if (sourceUploadSql) {
        try {
          await this.unlockProjectSourceObjectPathsSession(sourceUploadSql, lockedObjectPaths);
        } catch (error) {
          saveError ??= error;
        } finally {
          sourceUploadSql.release();
        }
      }
      if (sourceWrite?.prepared.temporaryDirectory) {
        try {
          await rm(sourceWrite.prepared.temporaryDirectory, { force: true, recursive: true }).catch(
            error =>
              console.warn('[Backend] Failed to remove prepared source archive files.', { error })
          );
        } finally {
          activeSourcePreparationDirectories.delete(sourceWrite.prepared.temporaryDirectory);
          sourceWrite.prepared.releaseAdmission?.();
        }
      }
    }
    if (saveError) {
      if (uploadedObjectPaths.length > 0) {
        await this.deleteUploadedSourcesAfterFailure(this.getSourceStorage(), uploadedObjectPaths);
      }
      throw saveError;
    }
    if (!savedMeta) {
      throw new Error('Saved project metadata is missing.');
    }

    for (const replacedObjectPath of replacedObjectPaths) {
      await this.deleteQueuedSourceObject(replacedObjectPath);
    }

    return {
      meta: savedMeta,
      snapshot,
    };
  }

  async patchProject(
    userId: string,
    id: ProjectId,
    patch: ProjectPatch,
    options: ProjectWriteOptions = {}
  ): Promise<SavedProjectMeta> {
    if (options.rebaseMode !== undefined) {
      try {
        const saved = await this.withMeasuredConnection(sql =>
          this.runReservedTransaction(sql, transaction =>
            patchProjectInTransaction(transaction, {
              buildPatch: project => {
                assertRebasedProjectPatch(project.snapshot, patch, options, project.revision);
                return patch;
              },
              projectId: id,
              updatedAt: patch.updatedAt || timestampIso(),
              userId,
              waitForProjectLock: true,
            })
          )
        );
        return saved.meta;
      } catch (error) {
        if (error instanceof ProjectTransactionTargetNotFoundError) {
          throw new ProjectNotFoundError();
        }
        throw error;
      }
    }

    const existing = await this.loadProjectWithRevision(userId, id);
    if (!existing) {
      throw new ProjectNotFoundError();
    }

    const snapshot = applyProjectPatch(existing.snapshot, patch, patch.updatedAt || timestampIso());
    return (
      await this.saveProject(userId, snapshot, {
        ...options,
        expectedRevision: options.expectedRevision ?? existing.revision,
      })
    ).meta;
  }

  async setProjectFavorite(
    userId: string,
    id: ProjectId,
    isFavorite: boolean,
    { expectedRevision }: ProjectWriteOptions = {}
  ): Promise<SavedProjectMeta> {
    const rows = await this.sql<ProjectMetaRow[]>`
      update public.projects
      set meta = jsonb_set(meta, '{isFavorite}', ${this.sql.json(isFavorite)}, true),
          server_updated_at = now(),
          revision = revision + 1
      where user_id = ${userId} and id = ${id}
        and (${expectedRevision ?? null}::bigint is null or revision = ${expectedRevision ?? null})
      returning meta, revision
    `;
    if (!rows[0]) {
      const existing = await this.sql<Array<{ id: string }>>`
        select id from public.projects where user_id = ${userId} and id = ${id}
      `;
      if (!existing[0]) throw new ProjectNotFoundError();
      throw new ProjectRevisionConflictError();
    }
    return mergeProjectMetaRow(rows[0]);
  }

  async deleteProject(
    userId: string,
    id: ProjectId,
    options?: { preserveAcceptedDiagnostics: boolean }
  ): Promise<void> {
    let objectPaths: string[] = [];
    await this.sql.begin(async sql => {
      await sql`
        select id
        from public.projects
        where user_id = ${userId} and id = ${id}
        for update
      `;
      if (
        options?.preserveAcceptedDiagnostics &&
        (await hasAcceptedDiagnosticSubmission(sql, userId, id))
      )
        return;
      await sql`
        select id
        from public.project_snapshots
        where user_id = ${userId} and id = ${id}
        for update
      `;
      const sourceRows = await sql<ProjectSourceObjectPathRow[]>`
        select object_path
        from public.project_sources
        where user_id = ${userId} and project_id = ${id}
        for update
      `;
      const sourceFileRows = await sql<ProjectSourceObjectPathRow[]>`
        select object_path
        from public.project_source_files
        where user_id = ${userId} and project_id = ${id}
        for update
      `;
      const sourceEntryRows = await sql<ProjectSourceObjectPathRow[]>`
        select object_path
        from public.project_source_entries
        where user_id = ${userId} and project_id = ${id} and object_path is not null
        for update
      `;
      objectPaths = [
        ...new Set(
          [...sourceRows, ...sourceFileRows, ...sourceEntryRows].map(row => row.object_path)
        ),
      ];
      await this.projectAssetDeletions.queueProjectAssets(sql, { projectId: id, userId });
      await sql`
        insert into public.project_source_deletions (object_path, created_at)
        select queued.object_path, now()
        from jsonb_to_recordset(
          ${sql.json(toPostgresJson(objectPaths.map(object_path => ({ object_path }))))}
        ) as queued(object_path text)
        on conflict (object_path) do nothing
      `;
      await sql`
        delete from public.project_covers
        where user_id = ${userId} and project_id = ${id}
      `;
      await sql`
        delete from public.project_sources
        where user_id = ${userId} and project_id = ${id}
      `;
      await sql`
        delete from public.projects
        where user_id = ${userId} and id = ${id}
      `;
    });

    for (const objectPath of objectPaths) {
      await this.deleteQueuedSourceObject(objectPath);
    }
  }

  async importProject(
    userId: string,
    data: unknown,
    sourcePreparation?: SourcePreparationJobContext
  ): Promise<{ meta: SavedProjectMeta; snapshot: ProjectSnapshot }> {
    sourcePreparation?.signal.throwIfAborted();
    const snapshot = normalizeProjectSnapshot(data, true);
    return this.saveProject(userId, snapshot, { sourcePreparation });
  }

  async importProjectArchive(
    userId: string,
    bytes: Uint8Array,
    targetProjectId: ProjectId,
    sourcePreparation?: SourcePreparationJobContext
  ): Promise<{ meta: SavedProjectMeta; snapshot: ProjectSnapshot }> {
    sourcePreparation?.signal.throwIfAborted();
    const decoded = await decodeProjectBackupArchive(bytes, {
      invalidArchiveMessage: INVALID_PROJECT_BACKUP_MESSAGE,
      maxEntries: PROJECT_BACKUP_MAX_ENTRIES,
      maxManifestBytes: PROJECT_BACKUP_MAX_MANIFEST_BYTES,
      maxTotalAttachmentBytes: PROJECT_BACKUP_MAX_TOTAL_ATTACHMENT_BYTES,
    });
    sourcePreparation?.signal.throwIfAborted();
    assertValidProjectArtifactScope(decoded.project);
    const prepared = await this.projectAssetImporter.prepare({
      assets: decoded.assets,
      projectId: targetProjectId,
      snapshot: normalizeProjectSnapshot(decoded.project, true),
      userId,
    });
    try {
      return await this.saveProject(userId, prepared.snapshot, {
        importedAssets: prepared.assets,
        importedCover: decoded.cover,
        sourcePreparation,
      });
    } finally {
      try {
        await prepared.release();
      } catch (error) {
        console.warn('[Projects] Failed to release imported project asset locks.', {
          error,
          projectId: targetProjectId,
          userId,
        });
      }
    }
  }

  async exportProject(userId: string, id: ProjectId): Promise<ProjectSnapshot | null> {
    const snapshot = await this.loadProject(userId, id);
    if (!snapshot) {
      return null;
    }

    const sourceRecord = isRecord(snapshot.source) ? snapshot.source : null;
    if (sourceRecord && Array.isArray(sourceRecord.sources) && sourceRecord.sources.length > 0) {
      return attachProjectSources(snapshot, await this.loadProjectSources(userId, id));
    }
    const source = await this.loadProjectSource(userId, id);
    return source ? attachProjectSource(snapshot, source) : snapshot;
  }

  async touchProject(userId: string, id: ProjectId): Promise<void> {
    const touchedAt = timestampIso();
    const rows = await this.sql<{ id: string }[]>`
      update public.projects
      set meta = jsonb_set(
            jsonb_set(meta, '{updatedAt}', to_jsonb(${touchedAt}::text), true),
            '{lastOpenedAt}',
            to_jsonb(${touchedAt}::text),
            true
          ),
          updated_at = ${touchedAt},
          last_opened_at = ${touchedAt},
          server_updated_at = now()
      where user_id = ${userId} and id = ${id}
      returning id
    `;
    if (!rows[0]) throw new ProjectNotFoundError();
  }

  async listFolders(userId: string): Promise<LibraryFolder[]> {
    return this.listFoldersWithClient(this.sql, userId);
  }

  private async listFoldersWithClient(
    sql: PostgresMutationSql,
    userId: string
  ): Promise<LibraryFolder[]> {
    const rows = await sql<FolderRow[]>`
      select folder
      from public.library_folders
      where user_id = ${userId}
      order by parent_folder_id asc nulls first, order_index asc, id asc
    `;

    return rows.map(row => row.folder).sort((left, right) => left.order - right.order);
  }

  async listPlacements(userId: string): Promise<LibraryPlacement[]> {
    await this.ensureAllProjectPlacements(userId);
    const rows = await this.sql<PlacementRow[]>`
      select placement
      from public.library_placements
      where user_id = ${userId}
      order by folder_id asc nulls first, order_index asc, project_id asc
    `;

    return rows.map(row => row.placement).sort((left, right) => left.order - right.order);
  }

  async createFolder(
    userId: string,
    { name, parentFolderId = null }: { name: string; parentFolderId?: string | null }
  ): Promise<LibraryFolder> {
    const resolvedParentFolderId = await this.resolveFolderId(userId, parentFolderId);
    return this.sql.begin(async sql => {
      await this.lockSiblingOrders(sql, userId, [resolvedParentFolderId]);
      if (
        resolvedParentFolderId &&
        !(await this.readFolderWithClient(sql, userId, resolvedParentFolderId))
      ) {
        throw new LibrarySiblingSetChangedError();
      }
      const folders = await this.listFoldersWithClient(sql, userId);
      const now = timestampIso();
      const folder: LibraryFolder = {
        id: createFolderId(),
        name: resolveAvailableFolderName(name, folders, resolvedParentFolderId),
        parentFolderId: resolvedParentFolderId,
        createdAt: now,
        updatedAt: now,
        order: resolveNextFolderOrder(folders, resolvedParentFolderId),
      };

      await this.writeFolderWithClient(sql, userId, folder);
      return folder;
    });
  }

  async deleteFolder(userId: string, folderId: string): Promise<void> {
    const initialFolder = await this.readFolder(userId, folderId);
    if (!initialFolder) {
      return;
    }

    const initialParentFolderId = initialFolder.parentFolderId || null;

    await this.sql.begin(async sql => {
      await this.lockSiblingOrders(sql, userId, [folderId, initialParentFolderId]);
      const folder = await this.readFolderWithClient(sql, userId, folderId);
      if (!folder) {
        return;
      }
      const reparentFolderId = folder.parentFolderId || null;
      if (reparentFolderId !== initialParentFolderId) {
        throw new LibrarySiblingSetChangedError();
      }
      const touchedAt = timestampIso();
      const folders = await this.listFoldersWithClient(sql, userId);
      const placements = await this.listPlacementsWithoutRepairWithClient(sql, userId);
      for (const childFolder of folders) {
        if (childFolder.parentFolderId === folderId) {
          await this.writeFolderWithClient(sql, userId, {
            ...childFolder,
            parentFolderId: reparentFolderId,
            updatedAt: touchedAt,
          });
        }
      }

      for (const placement of placements) {
        if (placement.folderId === folderId) {
          await this.writePlacementWithClient(sql, userId, {
            ...placement,
            folderId: reparentFolderId,
            updatedAt: touchedAt,
          });
        }
      }

      await sql`
        delete from public.library_folders
        where user_id = ${userId} and id = ${folderId}
      `;
    });
  }

  async renameFolder(
    userId: string,
    folderId: string,
    name: string
  ): Promise<LibraryFolder | null> {
    const folder = await this.readFolder(userId, folderId);
    if (!folder) {
      return null;
    }

    const renamedFolder = {
      ...folder,
      name: resolveAvailableFolderName(
        name.trim() || folder.name,
        await this.listFolders(userId),
        folder.parentFolderId,
        folder.id
      ),
      updatedAt: timestampIso(),
    };
    await this.writeFolder(userId, renamedFolder);
    return renamedFolder;
  }

  async moveFolder(
    userId: string,
    folderId: string,
    parentFolderId: string | null,
    targetIndex?: number
  ): Promise<LibraryFolder | null> {
    const folder = await this.readFolder(userId, folderId);
    if (!folder) {
      return null;
    }

    const resolvedParentFolderId = await this.resolveFolderId(userId, parentFolderId);
    if (resolvedParentFolderId === folderId) {
      return folder;
    }

    const descendantIds = collectFolderDescendantIds(await this.listFolders(userId), folderId);
    if (resolvedParentFolderId && descendantIds.has(resolvedParentFolderId)) {
      return folder;
    }

    const movedFolder = {
      ...folder,
      parentFolderId: resolvedParentFolderId,
      updatedAt: timestampIso(),
    };
    const folders = (await this.listFolders(userId)).map(currentFolder =>
      currentFolder.id === folderId ? movedFolder : currentFolder
    );
    const placements = await this.listPlacements(userId);
    const destinationItems = buildOrderedSiblingItems(folders, placements, resolvedParentFolderId);
    const reorderedDestinationItems = insertMovedSiblingItems(destinationItems, targetIndex, [
      { id: folderId, kind: 'folder', value: movedFolder },
    ]);

    await this.persistSiblingOrders({
      items: reorderedDestinationItems,
      movedItems: [{ id: folderId, kind: 'folder', sourceParentFolderId: folder.parentFolderId }],
      parentFolderId: resolvedParentFolderId,
      userId,
      updatedAt: movedFolder.updatedAt,
    });
    return movedFolder;
  }

  async moveProjects(
    userId: string,
    projectIds: ProjectId[],
    folderId: string | null,
    targetIndex?: number
  ): Promise<LibraryPlacement[]> {
    const uniqueProjectIds = [...new Set(projectIds)];
    const placements = await this.listPlacements(userId);
    const folders = await this.listFolders(userId);
    const updatedAt = timestampIso();
    const resolvedFolderId = await this.resolveFolderId(userId, folderId);
    const movingProjectIds = new Set(uniqueProjectIds);
    const sourceParentFolderIdsByProjectId = new Map(
      placements
        .filter(placement => movingProjectIds.has(placement.projectId))
        .map(placement => [placement.projectId, placement.folderId])
    );
    const updatedPlacements = placements.map(placement =>
      movingProjectIds.has(placement.projectId)
        ? { ...placement, folderId: resolvedFolderId, updatedAt }
        : placement
    );
    const movedPlacementsById = new Map(
      updatedPlacements
        .filter(placement => movingProjectIds.has(placement.projectId))
        .map(placement => [placement.projectId, placement])
    );
    const movedItems = uniqueProjectIds
      .map(projectId => movedPlacementsById.get(projectId))
      .filter((placement): placement is LibraryPlacement => Boolean(placement))
      .map(placement => ({ id: placement.projectId, kind: 'project' as const, value: placement }));
    const reorderedDestinationItems = insertMovedSiblingItems(
      buildOrderedSiblingItems(folders, updatedPlacements, resolvedFolderId),
      targetIndex,
      movedItems
    );

    await this.persistSiblingOrders({
      items: reorderedDestinationItems,
      movedItems: movedItems.map(item => ({
        id: item.id,
        kind: item.kind,
        sourceParentFolderId: sourceParentFolderIdsByProjectId.get(item.id) ?? null,
      })),
      parentFolderId: resolvedFolderId,
      userId,
      updatedAt,
    });
    return projectIds
      .map(projectId => movedPlacementsById.get(projectId))
      .filter((placement): placement is LibraryPlacement => Boolean(placement));
  }

  private async prepareProjectSourceFiles(
    userId: string,
    snapshot: ProjectSnapshot,
    upload: NonNullable<ProjectSaveOptions['sourceFiles']>,
    existingSnapshot?: ProjectSnapshot | null
  ): Promise<{ prepared: PreparedProjectSource; snapshot: ProjectSnapshot }> {
    const source = isRecord(snapshot.source) ? snapshot.source : null;
    if (!source || !Array.isArray(source.sources) || upload.files.length === 0) {
      throw new Error('Source upload metadata does not match the project.');
    }
    const totalBytes = upload.files.reduce((total, file) => total + file.byteSize, 0);
    if (
      !Number.isSafeInteger(totalBytes) ||
      totalBytes < 0 ||
      totalBytes > COURSE_SOURCE_UPLOAD_LIMITS.maxTotalBytes ||
      !Number.isSafeInteger(upload.offset ?? 0) ||
      (upload.offset ?? 0) < 0 ||
      totalBytes + (upload.offset ?? 0) !== (await lstat(upload.path)).size
    ) {
      throw new Error('Source upload size does not match the project.');
    }
    let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
    const files: PreparedProjectSource['files'] = [];
    const objects: PreparedProjectSource['objects'] = [];
    const sourceIds = new Set<string>();
    let offset = upload.offset ?? 0;
    try {
      fileHandle = await open(upload.path, 'r');
      const readBuffer = Buffer.alloc(
        Math.min(totalBytes, COURSE_SOURCE_UPLOAD_LIMITS.maxFileBytes)
      );
      for (const [position, file] of upload.files.entries()) {
        const descriptor = source.sources.find(
          descriptor => isRecord(descriptor) && descriptor.id === file.id
        );
        if (
          !isRecord(descriptor) ||
          !isRecord(descriptor.file) ||
          descriptor.id !== file.id ||
          descriptor.file.name !== file.name ||
          descriptor.file.mimeType !== file.mimeType ||
          !/^source-[A-Za-z0-9._-]+$/u.test(file.id) ||
          sourceIds.has(file.id) ||
          !Number.isSafeInteger(file.byteSize) ||
          file.byteSize < 0 ||
          file.byteSize > COURSE_SOURCE_UPLOAD_LIMITS.maxFileBytes
        ) {
          throw new Error('Invalid source upload file.');
        }
        sourceIds.add(file.id);
        const bytes = readBuffer.subarray(0, file.byteSize);
        let read = 0;
        while (read < bytes.length) {
          const result = await fileHandle.read(bytes, read, bytes.length - read, offset + read);
          if (result.bytesRead === 0) throw new Error('Incomplete source upload.');
          read += result.bytesRead;
        }
        const fileOffset = offset;
        offset += bytes.length;
        const { ref: preparedRef } = prepareProjectSourceBytes(file, bytes, file.id);
        const ref = {
          ...preparedRef,
          objectPath: buildProjectSourceObjectPath(userId, snapshot.id, file.id, preparedRef.hash),
        };
        files.push({ position, ref });
        objects.push({
          byteSize: bytes.length,
          temporaryPath: upload.path,
          offset: fileOffset,
          hash: ref.hash,
          stream: true,
          mimeType: file.mimeType,
          path: ref.objectPath,
        });
      }
      const uploadedById = new Map(files.map(file => [file.ref.id, file.ref]));
      const storedSource = isRecord(existingSnapshot?.source) ? existingSnapshot.source : null;
      const storedById = new Map(
        (Array.isArray(storedSource?.sources) ? storedSource.sources : []).flatMap(descriptor =>
          isRecord(descriptor) && isRecord(descriptor.ref)
            ? [[descriptor.id, descriptor.ref] as const]
            : []
        )
      );
      if (isRecord(storedSource?.ref)) storedById.set(storedSource.ref.id, storedSource.ref);
      const orderedFiles = source.sources.map((descriptor, position) => {
        if (!isRecord(descriptor) || typeof descriptor.id !== 'string')
          throw new Error('Invalid source descriptor.');
        const uploaded = uploadedById.get(descriptor.id);
        if (uploaded) return { position, ref: uploaded };
        const stored = storedById.get(descriptor.id);
        if (
          !stored ||
          !isRecord(descriptor.ref) ||
          ['id', 'hash', 'byteSize', 'name', 'mimeType', 'objectPath'].some(
            key => stored[key] !== (descriptor.ref as Record<string, unknown>)[key]
          )
        )
          throw new Error('Retained source is not owned by this project.');
        return { position, ref: stored as unknown as ProjectSourceRef };
      });
      const primaryRef = orderedFiles[0].ref;
      const prepared: PreparedProjectSource = {
        archiveEntries: [],
        files: orderedFiles,
        objects,
        primaryRef,
        sourceKind: 'file',
      };
      return {
        prepared,
        snapshot: detachProjectSources(
          snapshot,
          orderedFiles.map(file => file.ref)
        ),
      };
    } finally {
      await fileHandle?.close();
    }
  }

  private async prepareProjectSourceWrite(
    userId: string,
    snapshot: ProjectSnapshot,
    sourceFile?: ProjectSaveOptions['sourceFile']
  ): Promise<{ prepared: PreparedProjectSource; snapshot: ProjectSnapshot } | null> {
    const embeddedSources = readEmbeddedProjectSources(snapshot);
    if (embeddedSources.length > 0) {
      const sourceIds = new Set<string>();
      const files = embeddedSources.map(source => {
        if (
          !/^source-[A-Za-z0-9._-]+$/u.test(source.id) ||
          sourceIds.has(source.id) ||
          !source.file.data
        ) {
          throw new Error('Project source set is invalid.');
        }
        sourceIds.add(source.id);
        const { bytes, ref: preparedRef } = prepareProjectSource(source.file, source.id);
        const ref: ProjectSourceRef = {
          ...preparedRef,
          objectPath: buildProjectSourceObjectPath(
            userId,
            snapshot.id,
            source.id,
            preparedRef.hash
          ),
        };
        return {
          bytes,
          position: source.position,
          ref,
        };
      });
      const primary = files[0];
      if (!primary) {
        throw new Error('Primary project source is missing.');
      }
      const prepared: PreparedProjectSource = {
        archiveEntries: [],
        files: files.map(source => ({ position: source.position, ref: source.ref })),
        objects: files.map(source => ({
          byteSize: source.bytes.byteLength,
          bytes: source.bytes,
          mimeType: source.ref.mimeType,
          path: source.ref.objectPath,
        })),
        primaryRef: primary.ref,
        sourceKind: 'file',
      };
      const refs = files.map(source => source.ref);
      return {
        prepared,
        snapshot: detachProjectSources(snapshot, refs),
      };
    }

    const embeddedSource = readEmbeddedProjectSource(snapshot);
    if (!sourceFile && !embeddedSource) {
      return null;
    }
    const snapshotSource = isRecord(snapshot.source) ? snapshot.source : null;
    const snapshotFile = isRecord(snapshotSource?.file) ? snapshotSource.file : null;
    if (
      sourceFile &&
      (snapshotSource?.kind !== 'archive' ||
        snapshotFile?.name !== sourceFile.name ||
        snapshotFile.mimeType !== sourceFile.mimeType ||
        snapshotFile.data !== '')
    ) {
      throw new Error('Binary archive metadata does not match the project source.');
    }
    const source = sourceFile
      ? { data: '', mimeType: sourceFile.mimeType, name: sourceFile.name }
      : embeddedSource;
    if (!source) {
      throw new Error('Project source is missing.');
    }
    if (sourceFile?.path) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(sourceFile.path)) hash.update(chunk);
      const ref: ProjectSourceRef = {
        id:
          typeof snapshotFile?.sourceId === 'string'
            ? snapshotFile.sourceId
            : `source-${hash.copy().digest('hex').slice(0, 24)}`,
        hash: hash.digest('hex'),
        byteSize: (await lstat(sourceFile.path)).size,
        name: sourceFile.name,
        mimeType: sourceFile.mimeType,
        objectPath: '',
      };
      ref.objectPath = buildProjectSourceObjectPath(userId, snapshot.id, ref.id, ref.hash);
      const prepared = await this.prepareStoredProjectSource(
        userId,
        snapshot.id,
        source,
        sourceFile.path,
        ref
      );
      return {
        prepared,
        snapshot: this.applyPreparedArchiveIndex(detachProjectSource(snapshot, ref), prepared),
      };
    }
    const { bytes, ref: preparedRef } = sourceFile
      ? prepareProjectSourceBytes(
          source,
          sourceFile.bytes as Uint8Array,
          typeof snapshotFile?.sourceId === 'string' ? snapshotFile.sourceId : undefined
        )
      : prepareProjectSource(source, source.sourceId);
    const ref: ProjectSourceRef = {
      ...preparedRef,
      objectPath: buildProjectSourceObjectPath(
        userId,
        snapshot.id,
        preparedRef.id,
        preparedRef.hash
      ),
    };
    const prepared = await this.prepareStoredProjectSource(userId, snapshot.id, source, bytes, ref);
    const detachedSnapshot = detachProjectSource(snapshot, ref);
    if (prepared.sourceKind === 'archive') {
      if (!isRecord(detachedSnapshot.source)) {
        throw new Error('Detached archive source is missing.');
      }
      detachedSnapshot.source = {
        ...detachedSnapshot.source,
        index: this.buildProjectSourceArchiveIndex(prepared.archiveEntries, ref),
      };
    }
    return {
      prepared,
      snapshot: detachedSnapshot,
    };
  }

  private buildProjectSourceArchiveIndex(
    entries: ReadonlyArray<
      Omit<
        Pick<
          ProjectSourceArchiveEntryMetadata,
          | 'byte_size'
          | 'content_kind'
          | 'kind'
          | 'path'
          | 'preview'
          | 'source_hash'
          | 'warning_reason'
        >,
        'byte_size'
      > & { byte_size: number | string | null }
    >,
    version: Pick<ProjectSourceRef, 'hash' | 'id'>
  ): ProjectSourceArchiveIndex {
    const archiveEntries = entries
      .map(entry =>
        entry.kind === 'directory'
          ? { kind: 'directory' as const, path: entry.path }
          : {
              byteSize: Number(entry.byte_size),
              contentKind: entry.content_kind as 'binary' | 'text',
              hash: entry.source_hash as string,
              kind: 'file' as const,
              path: entry.path,
              ...(entry.preview === null ? {} : { preview: entry.preview }),
              ...(entry.warning_reason ? { warningReason: entry.warning_reason } : {}),
            }
      )
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    return {
      entries: archiveEntries,
      version: {
        representationHash: createHash('sha256')
          .update(JSON.stringify(archiveEntries))
          .digest('hex'),
        sourceHash: version.hash,
        sourceId: version.id,
      },
    };
  }

  private buildProjectSourceArchiveIndexFromRows(
    rows: readonly ProjectSourceArchiveIndexRow[]
  ): ProjectSourceArchiveIndex | null {
    const source = rows[0];
    if (source?.source_kind !== 'archive') {
      return null;
    }
    const entries = rows.flatMap(row =>
      row.path === null || row.kind === null
        ? []
        : [
            {
              byte_size: row.byte_size,
              content_kind: row.content_kind,
              kind: row.kind,
              path: row.path,
              preview: row.preview,
              source_hash: row.source_hash,
              warning_reason: row.warning_reason,
            },
          ]
    );
    return this.buildProjectSourceArchiveIndex(entries, {
      hash: source.archive_source_hash,
      id: source.archive_source_id,
    });
  }

  private async canonicalizeDetachedProjectSource(
    sql: ProjectTransactionSql,
    userId: string,
    snapshot: ProjectSnapshot
  ): Promise<ProjectSnapshot> {
    const source = isRecord(snapshot.source) ? snapshot.source : null;
    if (!source || typeof source.kind !== 'string') {
      throw new Error('Detached project source is invalid.');
    }
    const primaryRows = await measureRequestPhase(
      'query',
      () => sql<ProjectSourceMetadataRow[]>`
      select
        source_id,
        source_kind,
        name,
        mime_type,
        source_hash,
        byte_size,
        object_path
      from public.project_sources
      where user_id = ${userId} and project_id = ${snapshot.id}
      for update
    `
    );
    const primaryRow = primaryRows[0];
    if (!primaryRow) {
      throw new Error('Detached project source has no stored metadata.');
    }

    if (Array.isArray(source.sources) && source.sources.length > 0) {
      if (primaryRow.source_kind !== 'file') {
        throw new Error('Detached project source kind does not match stored metadata.');
      }
      const fileRows = await measureRequestPhase(
        'query',
        () => sql<ProjectSourceFileRow[]>`
        select
          source_id,
          position,
          name,
          mime_type,
          source_hash,
          byte_size,
          object_path
        from public.project_source_files
        where user_id = ${userId} and project_id = ${snapshot.id}
        order by position
        for update
      `
      );
      const refs = fileRows.map(row => this.readProjectSourceRef(row));
      if (
        refs.length !== source.sources.length ||
        !this.sourceMetadataMatchesRef(primaryRow, refs[0])
      ) {
        throw new Error('Detached project source set does not match stored metadata.');
      }
      return detachProjectSources(snapshot, refs);
    }

    const expectedSourceKind = source.kind === 'archive' ? 'archive' : 'file';
    if (primaryRow.source_kind !== expectedSourceKind) {
      throw new Error('Detached project source kind does not match stored metadata.');
    }
    const ref = this.readProjectSourceRef(primaryRow);
    const submittedRef = isRecord(source.ref) ? source.ref : null;
    if (submittedRef?.id !== ref.id) {
      throw new Error('Detached project source identity does not match stored metadata.');
    }
    if (isRecord(source.file) && typeof source.file.sourceId === 'string') {
      if (source.file.sourceId !== ref.id) {
        throw new Error('Detached project source identity does not match stored metadata.');
      }
    }
    const detachedSnapshot = detachProjectSource(snapshot, ref);
    if (expectedSourceKind !== 'archive') {
      return detachedSnapshot;
    }
    const entryRows = await measureRequestPhase(
      'query',
      () => sql<ProjectSourceArchiveEntryRow[]>`
      select
        path,
        kind,
        content_kind,
        source_hash,
        byte_size,
        preview,
        warning_reason
      from public.project_source_entries
      where user_id = ${userId} and project_id = ${snapshot.id}
      order by path
      for update
    `
    );
    if (!isRecord(detachedSnapshot.source)) {
      throw new Error('Detached archive source is missing.');
    }
    detachedSnapshot.source = {
      ...detachedSnapshot.source,
      index: this.buildProjectSourceArchiveIndex(entryRows, ref),
    };
    return detachedSnapshot;
  }

  private readProjectSourceRef(
    row: ProjectSourceMetadataRow | ProjectSourceFileRow
  ): ProjectSourceRef {
    const byteSize = Number(row.byte_size);
    if (!Number.isSafeInteger(byteSize) || byteSize < 0) {
      throw new Error('Stored project source size is invalid.');
    }
    return {
      byteSize,
      hash: row.source_hash,
      id: row.source_id,
      mimeType: row.mime_type,
      name: row.name,
      objectPath: row.object_path,
    };
  }

  private async detachUnchangedEmbeddedSource(
    userId: string,
    snapshot: ProjectSnapshot,
    authoritativeSnapshot: ProjectSnapshot
  ): Promise<ProjectSnapshot> {
    const embeddedSources = readEmbeddedProjectSources(snapshot);
    if (embeddedSources.length > 0) {
      const refs = embeddedSources.map(source => {
        const { ref } = prepareProjectSource(source.file, source.id);
        return {
          ...ref,
          objectPath: buildProjectSourceObjectPath(userId, snapshot.id, source.id, ref.hash),
        };
      });
      const [primaryRows, fileRows] = await Promise.all([
        this.queryProject(
          sql => sql<ProjectSourceMetadataRow[]>`
          select
            source_id,
            source_kind,
            name,
            mime_type,
            source_hash,
            byte_size,
            object_path
          from public.project_sources
          where user_id = ${userId} and project_id = ${snapshot.id}
          limit 1
        `
        ),
        this.queryProject(
          sql => sql<ProjectSourceFileRow[]>`
          select
            source_id,
            position,
            name,
            mime_type,
            source_hash,
            byte_size,
            object_path
          from public.project_source_files
          where user_id = ${userId} and project_id = ${snapshot.id}
          order by position
        `
        ),
      ]);
      const primary = primaryRows[0];
      if (
        primary?.source_kind !== 'file' ||
        refs.length !== fileRows.length ||
        !refs.every((ref, position) =>
          this.sourceMetadataMatchesRef(fileRows[position], ref, position)
        ) ||
        !this.sourceMetadataMatchesRef(primary, refs[0])
      ) {
        return snapshot;
      }
      return detachProjectSources(snapshot, refs);
    }

    const embeddedSource = readEmbeddedProjectSource(snapshot);
    if (!embeddedSource) {
      return snapshot;
    }
    const { ref: preparedRef } = prepareProjectSource(embeddedSource, embeddedSource.sourceId);
    const ref: ProjectSourceRef = {
      ...preparedRef,
      objectPath: buildProjectSourceObjectPath(
        userId,
        snapshot.id,
        preparedRef.id,
        preparedRef.hash
      ),
    };
    const rows = await this.queryProject(
      sql => sql<ProjectSourceMetadataRow[]>`
      select
        source_id,
        source_kind,
        name,
        mime_type,
        source_hash,
        byte_size,
        object_path
      from public.project_sources
      where user_id = ${userId} and project_id = ${snapshot.id}
      limit 1
    `
    );
    const expectedSourceKind =
      isRecord(snapshot.source) && snapshot.source.kind === 'archive' ? 'archive' : 'file';
    if (
      rows[0]?.source_kind !== expectedSourceKind ||
      !this.sourceMetadataMatchesRef(rows[0], ref)
    ) {
      return snapshot;
    }
    const detachedSnapshot = detachProjectSource(snapshot, ref);
    if (
      expectedSourceKind === 'archive' &&
      isRecord(detachedSnapshot.source) &&
      isRecord(authoritativeSnapshot.source) &&
      isRecord(authoritativeSnapshot.source.index)
    ) {
      detachedSnapshot.source = {
        ...detachedSnapshot.source,
        index: authoritativeSnapshot.source.index,
      };
    }
    return detachedSnapshot;
  }

  private sourceMetadataMatchesRef(
    row: ProjectSourceMetadataRow | ProjectSourceFileRow | undefined,
    ref: ProjectSourceRef,
    position?: number
  ): boolean {
    const byteSize = row ? Number(row.byte_size) : Number.NaN;
    return Boolean(
      row &&
        Number.isSafeInteger(byteSize) &&
        byteSize >= 0 &&
        (!('position' in row) || position === undefined || row.position === position) &&
        row.source_id === ref.id &&
        row.source_hash === ref.hash &&
        byteSize === ref.byteSize &&
        row.name === ref.name &&
        row.mime_type === ref.mimeType &&
        row.object_path === ref.objectPath
    );
  }

  private async writePreparedProjectSource(
    sql: ProjectTransactionSql,
    userId: string,
    projectId: string,
    prepared: PreparedProjectSource
  ): Promise<string[]> {
    const existingPrimaryRows = await measureRequestPhase(
      'query',
      () => sql<ProjectSourceObjectPathRow[]>`
      select object_path
      from public.project_sources
      where user_id = ${userId} and project_id = ${projectId}
      for update
    `
    );
    const existingFileRows = await measureRequestPhase(
      'query',
      () => sql<ProjectSourceObjectPathRow[]>`
      select object_path
      from public.project_source_files
      where user_id = ${userId} and project_id = ${projectId}
      for update
    `
    );
    const existingEntryRows = await measureRequestPhase(
      'query',
      () => sql<ProjectSourceObjectPathRow[]>`
      select object_path
      from public.project_source_entries
      where user_id = ${userId}
        and project_id = ${projectId}
        and object_path is not null
      for update
    `
    );
    const primary = prepared.primaryRef;
    const representationHash =
      prepared.sourceKind === 'archive'
        ? this.buildProjectSourceArchiveIndex(prepared.archiveEntries, primary).version
            .representationHash
        : null;
    await measureRequestPhase(
      'query',
      () => sql`
      insert into public.project_sources
        (
          user_id,
          project_id,
          source_id,
          source_hash,
          name,
          mime_type,
          byte_size,
          object_path,
          source_kind,
          representation_hash,
          updated_at
        )
      values
        (
          ${userId},
          ${projectId},
          ${primary.id},
          ${primary.hash},
          ${primary.name},
          ${primary.mimeType},
          ${primary.byteSize},
          ${primary.objectPath},
          ${prepared.sourceKind},
          ${representationHash},
          now()
        )
      on conflict (user_id, project_id) do update set
        source_id = excluded.source_id,
        source_hash = excluded.source_hash,
        name = excluded.name,
        mime_type = excluded.mime_type,
        byte_size = excluded.byte_size,
        object_path = excluded.object_path,
        source_kind = excluded.source_kind,
        representation_hash = excluded.representation_hash,
        updated_at = excluded.updated_at
    `
    );
    await measureRequestPhase(
      'query',
      () => sql`
      delete from public.project_source_entries
      where user_id = ${userId} and project_id = ${projectId}
    `
    );
    await measureRequestPhase(
      'query',
      () => sql`
      delete from public.project_source_files
      where user_id = ${userId} and project_id = ${projectId}
    `
    );
    const newObjectPaths = [
      ...new Set([
        prepared.primaryRef.objectPath,
        ...prepared.files.map(file => file.ref.objectPath),
        ...prepared.objects.map(object => object.path),
      ]),
    ];
    const newObjectPathSet = new Set(newObjectPaths);
    await measureRequestPhase(
      'query',
      () => sql`
      delete from public.project_source_deletions
      where object_path in (
        select source.object_path
        from jsonb_to_recordset(
          ${sql.json(toPostgresJson(newObjectPaths.map(object_path => ({ object_path }))))}
        ) as source(object_path text)
      )
    `
    );
    if (prepared.files.length > 0) {
      await measureRequestPhase(
        'query',
        () => sql`
        insert into public.project_source_files
          (
            user_id,
            project_id,
            source_id,
            source_hash,
            name,
            mime_type,
            byte_size,
            object_path,
            position
          )
        select
          ${userId},
          ${projectId},
          source.source_id,
          source.source_hash,
          source.name,
          source.mime_type,
          source.byte_size,
          source.object_path,
          source.position
        from jsonb_to_recordset(
          ${sql.json(
            toPostgresJson(
              prepared.files.map(source => ({
                byte_size: source.ref.byteSize,
                mime_type: source.ref.mimeType,
                name: source.ref.name,
                object_path: source.ref.objectPath,
                position: source.position,
                source_hash: source.ref.hash,
                source_id: source.ref.id,
              }))
            )
          )}
        ) as source(
          source_id text,
          source_hash text,
          name text,
          mime_type text,
          byte_size bigint,
          object_path text,
          position integer
        )
      `
      );
    }
    if (prepared.archiveEntries.length > 0) {
      await measureRequestPhase(
        'query',
        () => sql`
        insert into public.project_source_entries
          (
            user_id,
            project_id,
            path,
            kind,
            content_kind,
            source_hash,
            byte_size,
            preview,
            warning_reason,
            object_path
          )
        select
          ${userId},
          ${projectId},
          entry.path,
          entry.kind,
          entry.content_kind,
          entry.source_hash,
          entry.byte_size,
          entry.preview,
          entry.warning_reason,
          entry.object_path
        from jsonb_to_recordset(
          ${sql.json(toPostgresJson(prepared.archiveEntries))}
        ) as entry(
          path text,
          kind text,
          content_kind text,
          source_hash text,
          byte_size bigint,
          preview text,
          warning_reason text,
          object_path text
        )
      `
      );
    }

    const replacedObjectPaths = [
      ...new Set(
        [...existingPrimaryRows, ...existingFileRows, ...existingEntryRows].map(
          row => row.object_path
        )
      ),
    ].filter(path => !newObjectPathSet.has(path));
    if (replacedObjectPaths.length > 0) {
      await measureRequestPhase(
        'query',
        () => sql`
        insert into public.project_source_deletions (object_path, created_at)
        select queued.object_path, now()
        from jsonb_to_recordset(
          ${sql.json(toPostgresJson(replacedObjectPaths.map(object_path => ({ object_path }))))}
        ) as queued(object_path text)
        on conflict (object_path) do nothing
      `
      );
    }
    return replacedObjectPaths;
  }

  private async prepareStoredProjectSource(
    userId: string,
    projectId: string,
    source: ProjectSourceFile,
    sourceBytes: Uint8Array | string,
    ref: ProjectSourceRef
  ): Promise<PreparedProjectSource> {
    const originalPath = buildProjectSourceObjectPath(userId, projectId, ref.id, ref.hash);
    const objects: PreparedProjectSource['objects'] = [
      {
        byteSize: ref.byteSize,
        ...(typeof sourceBytes === 'string'
          ? { temporaryPath: sourceBytes, hash: ref.hash, stream: true }
          : { bytes: sourceBytes }),
        mimeType: source.mimeType,
        path: originalPath,
      },
    ];
    if (!this.isArchiveSource(source)) {
      return {
        archiveEntries: [],
        files: [{ position: 0, ref }],
        objects,
        primaryRef: ref,
        sourceKind: 'file',
      };
    }
    assertSourceArchiveCompressedSize(ref.byteSize);

    const admission = acquireSourceArchivePreparationAdmission(userId);
    try {
      const temporaryDirectory = await mkdtemp(
        path.join(os.tmpdir(), SOURCE_PREPARATION_TMP_PREFIX)
      );
      activeSourcePreparationDirectories.add(temporaryDirectory);
      const prepared: PreparedProjectSource = {
        archiveEntries: [],
        files: [],
        objects,
        primaryRef: ref,
        releaseAdmission: admission.release,
        sourceKind: 'archive',
        temporaryDirectory,
      };
      let fileIndex = 0;
      let hasUsableText = false;
      try {
        for await (const entry of streamSourceArchive(sourceBytes, PROJECT_SOURCE_ARCHIVE_LIMITS)) {
          if (entry.kind === 'directory') {
            prepared.archiveEntries.push({
              byte_size: null,
              content_kind: null,
              kind: entry.kind,
              object_path: null,
              path: entry.path,
              preview: null,
              source_hash: null,
              warning_reason: null,
            });
            continue;
          }
          const objectPath = buildProjectSourceEntryObjectPath(
            userId,
            projectId,
            prepared.primaryRef.id,
            prepared.primaryRef.hash,
            entry.path,
            entry.hash
          );
          const temporaryPath = path.join(
            temporaryDirectory,
            fileIndex.toString().padStart(5, '0')
          );
          fileIndex += 1;
          hasUsableText ||= Boolean(entry.text?.trim());
          await writeFile(temporaryPath, entry.content);
          prepared.archiveEntries.push({
            byte_size: entry.byteSize,
            content_kind: entry.text === undefined ? 'binary' : 'text',
            kind: entry.kind,
            object_path: objectPath,
            path: entry.path,
            preview: entry.preview ?? null,
            source_hash: entry.hash,
            warning_reason: entry.warningReason ?? null,
          });
          prepared.objects.push({
            byteSize: entry.byteSize,
            mimeType: entry.text === undefined ? 'application/octet-stream' : 'text/plain',
            path: objectPath,
            temporaryPath,
          });
        }
        if (!hasUsableText) {
          throw new SourceArchiveUnusableError(
            prepared.archiveEntries.flatMap(entry =>
              entry.warning_reason ? [{ path: entry.path, reason: entry.warning_reason }] : []
            )
          );
        }
        return prepared;
      } catch (error) {
        try {
          await rm(temporaryDirectory, { force: true, recursive: true }).catch(() => undefined);
        } finally {
          activeSourcePreparationDirectories.delete(temporaryDirectory);
        }
        throw error;
      }
    } catch (error) {
      admission.release();
      throw error;
    }
  }

  private async uploadPreparedProjectSource({
    sql,
    storage,
    prepared,
    uploadedObjectPaths,
    lockedObjectPaths,
    context,
  }: {
    sql: postgres.ReservedSql;
    storage: ProjectSourceObjectStorage;
    prepared: PreparedProjectSource;
    uploadedObjectPaths: string[];
    lockedObjectPaths: string[];
    context?: SourcePreparationJobContext;
  }): Promise<void> {
    let completed = 0;
    const names = new Map(prepared.files.map(file => [file.ref.objectPath, file.ref.name]));
    const inFlight = new Set<Promise<void>>();
    let inFlightBytes = 0;
    let uploadFailure: unknown;
    const sourceLockKeys = [
      ...new Set(prepared.objects.map(object => this.getProjectSourceLockKey(object.path))),
    ].sort(compareLockKeysByCodeUnit);
    await this.lockProjectSourceObjectPathsSession(sql, sourceLockKeys);
    lockedObjectPaths.push(...sourceLockKeys);

    const waitForCapacity = async (byteSize: number) => {
      if (uploadFailure) {
        throw uploadFailure;
      }
      while (
        inFlight.size >= SOURCE_UPLOAD_MAX_CONCURRENCY ||
        (inFlightBytes > 0 && inFlightBytes + byteSize > SOURCE_UPLOAD_MAX_IN_FLIGHT_BYTES)
      ) {
        await Promise.race(inFlight);
        if (uploadFailure) {
          throw uploadFailure;
        }
      }
    };

    const scheduleUpload = async (object: PreparedProjectSource['objects'][number]) => {
      await waitForCapacity(object.byteSize);
      context?.signal.throwIfAborted();
      inFlightBytes += object.byteSize;
      let bytes: Uint8Array | ProjectSourceDiskFile;
      try {
        bytes = object.stream
          ? {
              path: object.temporaryPath as string,
              byteSize: object.byteSize,
              offset: object.offset,
            }
          : (object.bytes ?? new Uint8Array(await readFile(object.temporaryPath)));
      } catch (error) {
        inFlightBytes -= object.byteSize;
        throw error;
      }
      const task = this.uploadSourceObject(storage, object.path, bytes, {
        byteSize: object.byteSize,
        hash:
          object.hash ??
          createHash('sha256')
            .update(bytes as Uint8Array)
            .digest('hex'),
        mimeType: object.mimeType,
      })
        .then(uploaded => {
          if (uploaded) {
            uploadedObjectPaths.push(object.path);
          }
          completed += 1;
          context?.reportProgress({
            step: 'persistence',
            completed,
            total: prepared.objects.length,
            documentName: names.get(object.path),
          });
        })
        .catch(error => {
          uploadFailure ??= error;
        })
        .finally(() => {
          inFlight.delete(task);
          inFlightBytes -= object.byteSize;
          if (context) collectReleasedSourceMemory();
        });
      inFlight.add(task);
    };

    try {
      const orderedObjects = [...prepared.objects].sort((left, right) =>
        left.path.localeCompare(right.path)
      );
      if (prepared.sourceKind === 'archive') {
        const originalObjectIndex = orderedObjects.findIndex(
          object => object.path === prepared.primaryRef.objectPath
        );
        if (originalObjectIndex < 0) {
          throw new Error('Prepared source archive is missing its original object.');
        }
        const originalObject = orderedObjects.splice(
          originalObjectIndex,
          1
        )[0] as PreparedProjectSourceObject;
        await scheduleUpload(originalObject);
        await Promise.all(inFlight);
        if (uploadFailure) {
          throw uploadFailure;
        }
      }
      for (const object of orderedObjects) {
        await scheduleUpload(object);
      }
    } finally {
      await Promise.all(inFlight);
    }
    if (uploadFailure) {
      throw uploadFailure;
    }
    context?.signal.throwIfAborted();
  }

  private applyPreparedArchiveIndex(
    snapshot: ProjectSnapshot,
    prepared: PreparedProjectSource
  ): ProjectSnapshot {
    if (prepared.sourceKind !== 'archive') {
      return snapshot;
    }
    if (!isRecord(snapshot.source)) {
      throw new Error('Detached archive source is missing.');
    }
    return {
      ...snapshot,
      source: {
        ...snapshot.source,
        index: this.buildProjectSourceArchiveIndex(prepared.archiveEntries, prepared.primaryRef),
      },
    };
  }

  private async lockProjectSourceObjectPathsSession(
    sql: postgres.ReservedSql,
    lockKeys: readonly string[]
  ): Promise<void> {
    if (lockKeys.length === 0) {
      return;
    }
    await measureRequestPhase(
      'query',
      () => sql`
      select pg_advisory_lock(hashtextextended(locked.lock_key, 0))
      from (
        select source.lock_key
        from jsonb_to_recordset(
          ${sql.json(toPostgresJson(lockKeys.map(lock_key => ({ lock_key }))))}
        ) as source(lock_key text)
        order by source.lock_key
      ) as locked
    `
    );
  }

  private async runReservedTransaction<T>(
    sql: postgres.ReservedSql,
    operation: (sql: ProjectTransactionSql) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    await measureRequestPhase('query', () => sql.unsafe('begin'));
    try {
      const result = await operation(sql);
      signal?.throwIfAborted();
      await measureRequestPhase('query', () => sql.unsafe('commit'));
      return result;
    } catch (error) {
      await measureRequestPhase('query', () => sql.unsafe('rollback'));
      throw error;
    }
  }

  private async unlockProjectSourceObjectPathsSession(
    sql: postgres.ReservedSql,
    objectPaths: readonly string[]
  ): Promise<void> {
    if (objectPaths.length === 0) {
      return;
    }
    await measureRequestPhase(
      'query',
      () => sql`
      select pg_advisory_unlock(hashtextextended(locked.lock_key, 0))
      from (
        select source.lock_key
        from jsonb_to_recordset(
          ${sql.json(toPostgresJson(objectPaths.map(lock_key => ({ lock_key }))))}
        ) as source(lock_key text)
        order by source.lock_key desc
      ) as locked
    `
    );
  }

  private isArchiveSource(source: ProjectSourceFile): boolean {
    return (
      ZIP_SOURCE_MIME_TYPES.has(source.mimeType.toLowerCase()) ||
      source.name.toLowerCase().endsWith('.zip')
    );
  }

  private getSourceStorage(): ProjectSourceObjectStorage {
    this.sourceStorage ??= new SupabaseProjectSourceStorage({
      serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
      supabaseUrl: process.env.SUPABASE_URL || '',
    });
    return this.sourceStorage;
  }

  private async uploadSourceObject(
    storage: ProjectSourceObjectStorage,
    objectPath: string,
    bytes: Uint8Array | ProjectSourceDiskFile,
    ref: Pick<ProjectSourceRef, 'byteSize' | 'hash' | 'mimeType'>
  ): Promise<boolean> {
    try {
      await storage.upload(objectPath, bytes, ref.mimeType);
      return true;
    } catch (error) {
      if (
        !(error instanceof ProjectSourceStorageError) ||
        (error.status !== 400 && error.status !== 409)
      ) {
        throw error;
      }

      await storage.download(objectPath, {
        byteSize: ref.byteSize,
        hash: ref.hash,
      });
      return false;
    }
  }

  private async deleteUploadedSourcesAfterFailure(
    storage: ProjectSourceObjectStorage,
    objectPaths: readonly string[]
  ): Promise<void> {
    try {
      await this.sql.begin(async sql => {
        await this.lockProjectSourceObjectPaths(sql, objectPaths);
        for (const objectPath of objectPaths) {
          try {
            if (await this.isProjectSourceObjectReferenced(sql, objectPath)) {
              continue;
            }
            await storage.delete(objectPath);
          } catch (error) {
            await measureRequestPhase(
              'query',
              () => sql`
              insert into public.project_source_deletions (object_path, created_at)
              values (${objectPath}, now())
              on conflict (object_path) do nothing
            `
            );
            console.warn('[Projects] Failed to clean up an uncommitted source object.', {
              code: error instanceof ProjectSourceStorageError ? error.code : 'unknown',
              objectPath,
            });
          }
        }
      });
    } catch (error) {
      console.warn('[Projects] Failed to lock uncommitted source objects for cleanup.', {
        code: error instanceof ProjectSourceStorageError ? error.code : 'unknown',
      });
    }
  }

  private async lockProjectSourceObjectPaths(
    sql: postgres.TransactionSql,
    objectPaths: readonly string[]
  ): Promise<void> {
    const orderedLockKeys = [
      ...new Set(objectPaths.map(objectPath => this.getProjectSourceLockKey(objectPath))),
    ].sort(compareLockKeysByCodeUnit);
    if (orderedLockKeys.length === 0) {
      return;
    }
    await measureRequestPhase(
      'query',
      () => sql`
      select pg_advisory_xact_lock(hashtextextended(locked.lock_key, 0))
      from (
        select source.lock_key
        from jsonb_to_recordset(
          ${sql.json(toPostgresJson(orderedLockKeys.map(lock_key => ({ lock_key }))))}
        ) as source(lock_key text)
        order by source.lock_key
      ) as locked
    `
    );
  }

  private getProjectSourceLockKey(objectPath: string): string {
    const entrySegmentIndex = objectPath.indexOf(SOURCE_ENTRY_PATH_SEGMENT);
    if (entrySegmentIndex >= 0) {
      return objectPath.slice(0, entrySegmentIndex);
    }
    return objectPath.endsWith(SOURCE_ORIGINAL_PATH_SUFFIX)
      ? objectPath.slice(0, -SOURCE_ORIGINAL_PATH_SUFFIX.length)
      : objectPath;
  }

  private async drainQueuedSourceDeletions(): Promise<void> {
    let rows: ProjectSourceObjectPathRow[];
    try {
      rows = await this.queryProject(
        sql => sql<ProjectSourceObjectPathRow[]>`
        select object_path
        from public.project_source_deletions
        order by created_at, object_path
        limit ${SOURCE_DELETION_DRAIN_LIMIT}
      `
      );
    } catch (error) {
      console.warn('[Projects] Failed to read queued source deletions.', {
        code: error instanceof ProjectSourceStorageError ? error.code : 'unknown',
      });
      return;
    }

    for (const row of rows) {
      await this.deleteQueuedSourceObject(row.object_path);
    }
  }

  private startQueuedSourceDeletionDrain(): void {
    if (this.sourceDeletionDrainPromise) {
      return;
    }
    this.sourceDeletionDrainPromise = this.drainQueuedSourceDeletions().finally(() => {
      this.sourceDeletionDrainPromise = undefined;
    });
  }

  private async isProjectSourceObjectReferenced(
    sql: PostgresMutationSql,
    objectPath: string
  ): Promise<boolean> {
    const rows = await measureRequestPhase(
      'query',
      () => sql<Array<{ found: number }>>`
      select 1 as found
      from (
        select object_path from public.project_sources
        union all
        select object_path from public.project_source_files
        union all
        select object_path
        from public.project_source_entries
        where object_path is not null
      ) as referenced_source
      where referenced_source.object_path = ${objectPath}
      limit 1
    `
    );
    return Boolean(rows[0]);
  }

  private async deleteQueuedSourceObject(objectPath: string): Promise<void> {
    try {
      await this.sql.begin(async sql => {
        await this.lockProjectSourceObjectPaths(sql, [objectPath]);
        if (await this.isProjectSourceObjectReferenced(sql, objectPath)) {
          await measureRequestPhase(
            'query',
            () => sql`
            delete from public.project_source_deletions
            where object_path = ${objectPath}
          `
          );
          return;
        }
        await this.getSourceStorage().delete(objectPath);
        await measureRequestPhase(
          'query',
          () => sql`
          delete from public.project_source_deletions
          where object_path = ${objectPath}
        `
        );
      });
    } catch (error) {
      console.warn('[Projects] Source object deletion remains queued.', {
        code: error instanceof ProjectSourceStorageError ? error.code : 'unknown',
        objectPath,
      });
    }
  }

  private async readProjectMeta(userId: string, id: ProjectId): Promise<SavedProjectMeta | null> {
    const rows = await this.queryProject(
      sql => sql<ProjectMetaRow[]>`
      select meta, revision
      from public.projects
      where user_id = ${userId} and id = ${id}
      limit 1
    `
    );

    return rows[0] ? mergeProjectMetaRow(rows[0]) : null;
  }

  private async deleteExpiredProjectImportDiagnostics(
    sql: PostgresMutationSql = this.sql
  ): Promise<void> {
    await sql`
      delete from public.project_import_diagnostics
      where created_at < now() - ${PROJECT_IMPORT_DIAGNOSTIC_RETENTION_DAYS} * interval '1 day'
    `;
  }

  private async readFolder(userId: string, folderId: string): Promise<LibraryFolder | null> {
    return this.readFolderWithClient(this.sql, userId, folderId);
  }

  private async readFolderWithClient(
    sql: PostgresMutationSql,
    userId: string,
    folderId: string
  ): Promise<LibraryFolder | null> {
    const rows = await sql<FolderRow[]>`
      select folder
      from public.library_folders
      where user_id = ${userId} and id = ${folderId}
      limit 1
    `;

    return rows[0]?.folder ?? null;
  }

  private async writeFolder(userId: string, folder: LibraryFolder): Promise<void> {
    await this.writeFolderWithClient(this.sql, userId, folder);
  }

  private async writeFolderWithClient(
    sql: PostgresMutationSql,
    userId: string,
    folder: LibraryFolder
  ): Promise<void> {
    await sql`
      insert into public.library_folders
        (user_id, id, folder, parent_folder_id, order_index, updated_at)
      values
        (${userId}, ${folder.id}, ${sql.json(toPostgresJson(folder))}, ${folder.parentFolderId}, ${folder.order}, ${folder.updatedAt})
      on conflict (user_id, id) do update set
        folder = excluded.folder,
        parent_folder_id = excluded.parent_folder_id,
        order_index = excluded.order_index,
        updated_at = excluded.updated_at
    `;
  }

  private async writePlacementWithClient(
    sql: PostgresMutationSql,
    userId: string,
    placement: LibraryPlacement
  ): Promise<void> {
    await measureRequestPhase(
      'query',
      () => sql`
      insert into public.library_placements
        (user_id, project_id, placement, folder_id, order_index, updated_at)
      values
        (${userId}, ${placement.projectId}, ${sql.json(toPostgresJson(placement))}, ${placement.folderId}, ${placement.order}, ${placement.updatedAt})
      on conflict (user_id, project_id) do update set
        placement = excluded.placement,
        folder_id = excluded.folder_id,
        order_index = excluded.order_index,
        updated_at = excluded.updated_at
    `
    );
  }

  private async ensurePlacementWithClient(
    sql: PostgresMutationSql,
    userId: string,
    projectId: ProjectId
  ): Promise<void> {
    const existingRows = await measureRequestPhase(
      'query',
      () => sql<Array<{ found: number }>>`
      select 1 as found
      from public.library_placements
      where user_id = ${userId} and project_id = ${projectId}
      limit 1
    `
    );
    if (existingRows[0]) {
      return;
    }

    await this.lockSiblingOrders(sql, userId, [null]);
    const placements = await this.listPlacementsWithoutRepairWithClient(sql, userId);
    const existingPlacement = placements.some(placement => placement.projectId === projectId);
    if (existingPlacement) {
      return;
    }

    await this.writePlacementWithClient(sql, userId, {
      projectId,
      folderId: null,
      order: resolveNextPlacementOrder(placements, null),
      updatedAt: timestampIso(),
    });
  }

  private async ensureAllProjectPlacements(userId: string): Promise<void> {
    await this.sql.begin(async sql => {
      const missingProjects = await sql<Array<{ id: string }>>`
        select project.id
        from public.projects project
        left join public.library_placements placement
          on placement.user_id = project.user_id and placement.project_id = project.id
        where project.user_id = ${userId} and placement.project_id is null
        order by project.id
        for key share of project
      `;
      if (missingProjects.length === 0) {
        return;
      }

      await this.lockSiblingOrders(sql, userId, [null]);
      const missingProjectIds = missingProjects.map(project => project.id);
      await sql`
        with placement_state as (
          select coalesce(max(order_index) filter (where folder_id is null), 0) as max_root_order
          from public.library_placements
          where user_id = ${userId}
        ), missing_placements as (
          select
            project.id as project_id,
            row_number() over (
              order by project.last_opened_at desc nulls last, project.updated_at desc, project.id
            ) as missing_position
          from public.projects project
          left join public.library_placements placement
            on placement.user_id = project.user_id and placement.project_id = project.id
          where project.user_id = ${userId}
            and project.id = any(${missingProjectIds}::text[])
            and placement.project_id is null
        ), prepared_placements as (
          select
            missing.project_id,
            (state.max_root_order + missing.missing_position * ${SIBLING_ORDER_STEP})::integer as order_index,
            clock_timestamp() as updated_at
          from missing_placements missing
          cross join placement_state state
        )
        insert into public.library_placements
          (user_id, project_id, placement, folder_id, order_index, updated_at)
        select
          ${userId},
          project_id,
          jsonb_build_object(
            'projectId', project_id,
            'folderId', null,
            'order', order_index,
            'updatedAt', updated_at
          ),
          null,
          order_index,
          updated_at
        from prepared_placements
        on conflict (user_id, project_id) do nothing
      `;
    });
  }

  private async lockSiblingOrders(
    sql: PostgresMutationSql,
    userId: string,
    parentFolderIds: Array<string | null>
  ): Promise<void> {
    const lockKeys = [
      ...new Set(
        parentFolderIds.map(parentFolderId => buildSiblingOrderLockKey(userId, parentFolderId))
      ),
    ].sort((left, right) => left.localeCompare(right));
    await measureRequestPhase(
      'query',
      () => sql`
      select pg_advisory_xact_lock(hashtextextended(lock_key, 0))
      from unnest(${lockKeys}::text[]) as sibling_lock(lock_key)
      order by lock_key
    `
    );
  }

  private async listPlacementsWithoutRepairWithClient(
    sql: PostgresMutationSql,
    userId: string
  ): Promise<LibraryPlacement[]> {
    const rows = await measureRequestPhase(
      'query',
      () => sql<PlacementRow[]>`
      select placement
      from public.library_placements
      where user_id = ${userId}
      order by folder_id asc nulls first, order_index asc, project_id asc
    `
    );

    return rows.map(row => row.placement);
  }

  private async resolveFolderId(
    userId: string,
    folderId: string | null | undefined
  ): Promise<string | null> {
    return folderId && (await this.readFolder(userId, folderId)) ? folderId : null;
  }

  private async persistSiblingOrders({
    items,
    movedItems,
    parentFolderId,
    updatedAt,
    userId,
  }: PersistSiblingOrdersInput): Promise<void> {
    const incomingItemIdentities = new Set(
      movedItems
        .filter(item => item.sourceParentFolderId !== parentFolderId)
        .map(buildSiblingItemIdentity)
    );
    const siblingOrders = items.map((item, index) => {
      const order = (index + 1) * SIBLING_ORDER_STEP;
      return {
        id: item.id,
        incoming: incomingItemIdentities.has(buildSiblingItemIdentity(item)),
        kind: item.kind,
        value:
          item.kind === 'folder'
            ? { ...item.value, order, parentFolderId, updatedAt }
            : { ...item.value, folderId: parentFolderId, order, updatedAt },
      };
    });

    await this.sql.begin(async sql => {
      await this.lockSiblingOrders(sql, userId, [
        parentFolderId,
        ...movedItems.map(item => item.sourceParentFolderId),
      ]);
      // Lock moved rows before destination members so stale parent reads cannot form a row-lock cycle.
      await this.lockAndValidateMovedSiblingParents(sql, userId, movedItems);
      const folderIds = siblingOrders.flatMap(item => (item.kind === 'folder' ? [item.id] : []));
      const projectIds = siblingOrders.flatMap(item => (item.kind === 'project' ? [item.id] : []));

      const counts = await sql<SiblingOrderUpdateCounts[]>`
        with sibling_orders as (
          select id, kind, incoming, value
          from jsonb_to_recordset(${sql.json(toPostgresJson(siblingOrders))})
            as sibling(id text, kind text, incoming boolean, value jsonb)
        ), current_folders as materialized (
          select id
          from public.library_folders
          where user_id = ${userId}
            and parent_folder_id is not distinct from ${parentFolderId}
          order by id
          for update
        ), current_projects as materialized (
          select project_id
          from public.library_placements
          where user_id = ${userId}
            and folder_id is not distinct from ${parentFolderId}
          order by project_id
          for update
        ), locked_folders as materialized (
          select folder_row.id
          from public.library_folders folder_row
          join sibling_orders sibling on sibling.kind = 'folder' and sibling.id = folder_row.id
          where folder_row.user_id = ${userId}
          order by folder_row.id
          for update of folder_row
        ), locked_projects as materialized (
          select placement_row.project_id
          from public.library_placements placement_row
          join sibling_orders sibling
            on sibling.kind = 'project' and sibling.id = placement_row.project_id
          where placement_row.user_id = ${userId}
          order by placement_row.project_id
          for update of placement_row
        ), updated_folders as (
          update public.library_folders folder_row
          set folder = sibling.value,
              parent_folder_id = ${parentFolderId},
              order_index = (sibling.value ->> 'order')::integer,
              updated_at = ${updatedAt}
          from sibling_orders sibling
          where folder_row.user_id = ${userId}
            and sibling.kind = 'folder'
            and folder_row.id = sibling.id
            and exists (select 1 from locked_folders where id = folder_row.id)
          returning folder_row.id
        ), updated_projects as (
          update public.library_placements placement_row
          set placement = sibling.value,
              folder_id = ${parentFolderId},
              order_index = (sibling.value ->> 'order')::integer,
              updated_at = ${updatedAt}
          from sibling_orders sibling
          where placement_row.user_id = ${userId}
            and sibling.kind = 'project'
            and placement_row.project_id = sibling.id
            and exists (
              select 1 from locked_projects where project_id = placement_row.project_id
            )
          returning placement_row.project_id
        )
        select
          (
            ${parentFolderId === null}
            or exists (
              select 1
              from public.library_folders parent_folder
              where parent_folder.user_id = ${userId} and parent_folder.id = ${parentFolderId}
            )
          ) as parent_exists,
          (
            select count(*)
            from sibling_orders sibling
            where sibling.kind = 'folder'
              and not sibling.incoming
              and not exists (
                select 1 from current_folders where id = sibling.id
              )
          ) as missing_folder_count,
          (
            select count(*)
            from sibling_orders sibling
            where sibling.kind = 'project'
              and not sibling.incoming
              and not exists (
                select 1 from current_projects where project_id = sibling.id
              )
          ) as missing_project_count,
          (
            select count(*)
            from current_folders current_folder
            where not exists (
              select 1
              from sibling_orders sibling
              where sibling.kind = 'folder' and sibling.id = current_folder.id
            )
          ) as unexpected_folder_count,
          (
            select count(*)
            from current_projects current_project
            where not exists (
              select 1
              from sibling_orders sibling
              where sibling.kind = 'project' and sibling.id = current_project.project_id
            )
          ) as unexpected_project_count,
          (select count(*) from updated_folders) as folder_count,
          (select count(*) from updated_projects) as project_count
      `;
      const parentExists = counts[0]?.parent_exists ?? false;
      const missingFolderCount = Number(counts[0]?.missing_folder_count ?? 0);
      const missingProjectCount = Number(counts[0]?.missing_project_count ?? 0);
      const unexpectedFolderCount = Number(counts[0]?.unexpected_folder_count ?? 0);
      const unexpectedProjectCount = Number(counts[0]?.unexpected_project_count ?? 0);
      const updatedFolderCount = Number(counts[0]?.folder_count ?? 0);
      const updatedProjectCount = Number(counts[0]?.project_count ?? 0);
      if (
        !parentExists ||
        missingFolderCount > 0 ||
        missingProjectCount > 0 ||
        unexpectedFolderCount > 0 ||
        unexpectedProjectCount > 0 ||
        updatedFolderCount !== folderIds.length ||
        updatedProjectCount !== projectIds.length
      ) {
        throw new LibrarySiblingSetChangedError();
      }
    });
  }

  private async lockAndValidateMovedSiblingParents(
    sql: PostgresMutationSql,
    userId: string,
    movedItems: MovedSiblingItem[]
  ): Promise<void> {
    if (movedItems.length === 0) {
      return;
    }

    const expectedSources = movedItems.map(item => ({
      id: item.id,
      kind: item.kind,
      source_parent_folder_id: item.sourceParentFolderId,
    }));
    const rows = await sql<MovedSiblingParentMismatchCount[]>`
      with expected_sources as (
        select id, kind, source_parent_folder_id
        from jsonb_to_recordset(${sql.json(toPostgresJson(expectedSources))})
          as expected(id text, kind text, source_parent_folder_id text)
      ), locked_folders as materialized (
        select folder_row.id, folder_row.parent_folder_id
        from public.library_folders folder_row
        join expected_sources expected
          on expected.kind = 'folder' and expected.id = folder_row.id
        where folder_row.user_id = ${userId}
        order by folder_row.id
        for update of folder_row
      ), locked_projects as materialized (
        select placement_row.project_id, placement_row.folder_id
        from public.library_placements placement_row
        join expected_sources expected
          on expected.kind = 'project' and expected.id = placement_row.project_id
        where placement_row.user_id = ${userId}
        order by placement_row.project_id
        for update of placement_row
      )
      select count(*) as mismatch_count
      from expected_sources expected
      left join locked_folders folder_row
        on expected.kind = 'folder' and folder_row.id = expected.id
      left join locked_projects placement_row
        on expected.kind = 'project' and placement_row.project_id = expected.id
      where
        (
          expected.kind = 'folder'
          and (
            folder_row.id is null
            or folder_row.parent_folder_id is distinct from expected.source_parent_folder_id
          )
        )
        or (
          expected.kind = 'project'
          and (
            placement_row.project_id is null
            or placement_row.folder_id is distinct from expected.source_parent_folder_id
          )
        )
    `;
    if (Number(rows[0]?.mismatch_count ?? 0) > 0) {
      throw new LibrarySiblingSetChangedError();
    }
  }
}
