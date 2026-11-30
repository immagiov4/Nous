import {
  isValidProjectAssetRef,
  normalizeProjectAssetMediaType,
  type ProjectAssetRef,
} from '@shared/project/projectAsset';
import {
  collectProjectAssetReferences,
  InvalidProjectBackupAssetError,
} from '@shared/project/projectBackupAssets';
import {
  getSupabaseSessionGeneration,
  readSupabaseSession,
  subscribeToSupabaseSession,
} from '../../auth/supabaseAuth.ts';
import { getBackendUrl } from '../../openrouter/transport/config.ts';
import { downloadProjectAssetBytes, ProjectAssetDownloadError } from './projectAssetClient.ts';

type ImageResult = { kind: 'ready'; url: string } | { kind: 'failed'; reason: unknown };
type ImageWaiter = (result: ImageResult) => void;

interface ImageScope {
  readonly assetId: string;
  readonly projectScope: string;
  retained: boolean;
}

type PendingImage = ImageScope & {
  kind: 'pending';
  controller: AbortController;
  waiters: Set<ImageWaiter>;
};

type ReadyImage = Extract<ImageResult, { kind: 'ready' }> & ImageScope & { viewers: number };
type ImageEntry = PendingImage | ReadyImage;

const entries = new Map<string, ImageEntry>();
const reconciledRevisions = new Map<string, number>();
let sessionGeneration: number | undefined;

const projectImageScope = (projectId: string) => JSON.stringify([getBackendUrl(), projectId]);

function discard(key: string, entry: ImageEntry) {
  if (entries.get(key) !== entry) return;
  entries.delete(key);
  if (entry.kind === 'ready') {
    URL.revokeObjectURL(entry.url);
    return;
  }
  entry.controller.abort();
  for (const settle of entry.waiters)
    settle({ kind: 'failed', reason: entry.controller.signal.reason });
}

function synchronizeSession() {
  // The normal auth read clears expired sessions that have no refresh token.
  readSupabaseSession();
  const generation = getSupabaseSessionGeneration();
  if (sessionGeneration === generation) return;
  if (sessionGeneration === undefined) subscribeToSupabaseSession(synchronizeSession);
  sessionGeneration = generation;
  reconciledRevisions.clear();
  for (const [key, entry] of entries) discard(key, entry);
}

export function invalidateProjectImageUrls(projectId: string, generation: number) {
  synchronizeSession();
  if (sessionGeneration !== generation) return;
  const scope = projectImageScope(projectId.trim());
  reconciledRevisions.delete(scope);
  for (const [key, entry] of entries) {
    if (entry.projectScope === scope) discard(key, entry);
  }
}

/** Retire images omitted by a loaded saved revision after the last view releases them. */
export function reconcileProjectImageUrls(
  projectId: string,
  revision: number,
  snapshot: unknown,
  generation: number,
  { minimumRevision = 0 }: { minimumRevision?: number } = {}
) {
  synchronizeSession();
  if (sessionGeneration !== generation || revision < minimumRevision) return;
  const scope = projectImageScope(projectId.trim());
  if (revision <= (reconciledRevisions.get(scope) ?? 0)) return;
  let referenced: Set<string>;
  try {
    referenced = new Set(collectProjectAssetReferences(snapshot).map(asset => asset.id));
  } catch (error) {
    if (!(error instanceof InvalidProjectBackupAssetError)) throw error;
    console.warn('[ProjectImage] Could not reconcile stored image references.');
    return;
  }
  reconciledRevisions.set(scope, revision);
  for (const [key, entry] of entries) {
    if (entry.projectScope !== scope) continue;
    entry.retained = referenced.has(entry.assetId);
    if (entry.kind === 'ready') scheduleUnusedRetirement(key, entry);
  }
}

function startDownload(key: string, projectId: string, ref: ProjectAssetRef, entry: PendingImage) {
  void downloadProjectAssetBytes(projectId, ref, entry.controller.signal)
    .then(bytes => {
      synchronizeSession();
      if (entries.get(key) !== entry) return;
      if (entry.waiters.size === 0) {
        discard(key, entry);
        return;
      }
      const url = URL.createObjectURL(
        new Blob([Uint8Array.from(bytes).buffer], { type: ref.mediaType })
      );
      const result = { kind: 'ready', url } as const;
      const ready: ReadyImage = {
        ...result,
        assetId: entry.assetId,
        projectScope: entry.projectScope,
        retained: entry.retained,
        viewers: 0,
      };
      entries.set(key, ready);
      for (const settle of entry.waiters) settle(result);
      scheduleUnusedRetirement(key, ready);
    })
    .catch((reason: unknown) => {
      if (entries.get(key) !== entry) return;
      entries.delete(key);
      for (const settle of entry.waiters) settle({ kind: 'failed', reason });
    });
}

function beginImage(
  key: string,
  projectScope: string,
  projectId: string,
  ref: ProjectAssetRef
): PendingImage {
  const entry: PendingImage = {
    assetId: ref.id,
    kind: 'pending',
    controller: new AbortController(),
    projectScope,
    // New downloads may belong to a saved section patch newer than the last full snapshot.
    retained: true,
    waiters: new Set(),
  };
  entries.set(key, entry);
  startDownload(key, projectId, ref, entry);
  return entry;
}

function waitForImage(key: string, entry: PendingImage, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const settle: ImageWaiter = result => {
      entry.waiters.delete(settle);
      signal.removeEventListener('abort', abandon);
      if (result.kind === 'ready') resolve(result.url);
      else reject(result.reason);
    };
    const abandon = () => {
      settle({ kind: 'failed', reason: signal.reason });
      if (entry.waiters.size !== 0) return;
      // An equivalent view can rejoin the download in the same effect flush.
      queueMicrotask(() => {
        if (entry.waiters.size === 0) discard(key, entry);
      });
    };
    entry.waiters.add(settle);
    signal.addEventListener('abort', abandon, { once: true });
    if (signal.aborted) abandon();
  });
}

function scheduleUnusedRetirement(key: string, entry: ReadyImage) {
  if (entry.retained || entry.viewers !== 0) return;
  queueMicrotask(() => {
    if (entry.viewers === 0 && !entry.retained) discard(key, entry);
  });
}

/** Reuse verified raster URLs for the active session and cancel each abandoned view separately. */
export async function acquireProjectImageUrl(
  projectId: string,
  ref: ProjectAssetRef,
  signal: AbortSignal
) {
  signal.throwIfAborted();
  const normalizedProjectId = projectId.trim();
  if (!normalizedProjectId) throw new ProjectAssetDownloadError('project-id-missing');
  if (!isValidProjectAssetRef(ref)) throw new ProjectAssetDownloadError('asset-reference-invalid');
  synchronizeSession();
  const scope = projectImageScope(normalizedProjectId);
  const mediaType = normalizeProjectAssetMediaType(ref.mediaType);
  const key = JSON.stringify([scope, ref.id, ref.hash, mediaType, ref.byteSize]);
  const cached = entries.get(key);
  const cache = cached?.kind === 'ready' ? 'hit' : (cached?.kind ?? 'miss');
  console.debug('[ProjectImage] Asset URL', { cache });
  const url =
    cached?.kind === 'ready'
      ? cached.url
      : await waitForImage(
          key,
          cached ?? beginImage(key, scope, normalizedProjectId, { ...ref, mediaType }),
          signal
        );
  signal.throwIfAborted();
  synchronizeSession();
  const current = entries.get(key);
  if (current?.kind !== 'ready' || current.url !== url) {
    throw new DOMException('Project image session changed.', 'AbortError');
  }
  current.viewers += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    current.viewers -= 1;
    scheduleUnusedRetirement(key, current);
  };
  return { url, release };
}
