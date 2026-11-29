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

interface ImageScope {
  readonly assetId: string;
  readonly projectScope: string;
}

type PendingImage = ImageScope & {
  kind: 'pending';
  controller: AbortController;
  hasAbandonedWaiter: boolean;
  waiters: Set<ImageWaiter>;
};

type ImageEntry = PendingImage | (Extract<ImageResult, { kind: 'ready' }> & ImageScope);

const entries = new Map<string, ImageEntry>();
const savedReferences = new Map<string, Set<string>>();
let sessionGeneration: number | undefined;

const projectImageScope = (projectId: string) => JSON.stringify([getBackendUrl(), projectId]);

export function hasCachedProjectImages(projectId: string): boolean {
  const scope = projectImageScope(projectId.trim());
  for (const entry of entries.values()) {
    if (entry.projectScope === scope) return true;
  }
  return false;
}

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
  savedReferences.clear();
  for (const [key, entry] of entries) discard(key, entry);
}

export function invalidateProjectImageUrls(projectId: string) {
  const scope = projectImageScope(projectId.trim());
  savedReferences.delete(scope);
  for (const [key, entry] of entries) {
    if (entry.projectScope === scope) discard(key, entry);
  }
}

/** Only a previously saved reference can be retired by a newer snapshot. */
export function reconcileProjectImageUrls(projectId: string, snapshot: unknown) {
  synchronizeSession();
  const scope = projectImageScope(projectId.trim());
  const previousReferences = savedReferences.get(scope);
  let referenced: Set<string>;
  try {
    referenced = new Set(collectProjectAssetReferences(snapshot).map(asset => asset.id));
  } catch (error) {
    if (!(error instanceof InvalidProjectBackupAssetError)) throw error;
    console.warn('[ProjectImage] Could not reconcile stored image references.');
    return;
  }
  savedReferences.set(scope, referenced);
  if (!previousReferences) return;
  for (const [key, entry] of entries) {
    if (
      entry.projectScope === scope &&
      previousReferences.has(entry.assetId) &&
      !referenced.has(entry.assetId)
    ) {
      discard(key, entry);
    }
  }
}

function startDownload(key: string, projectId: string, ref: ProjectAssetRef, entry: PendingImage) {
  const controller = entry.controller;
  void downloadProjectAssetBytes(projectId, ref, controller.signal)
    .then(bytes => {
      synchronizeSession();
      if (entries.get(key) !== entry || entry.controller !== controller) return;
      if (entry.waiters.size === 0) {
        discard(key, entry);
        return;
      }
      const url = URL.createObjectURL(
        new Blob([Uint8Array.from(bytes).buffer], { type: ref.mediaType })
      );
      const result = { kind: 'ready', url } as const;
      entries.set(key, { ...result, assetId: entry.assetId, projectScope: entry.projectScope });
      for (const settle of entry.waiters) settle(result);
    })
    .catch((reason: unknown) => {
      if (entries.get(key) !== entry || entry.controller !== controller) return;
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
    hasAbandonedWaiter: false,
    projectScope,
    waiters: new Set(),
  };
  entries.set(key, entry);
  startDownload(key, projectId, ref, entry);
  return entry;
}

function allowRestartAfterWithdrawal(entry: PendingImage) {
  const controller = entry.controller;
  const remaining = [...entry.waiters];
  queueMicrotask(() => {
    if (
      entry.controller === controller &&
      remaining.length === entry.waiters.size &&
      remaining.every(waiter => entry.waiters.has(waiter))
    ) {
      entry.hasAbandonedWaiter = true;
    }
  });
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
      if (entry.waiters.size === 0) discard(key, entry);
      else allowRestartAfterWithdrawal(entry);
    };
    entry.waiters.add(settle);
    signal.addEventListener('abort', abandon, { once: true });
    if (signal.aborted) abandon();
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
  let cache = 'miss';
  if (cached) cache = cached.kind === 'ready' ? 'hit' : 'pending';
  if (cached?.kind === 'pending' && cached.hasAbandonedWaiter) {
    // Reopening can replace a stalled transfer without dropping the other viewers.
    const retired = cached.controller;
    cached.controller = new AbortController();
    cached.hasAbandonedWaiter = false;
    retired.abort();
    startDownload(key, normalizedProjectId, ref, cached);
    cache = 'restart';
  }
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
  return { url, release: () => {} };
}
