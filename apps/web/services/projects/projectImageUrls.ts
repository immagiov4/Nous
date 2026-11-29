import { isValidProjectAssetRef, type ProjectAssetRef } from '@shared/projectAsset';
import {
  getSupabaseSessionGeneration,
  readSupabaseSession,
  subscribeToSupabaseSession,
} from '../auth/supabaseAuth.ts';
import { getBackendUrl } from '../openrouter/config.ts';
import { downloadProjectAssetBytes, ProjectAssetDownloadError } from './projectAssetClient.ts';

type ImageResult = { kind: 'ready'; url: string } | { kind: 'failed'; reason: unknown };
type ImageWaiter = (result: ImageResult) => void;

type PendingImage = {
  kind: 'pending';
  controller: AbortController;
  projectScope: string;
  waiters: Set<ImageWaiter>;
};

type ImageEntry =
  | PendingImage
  | (Extract<ImageResult, { kind: 'ready' }> & { projectScope: string });

const entries = new Map<string, ImageEntry>();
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
  for (const [key, entry] of entries) discard(key, entry);
}

export function invalidateProjectImageUrls(projectId: string) {
  const scope = projectImageScope(projectId.trim());
  for (const [key, entry] of entries) {
    if (entry.projectScope === scope) discard(key, entry);
  }
}

function beginImage(
  key: string,
  projectScope: string,
  projectId: string,
  ref: ProjectAssetRef
): PendingImage {
  const entry: PendingImage = {
    kind: 'pending',
    controller: new AbortController(),
    projectScope,
    waiters: new Set(),
  };
  entries.set(key, entry);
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
      entries.set(key, { ...result, projectScope });
      for (const settle of entry.waiters) settle(result);
    })
    .catch((reason: unknown) => {
      if (entries.get(key) !== entry) return;
      entries.delete(key);
      for (const settle of entry.waiters) settle({ kind: 'failed', reason });
    });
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
      // Strict Mode can clean up and reacquire the image in the same commit.
      queueMicrotask(() => {
        if (entry.waiters.size === 0) discard(key, entry);
      });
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
