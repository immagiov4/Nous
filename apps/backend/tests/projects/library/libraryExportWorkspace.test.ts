import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LIBRARY_ARCHIVE_FORMAT,
  LIBRARY_ARCHIVE_MANIFEST_PATH,
  LIBRARY_ARCHIVE_VERSION,
  type LibraryArchiveManifest,
} from '@shared/project/libraryExportContract';
import JSZip from 'jszip';
import { expect, test, vi } from 'vitest';
import { LibraryExportWorkspace } from '../../../src/projects/library/libraryExportWorkspace.js';

const handles = vi.hoisted(() => ({ active: 0, peak: 0 }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    createReadStream: (...args: Parameters<typeof fs.createReadStream>) => {
      const stream = fs.createReadStream(...args);
      stream.once('open', () => {
        handles.active++;
        handles.peak = Math.max(handles.peak, handles.active);
      });
      stream.once('close', () => handles.active--);
      return stream;
    },
  };
});

test('streams one course file at a time and produces the same ZIP bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nous-export-workspace-'));
  const runId = 'c0d918da-c54a-4a63-a5da-001397b19768';
  const workspace = new LibraryExportWorkspace(root);
  const manifest: LibraryArchiveManifest = {
    format: LIBRARY_ARCHIVE_FORMAT,
    archiveVersion: LIBRARY_ARCHIVE_VERSION,
    folders: [],
    placements: [],
    projects: [],
  };
  vi.setSystemTime(new Date('2026-09-04T00:00:00.000Z'));
  try {
    const checkpoints = [];
    for (let projectIndex = 0; projectIndex < 12; projectIndex++) {
      const projectId = `project-${projectIndex}`;
      const archive = await workspace.writeProjectArchive(
        runId,
        `courses/${projectId}.zip`,
        Buffer.alloc(128 * 1024, projectIndex)
      );
      checkpoints.push({
        projectId,
        projectIndex,
        archivePath: archive.path,
        archiveBytes: archive.bytes,
        archiveSha256: archive.sha256,
      });
    }
    handles.peak = 0;
    const archive = await workspace.createLibraryArchive(runId, manifest, checkpoints);
    expect(handles.peak).toBe(1);

    const reference = new JSZip();
    for (const checkpoint of checkpoints) {
      reference.file(
        checkpoint.archivePath,
        await readFile(join(root, runId, checkpoint.archivePath)),
        {
          binary: true,
          compression: 'STORE',
        }
      );
    }
    reference.file(LIBRARY_ARCHIVE_MANIFEST_PATH, JSON.stringify(manifest), {
      compression: 'DEFLATE',
    });
    const referenceBytes = await reference.generateAsync({
      compression: 'DEFLATE',
      compressionOptions: { level: 9 },
      streamFiles: true,
      type: 'nodebuffer',
    });
    expect((await readFile(archive.path)).equals(referenceBytes)).toBe(true);
  } finally {
    vi.useRealTimers();
    await rm(root, { force: true, recursive: true });
  }
});
