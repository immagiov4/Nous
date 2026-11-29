import type { JSONValue } from 'postgres';

import { normalizeProjectSnapshot } from './projectMeta.js';
import type { ProjectSnapshot, SavedProjectMeta } from './types.js';

export interface StoredProjectMetaRow {
  incarnation_id?: string;
  meta: SavedProjectMeta;
  revision: number | string;
}

export interface StoredProjectSnapshotRow {
  document_index: unknown;
  snapshot: Omit<ProjectSnapshot, 'documentIndex'>;
}

export const toPostgresJson = (value: unknown): JSONValue => value as JSONValue;

export const stripProjectPersistenceIdentity = (
  meta: SavedProjectMeta
): Omit<SavedProjectMeta, 'revision' | 'incarnationId'> => {
  const { revision: _revision, incarnationId: _incarnationId, ...storedMeta } = meta;
  return storedMeta;
};

export const mergeProjectMetaRow = (row: StoredProjectMetaRow): SavedProjectMeta => ({
  ...row.meta,
  ...(row.incarnation_id ? { incarnationId: row.incarnation_id } : {}),
  revision: Number(row.revision),
});

export const splitProjectSnapshot = (snapshot: ProjectSnapshot) => {
  const { documentIndex, ...snapshotWithoutDocumentIndex } = snapshot;
  return { documentIndex: documentIndex ?? null, snapshotWithoutDocumentIndex };
};

export const mergeProjectSnapshotRow = (row: StoredProjectSnapshotRow): ProjectSnapshot =>
  normalizeProjectSnapshot(
    {
      ...row.snapshot,
      ...(row.document_index === null ? {} : { documentIndex: row.document_index }),
    },
    false,
    {
      recoverHistoricalArtifactDraftVisualSlots: true,
      recoverHistoricalLessonContentBlocks: true,
    }
  );
