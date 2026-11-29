import { isValidProjectAssetRef, type ProjectAssetRef } from '@shared/projectAsset';
import {
  collectProjectAssetReferences,
  InvalidProjectBackupAssetError,
} from '@shared/projectBackupAssets';
import {
  getSupabaseSessionGeneration,
  readSupabaseSession,
  subscribeToSupabaseSession,
} from '../auth/supabaseAuth.ts';
import { getBackendUrl } from '../openrouter/config.ts';
import { downloadProjectAssetBytes, ProjectAssetDownloadError } from './projectAssetClient.ts';

type ImageResult = { kind: 'ready'; url: string } | { kind: 'failed'; reason: unknown };
type ImageWaiter = (result: ImageResult) => void;
type ImageRetention = 'retained' | 'unconfirmed' | 'removed';

interface ImageScope {
  readonly assetId: string;
  readonly projectScope: string;
  retention: ImageRetention;
}

type PendingImage = ImageScope & {
  kind: 'pending';
  controller: AbortController;
  waiters: Set<ImageWaiter>;
};

type ReadyImage = Extract<ImageResult, { kind: 'ready' }> & ImageScope & { viewers: number };
type ImageEntry = PendingImage | ReadyImage;

const entries = new Map<string, ImageEntry>();
const savedReferences = new Map<
  string,
  { revision: number; ids: Set<string>; awaitingRevision?: number; incarnationId?: string }
>();
let sessionGeneration: number | undefined;
let accountId: string | undefined;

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
  const currentAccountId = readSupabaseSession()?.user?.id;
  const generation = getSupabaseSessionGeneration();
  if (sessionGeneration === generation) return;
  if (sessionGeneration === undefined) subscribeToSupabaseSession(synchronizeSession);
  sessionGeneration = generation;
  if (!currentAccountId || currentAccountId !== accountId) savedReferences.clear();
  accountId = currentAccountId;
  for (const [key, entry] of entries) discard(key, entry);
}

export function invalidateProjectImageUrls(projectId: string) {
  const scope = projectImageScope(projectId.trim());
  savedReferences.delete(scope);
  for (const [key, entry] of entries) {
    if (entry.projectScope === scope) discard(key, entry);
  }
}

export function expectProjectImageRevision(
  projectId: string,
  revision: number,
  generation = getSupabaseSessionGeneration()
) {
  synchronizeSession();
  if (sessionGeneration !== generation) return;
  const saved = savedReferences.get(projectImageScope(projectId.trim()));
  if (saved && revision > (saved.awaitingRevision ?? saved.revision)) {
    saved.awaitingRevision = revision;
  }
}

export function hasProjectImagesBeforeRevision(projectId: string, revision: number) {
  if (sessionGeneration !== getSupabaseSessionGeneration() || entries.size === 0) return false;
  const scope = projectImageScope(projectId.trim());
  const saved = savedReferences.get(scope);
  if (!saved || saved.revision >= revision) return false;
  for (const entry of entries.values()) {
    if (entry.projectScope === scope) return true;
  }
  return false;
}

/** Retire images omitted by a newer saved revision while allowing live drafts to finish. */
export function reconcileProjectImageUrls(
  projectId: string,
  revision: number,
  snapshot: unknown,
  {
    generation = getSupabaseSessionGeneration(),
    incarnationId,
  }: { generation?: number; incarnationId?: string } = {}
) {
  synchronizeSession();
  if (sessionGeneration !== generation) return;
  const scope = projectImageScope(projectId.trim());
  let previous = savedReferences.get(scope);
  if (previous?.incarnationId && incarnationId && previous.incarnationId !== incarnationId) {
    invalidateProjectImageUrls(projectId);
    previous = undefined;
  }
  if (previous && (revision <= previous.revision || revision < (previous.awaitingRevision ?? 0))) {
    return;
  }
  let referenced: Set<string>;
  try {
    referenced = new Set(collectProjectAssetReferences(snapshot).map(asset => asset.id));
  } catch (error) {
    if (!(error instanceof InvalidProjectBackupAssetError)) throw error;
    console.warn('[ProjectImage] Could not reconcile stored image references.');
    return;
  }
  savedReferences.set(scope, {
    revision,
    ids: referenced,
    incarnationId: incarnationId ?? previous?.incarnationId,
  });
  updateImageRetention(scope, referenced);
}

function updateImageRetention(scope: string, referenced: Set<string>) {
  for (const [key, entry] of entries) {
    if (entry.projectScope !== scope) continue;
    const retired = !referenced.has(entry.assetId);
    entry.retention = retired ? 'removed' : 'retained';
    if (retired && entry.kind === 'ready') scheduleUnusedRetirement(key, entry);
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
        retention: entry.retention,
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
  const saved = savedReferences.get(projectScope);
  const entry: PendingImage = {
    assetId: ref.id,
    kind: 'pending',
    controller: new AbortController(),
    projectScope,
    retention: saved && !saved.ids.has(ref.id) ? 'unconfirmed' : 'retained',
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
  if (entry.retention === 'retained' || entry.viewers !== 0) return;
  queueMicrotask(() => {
    const awaiting = savedReferences.get(entry.projectScope)?.awaitingRevision !== undefined;
    if (
      entry.viewers === 0 &&
      (entry.retention === 'removed' || (entry.retention === 'unconfirmed' && !awaiting))
    ) {
      discard(key, entry);
    }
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
  const key = JSON.stringify([scope, ref.id, ref.hash, ref.mediaType, ref.byteSize]);
  const cached = entries.get(key);
  const cache = cached?.kind === 'ready' ? 'hit' : (cached?.kind ?? 'miss');
  console.debug('[ProjectImage] Asset URL', { cache });
  const url =
    cached?.kind === 'ready'
      ? cached.url
      : await waitForImage(key, cached ?? beginImage(key, scope, normalizedProjectId, ref), signal);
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
