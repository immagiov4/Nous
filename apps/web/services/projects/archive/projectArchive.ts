import type { ProjectAssetRef } from '@shared/project/projectAsset';
import {
  createProjectBackupArchive,
  decodeProjectBackupArchive,
  inspectProjectBackupArchive,
  PROJECT_BACKUP_MANIFEST_PATH,
  PROJECT_BACKUP_MAX_ENTRIES,
  PROJECT_BACKUP_MAX_MANIFEST_BYTES,
  PROJECT_BACKUP_MAX_TOTAL_ATTACHMENT_BYTES,
  type ProjectBackupLimits,
} from '@shared/project/projectBackupArchive';
import {
  collectProjectAssetReferences,
  omitProjectPlayback,
} from '@shared/project/projectBackupAssets';
import {
  type DecodedProjectSnapshotWire,
  decodeProjectSnapshotWire,
} from '@shared/project/projectSnapshotWire';
import { DEFAULT_MAX_ZIP_ENTRY_NAME_CHARS, isSafeZipEntryPath } from '@shared/project/zipSafety';
import { COURSE_SOURCE_UPLOAD_LIMITS } from '@shared/source/courseSourceUpload';

import type { FileData, ProjectSnapshot } from '../../../types.ts';
import { exportProjectData } from '../repository/projectSnapshot.ts';
import { readZipDirectory, readZipEntryArchive } from './zipDirectory.ts';

const PROJECT_ARCHIVE_MIME_TYPE = 'application/zip';
const INVALID_BACKUP_ARCHIVE_MESSAGE =
  "Questo ZIP non contiene un backup Nous valido. Importa un file .nous.zip esportato dall'app.";
const INVALID_BACKUP_FILE_MESSAGE = 'Il file selezionato non è un backup Nous valido.';
// Base64 expands bytes by about one third; this keeps the complete import body
// below the backend's 300 MB JSON limit without imposing a per-file cutoff.
export const PROJECT_ARCHIVE_LIMITS: ProjectBackupLimits = {
  invalidArchiveMessage: INVALID_BACKUP_ARCHIVE_MESSAGE,
  maxEntries: PROJECT_BACKUP_MAX_ENTRIES,
  maxManifestBytes: PROJECT_BACKUP_MAX_MANIFEST_BYTES,
  maxTotalAttachmentBytes: PROJECT_BACKUP_MAX_TOTAL_ATTACHMENT_BYTES,
};

export interface ProjectArchiveCreateOptions {
  cover?: FileData | null;
  loadAsset?: (ref: ProjectAssetRef) => Promise<Uint8Array>;
}

const isZipArchive = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 &&
  bytes[0] === 0x50 &&
  bytes[1] === 0x4b &&
  (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
  (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08);

export const hasZipFileSignature = async (file: Blob): Promise<boolean> =>
  isZipArchive(new Uint8Array(await file.slice(0, 4).arrayBuffer()));

const decodeProjectImportPayload = (
  value: unknown,
  invalidMessage = INVALID_BACKUP_FILE_MESSAGE
): DecodedProjectSnapshotWire => {
  try {
    const decoded = decodeProjectSnapshotWire(omitProjectPlayback(value));
    if (
      typeof decoded.version !== 'string' ||
      typeof decoded.isLearnMode !== 'boolean' ||
      !Array.isArray(decoded.syllabus) ||
      !Object.hasOwn(decoded, 'learningPlan')
    ) {
      throw new Error(invalidMessage);
    }
    return decoded;
  } catch {
    throw new Error(invalidMessage);
  }
};

const inspectArchiveManifest = async (bytes: Uint8Array) => {
  const inspected = await inspectProjectBackupArchive(bytes, PROJECT_ARCHIVE_LIMITS);
  return inspected;
};

export const inspectProjectArchiveData = async (
  file: Blob
): Promise<DecodedProjectSnapshotWire> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!isZipArchive(bytes)) throw new Error(INVALID_BACKUP_ARCHIVE_MESSAGE);
  const decoded = await decodeProjectBackupArchive(bytes, PROJECT_ARCHIVE_LIMITS);
  return decodeProjectImportPayload(decoded.project, INVALID_BACKUP_ARCHIVE_MESSAGE);
};

export const isProjectArchiveFile = async (file: Blob): Promise<boolean> => {
  try {
    if (!(await hasZipFileSignature(file))) return false;
    const entries = await readZipDirectory(file, {
      includeRecords: true,
      maxEntries: PROJECT_BACKUP_MAX_ENTRIES,
    });
    if (
      entries.some(
        entry =>
          !isSafeZipEntryPath(entry.name) || entry.name.length > DEFAULT_MAX_ZIP_ENTRY_NAME_CHARS
      ) ||
      entries.reduce((total, entry) => total + entry.byteSize, 0) >
        PROJECT_BACKUP_MAX_MANIFEST_BYTES + PROJECT_BACKUP_MAX_TOTAL_ATTACHMENT_BYTES
    )
      return false;
    const manifest = entries.find(entry => entry.name === PROJECT_BACKUP_MANIFEST_PATH);
    if (
      !manifest?.record ||
      manifest.byteSize > PROJECT_BACKUP_MAX_MANIFEST_BYTES ||
      manifest.compressedSize > COURSE_SOURCE_UPLOAD_LIMITS.maxFileBytes
    )
      return false;
    const manifestArchive = await readZipEntryArchive(file, manifest);
    await inspectArchiveManifest(new Uint8Array(await manifestArchive.arrayBuffer()));
    return true;
  } catch {
    return false;
  }
};

export const createProjectArchiveBlob = async (
  snapshot: ProjectSnapshot,
  options: ProjectArchiveCreateOptions = {}
): Promise<Blob> => {
  const project = exportProjectData(omitProjectPlayback(snapshot));
  const refs = collectProjectAssetReferences(project);
  const loadAsset = options.loadAsset;
  const assets = loadAsset
    ? await Promise.all(refs.map(async ref => ({ bytes: await loadAsset(ref), ref })))
    : [];
  const archiveBytes = await createProjectBackupArchive(
    { assets, cover: options.cover, project },
    PROJECT_ARCHIVE_LIMITS
  );
  return new Blob([Uint8Array.from(archiveBytes).buffer], { type: PROJECT_ARCHIVE_MIME_TYPE });
};

export const readLegacyProjectImportData = async (
  file: Blob
): Promise<DecodedProjectSnapshotWire> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  return decodeProjectImportPayload(parsed);
};

export const getProjectArchiveExtension = () => '.nous.zip';
