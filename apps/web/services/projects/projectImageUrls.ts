import {
  isValidProjectAssetRef,
  MAX_GENERATED_IMAGE_BYTES,
  type ProjectAssetRef,
} from '@shared/projectAsset';
import { readSupabaseSessionGeneration, subscribeToSupabaseSession } from '../auth/supabaseAuth.ts';
import { getBackendUrl } from '../openrouter/config.ts';
import { downloadProjectAssetBytes, ProjectAssetDownloadError } from './projectAssetClient.ts';

interface ImageEntry {
  readonly controller: AbortController;
  readonly pending: Promise<string>;
  readonly byteSize: number;
  readers: number;
  url?: string;
}

// Retain up to one maximum-sized raster in idle URLs. Visible images keep their leases.
const entries = new Map<string, ImageEntry>();
let sessionGeneration: number | undefined;

function discard(key: string, entry: ImageEntry) {
  if (entries.get(key) !== entry) return;
  entries.delete(key);
  if (entry.url) URL.revokeObjectURL(entry.url);
  else entry.controller.abort();
}

function synchronizeSession() {
  const generation = readSupabaseSessionGeneration();
  if (sessionGeneration === generation) return;
  if (sessionGeneration === undefined) subscribeToSupabaseSession(synchronizeSession);
  sessionGeneration = generation;
  for (const [key, entry] of entries) discard(key, entry);
}

function trimIdleImages() {
  let idleBytes = 0;
  for (const entry of entries.values()) {
    if (entry.readers === 0 && entry.url) idleBytes += entry.byteSize;
  }
  if (idleBytes <= MAX_GENERATED_IMAGE_BYTES) return;
  for (const [key, entry] of entries) {
    if (entry.readers > 0 || !entry.url) continue;
    discard(key, entry);
    idleBytes -= entry.byteSize;
    if (idleBytes <= MAX_GENERATED_IMAGE_BYTES) return;
  }
}

function beginImage(key: string, projectId: string, ref: ProjectAssetRef): ImageEntry {
  const controller = new AbortController();
  const pending = downloadProjectAssetBytes(projectId, ref, controller.signal)
    .then(bytes => {
      synchronizeSession();
      if (entry.readers === 0) discard(key, entry);
      controller.signal.throwIfAborted();
      const url = URL.createObjectURL(
        new Blob([Uint8Array.from(bytes).buffer], { type: ref.mediaType })
      );
      entry.url = url;
      return url;
    })
    .catch((error: unknown) => {
      discard(key, entry);
      throw error;
    });
  const entry: ImageEntry = { controller, pending, byteSize: ref.byteSize, readers: 0 };
  entries.set(key, entry);
  return entry;
}

/** Lease a verified raster URL. Abort/unmount releases the view; session changes revoke all URLs. */
export async function acquireProjectImageUrl(
  projectId: string,
  ref: ProjectAssetRef,
  signal: AbortSignal
) {
  signal.throwIfAborted();
  if (!projectId.trim()) throw new ProjectAssetDownloadError('project-id-missing');
  if (!isValidProjectAssetRef(ref)) throw new ProjectAssetDownloadError('asset-reference-invalid');
  synchronizeSession();
  const key = JSON.stringify([
    getBackendUrl(),
    projectId,
    ref.id,
    ref.hash,
    ref.mediaType,
    ref.byteSize,
  ]);
  const cached = entries.get(key);
  let cache = 'miss';
  if (cached) cache = cached.url ? 'hit' : 'pending';
  console.debug('[ProjectImage] Asset URL', { cache });
  const entry = cached ?? beginImage(key, projectId, ref);
  entry.readers++;

  const release = () => {
    signal.removeEventListener('abort', release);
    if (released) return;
    released = true;
    entry.readers--;
    if (entry.readers !== 0 || entries.get(key) !== entry) return;
    if (entry.url) {
      entries.delete(key);
      entries.set(key, entry);
      trimIdleImages();
    } else {
      // An effect can release and reacquire in the same commit, including in Strict Mode.
      queueMicrotask(() => {
        if (entry.readers === 0 && !entry.url) discard(key, entry);
      });
    }
  };
  let released = false;
  signal.addEventListener('abort', release, { once: true });
  if (signal.aborted) release();
  try {
    const url = await entry.pending;
    synchronizeSession();
    signal.throwIfAborted();
    if (entries.get(key) !== entry)
      throw new DOMException('Project image session changed.', 'AbortError');
    return { url, release };
  } catch (error) {
    release();
    throw error;
  }
}
