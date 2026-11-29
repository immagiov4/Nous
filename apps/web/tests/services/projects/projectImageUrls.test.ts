// @vitest-environment jsdom
import type { ProjectAssetRef } from '@shared/projectAsset';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  clearSupabaseSession,
  getSupabaseSessionGeneration,
  saveSupabaseSession,
} from '../../../services/auth/supabaseAuth.ts';
import { downloadProjectAssetBytes } from '../../../services/projects/projectAssetClient.ts';
import {
  acquireProjectImageUrl,
  expectProjectImageRevision,
  invalidateProjectImageUrls,
  reconcileProjectImageUrls,
} from '../../../services/projects/projectImageUrls.ts';
import { createDeferred } from '../../helpers/deferred.ts';

vi.mock('../../../services/projects/projectAssetClient.ts', async importOriginal => ({
  ...(await importOriginal()),
  downloadProjectAssetBytes: vi.fn(),
}));

const asset: ProjectAssetRef = {
  byteSize: 4,
  hash: 'a'.repeat(64),
  id: 'b'.repeat(64),
  mediaType: 'image/png',
};
const imageBytes = new Uint8Array([137, 80, 78, 71]);
const download = vi.mocked(downloadProjectAssetBytes);
const revoke = vi.fn();
const create = vi.fn();
const lease = (projectId = 'project', signal = new AbortController().signal) =>
  acquireProjectImageUrl(projectId, asset, signal);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    'URL',
    Object.assign(class extends URL {}, {
      createObjectURL: create.mockImplementation(() => `blob:image-${create.mock.calls.length}`),
      revokeObjectURL: revoke,
    })
  );
  download.mockReset().mockResolvedValue(imageBytes);
  saveSupabaseSession({ accessToken: 'synthetic-first-session', user: { id: 'first' } });
});

afterEach(() => {
  clearSupabaseSession();
  vi.unstubAllGlobals();
});

test('one abandoned view does not cancel the authenticated read used by another view', async () => {
  const response = createDeferred<Uint8Array>();
  download.mockReturnValueOnce(response.promise);
  const abandoned = new AbortController();
  const first = lease('project', abandoned.signal);
  const second = lease();
  const abandonedResult = first.catch((error: unknown) => error);
  abandoned.abort();
  const result = await Promise.race([
    abandonedResult,
    new Promise(resolve => setTimeout(() => resolve('still waiting for the other view'), 0)),
  ]);
  response.resolve(imageBytes);

  expect(result).toMatchObject({ name: 'AbortError' });
  const image = await second;
  expect(download).toHaveBeenCalledOnce();
  expect(download.mock.calls[0]?.[2]?.aborted).toBe(false);
  expect(image.url).toBe('blob:image-1');
  image.release();
});

test('does not reuse an image after a session without a refresh token expires', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const issuedAt = Date.now();
    saveSupabaseSession({
      accessToken: 'synthetic-short-session',
      expiresAt: Math.floor(issuedAt / 1000) + 60,
      user: { id: 'first' },
    });
    const image = await lease();
    image.release();

    vi.setSystemTime(issuedAt + 60_000);
    const denied = new Error('Asset request denied without a session');
    download.mockRejectedValueOnce(denied);
    await expect(lease()).rejects.toBe(denied);
    expect(revoke).toHaveBeenCalledWith(image.url);
  } finally {
    vi.useRealTimers();
  }
});

test('reuses two different images after leaving both in the same session', async () => {
  const size = 7 * 1024 * 1024;
  const large = { ...asset, byteSize: size };
  const second = { ...large, id: 'c'.repeat(64) };
  download.mockResolvedValue(new Uint8Array(size));
  const signal = new AbortController().signal;
  const first = await acquireProjectImageUrl('project', large, signal);
  const other = await acquireProjectImageUrl('project', second, signal);
  first.release();
  other.release();

  const revisit = await acquireProjectImageUrl('project', { ...large }, signal);
  expect(revisit.url).toBe(first.url);
  expect(download).toHaveBeenCalledTimes(2);
  revisit.release();
});

test('uses one request for the same normalized project ID', async () => {
  const [first, second] = await Promise.all([lease('project'), lease(' project ')]);
  expect(second.url).toBe(first.url);
  expect(download).toHaveBeenCalledOnce();
  first.release();
  second.release();
});

test('deleting a project revokes its URLs and aborts unfinished reads without disturbing others', async () => {
  const removed = await lease('project');
  const retained = await lease('other-project');
  const delayed = createDeferred<Uint8Array>();
  download.mockReturnValueOnce(delayed.promise);
  const pending = acquireProjectImageUrl(
    'project',
    { ...asset, id: 'c'.repeat(64) },
    new AbortController().signal
  );
  const outcome = pending.catch((error: unknown) => error);

  invalidateProjectImageUrls('project');
  expect(revoke.mock.calls).toEqual([[removed.url]]);
  expect(await outcome).toMatchObject({ name: 'AbortError' });
  expect(download.mock.calls[2]?.[2]?.aborted).toBe(true);
  delayed.resolve(imageBytes);
  expect((await lease('other-project')).url).toBe(retained.url);
  expect(create).toHaveBeenCalledTimes(2);
  removed.release();
  retained.release();
});

test('a confirmed replacement releases retired images while keeping shared references', async () => {
  const ref = { ...asset, id: 'd'.repeat(64) };
  reconcileProjectImageUrls('project', 1, {
    documentAssets: { usedImages: [{ asset }, { asset: ref }] },
  });
  const retired = await lease();
  retired.release();
  const signal = new AbortController().signal;
  const shared = await acquireProjectImageUrl('project', ref, signal);

  reconcileProjectImageUrls('project', 2, { documentAssets: { usedImages: [{ asset: ref }] } });
  await Promise.resolve();
  expect(revoke.mock.calls).toEqual([[retired.url]]);
  expect((await acquireProjectImageUrl('project', ref, signal)).url).toBe(shared.url);
  expect(download).toHaveBeenCalledTimes(2);
});

test('an older snapshot cannot revoke an image saved at a newer revision', async () => {
  reconcileProjectImageUrls('project', 3, { documentAssets: { usedImages: [{ asset }] } });
  const image = await lease();

  reconcileProjectImageUrls('project', 2, {});

  expect(revoke).not.toHaveBeenCalled();
  expect((await lease()).url).toBe(image.url);
  expect(download).toHaveBeenCalledOnce();
});

test('releases a raster omitted by a saved revision when its last viewer closes', async () => {
  reconcileProjectImageUrls('project', 1, {});
  const first = await lease();
  const second = await lease();
  // A newer revision can remove a previously saved raster before its intermediate revision is read.
  reconcileProjectImageUrls('project', 3, {});

  first.release();
  first.release();
  await Promise.resolve();
  expect(revoke).not.toHaveBeenCalled();
  expect(second.url).toBe(first.url);

  second.release();
  await Promise.resolve();
  expect(revoke.mock.calls).toEqual([[first.url]]);

  const reopened = await lease();
  reopened.release();
  await Promise.resolve();
  expect(revoke.mock.calls).toEqual([[first.url], [reopened.url]]);
});

test('retains a newly saved raster until its committed references arrive', async () => {
  reconcileProjectImageUrls('project', 1, {});
  const image = await lease();
  expectProjectImageRevision('project', 2);
  image.release();
  await Promise.resolve();

  reconcileProjectImageUrls('project', 2, { documentAssets: { usedImages: [{ asset }] } });
  const reopened = await lease();
  expect(reopened.url).toBe(image.url);
  expect(download).toHaveBeenCalledOnce();
  expect(revoke).not.toHaveBeenCalled();
  reopened.release();
});

test('an acknowledged write cannot retain an image already removed by an earlier revision', async () => {
  reconcileProjectImageUrls('project', 1, { documentAssets: { usedImages: [{ asset }] } });
  const image = await lease();
  reconcileProjectImageUrls('project', 2, {});
  expectProjectImageRevision('project', 3);

  image.release();
  await Promise.resolve();

  expect(revoke.mock.calls).toEqual([[image.url]]);
});

test('a delayed save from a previous account cannot delay the current account’s cleanup', async () => {
  const previousGeneration = getSupabaseSessionGeneration();
  saveSupabaseSession({ accessToken: 'synthetic-second-session', user: { id: 'second' } });
  reconcileProjectImageUrls('project', 1, { documentAssets: { usedImages: [{ asset }] } });
  const image = await lease();
  image.release();

  expectProjectImageRevision('project', 10, previousGeneration);
  reconcileProjectImageUrls('project', 2, {});
  await Promise.resolve();

  expect(revoke.mock.calls).toEqual([[image.url]]);
});

test('same-account reauthentication replaces the URL and keeps the saved reference baseline', async () => {
  reconcileProjectImageUrls('project', 1, { documentAssets: { usedImages: [{ asset }] } });
  const previousSession = await lease();
  saveSupabaseSession({ accessToken: 'new-login-for-same-account', user: { id: 'first' } });
  const currentSession = await lease();

  expect(currentSession.url).not.toBe(previousSession.url);
  expect(revoke.mock.calls).toEqual([[previousSession.url]]);
  currentSession.release();
  reconcileProjectImageUrls('project', 2, {});
  await Promise.resolve();
  expect(revoke.mock.calls).toEqual([[previousSession.url], [currentSession.url]]);
});

test('same-account reauthentication can open a project whose revision history restarted', async () => {
  reconcileProjectImageUrls('project', 3, {}, { incarnationId: 'original-project' });
  saveSupabaseSession({ accessToken: 'new-login-for-same-account', user: { id: 'first' } });
  reconcileProjectImageUrls(
    'project',
    1,
    { documentAssets: { usedImages: [{ asset }] } },
    { incarnationId: 'replacement-project' }
  );

  const image = await lease();
  image.release();
  await Promise.resolve();

  expect((await lease()).url).toBe(image.url);
  expect(download).toHaveBeenCalledOnce();
});

test('clearing site storage in another tab releases the prior session’s blob URLs', async () => {
  const image = await lease();
  image.release();

  localStorage.clear();
  globalThis.dispatchEvent(new StorageEvent('storage'));

  expect(revoke.mock.calls).toEqual([[image.url]]);
});

test('a removed saved reference does not abort an image still being used by a draft', async () => {
  reconcileProjectImageUrls('project', 1, { documentAssets: { usedImages: [{ asset }] } });
  const response = createDeferred<Uint8Array>();
  download.mockReturnValueOnce(response.promise);
  const draft = lease();
  reconcileProjectImageUrls('project', 2, { title: 'A new project title' });
  response.resolve(imageBytes);

  const image = await draft;
  expect(image.url).toBe('blob:image-1');
  expect(download.mock.calls[0]?.[2]?.aborted).toBe(false);
  expect(download).toHaveBeenCalledOnce();
  image.release();
  await Promise.resolve();
  expect(revoke).toHaveBeenCalledWith(image.url);
});

test('a completing download survives reconciliation until its waiting view can acquire it', async () => {
  const transfer = createDeferred<Uint8Array>();
  download.mockReturnValueOnce(transfer.promise);
  reconcileProjectImageUrls('project', 1, { documentAssets: { usedImages: [{ asset }] } });
  const waiting = lease();

  transfer.resolve(imageBytes);
  queueMicrotask(() => reconcileProjectImageUrls('project', 2, {}));

  const image = await waiting;
  expect(revoke).not.toHaveBeenCalled();
  image.release();
  await Promise.resolve();
  expect(revoke.mock.calls).toEqual([[image.url]]);
});

test('a new viewer can load after the last viewer abandons a pending request', async () => {
  const stalled = createDeferred<Uint8Array>();
  download.mockReturnValueOnce(stalled.promise);
  const controller = new AbortController();
  const abandoned = lease('project', controller.signal).catch((error: unknown) => error);
  controller.abort();
  await Promise.resolve();
  const replacement = lease();

  expect(download).toHaveBeenCalledTimes(2);
  expect(download.mock.calls[0]?.[2]?.aborted).toBe(true);
  expect(await abandoned).toMatchObject({ name: 'AbortError' });
  expect((await replacement).url).toBe('blob:image-1');
  stalled.resolve(imageBytes);
});

test('a reopened view and an equivalent update join the transfer still in progress', async () => {
  const transfer = createDeferred<Uint8Array>();
  download.mockReturnValueOnce(transfer.promise);
  const controller = new AbortController();
  const waitingController = new AbortController();
  const abandoned = lease('project', controller.signal).catch((error: unknown) => error);
  const waiting = lease('project', waitingController.signal).catch((error: unknown) => error);
  controller.abort();
  await Promise.resolve();
  waitingController.abort();
  const updated = lease();
  const reopened = lease();
  transfer.resolve(imageBytes);

  const [existingImage, reopenedImage] = await Promise.all([updated, reopened]);
  expect(await abandoned).toMatchObject({ name: 'AbortError' });
  expect(await waiting).toMatchObject({ name: 'AbortError' });
  expect(download).toHaveBeenCalledOnce();
  expect(download.mock.calls[0]?.[2]?.aborted).toBe(false);
  expect(existingImage.url).toBe(reopenedImage.url);
  expect(create).toHaveBeenCalledOnce();
});

test.each([
  false,
  true,
])('an equivalent update rejoins a download with another viewer: %s', async hasOtherViewer => {
  const transfer = createDeferred<Uint8Array>();
  download.mockReturnValueOnce(transfer.promise);
  const controller = new AbortController();
  const first = lease('project', controller.signal).catch((error: unknown) => error);
  const waiting = hasOtherViewer ? lease() : undefined;
  controller.abort();
  const updated = lease();
  transfer.resolve(imageBytes);

  expect(await first).toMatchObject({ name: 'AbortError' });
  expect((await updated).url).toBe('blob:image-1');
  if (waiting) expect((await waiting).url).toBe('blob:image-1');
  expect(download).toHaveBeenCalledOnce();
});

test('revokes visible and idle URLs on replacement and requires a fresh read', async () => {
  const first = await lease();
  const idle = await lease('another-project');
  idle.release();
  expect(first.url).not.toBe(idle.url);

  saveSupabaseSession({ accessToken: 'synthetic-second-session', user: { id: 'second' } });
  expect(revoke.mock.calls).toEqual([[first.url], [idle.url]]);
  const next = await lease();
  expect(download).toHaveBeenCalledTimes(3);
  expect(next.url).not.toBe(first.url);
  first.release();
  clearSupabaseSession();
  expect(revoke.mock.calls).toEqual([[first.url], [idle.url], [next.url]]);
  next.release();
});

test('rejects an old session response that arrives after a replacement session starts', async () => {
  const delayed = createDeferred<Uint8Array>();
  download.mockReturnValueOnce(delayed.promise);
  const original = lease();
  clearSupabaseSession();
  saveSupabaseSession({ accessToken: 'synthetic-replacement', user: { id: 'second' } });

  const current = await lease();
  delayed.resolve(imageBytes);
  await expect(original).rejects.toMatchObject({ name: 'AbortError' });
  expect(create).toHaveBeenCalledOnce();
  expect(download.mock.calls[0]?.[2]?.aborted).toBe(true);
  expect(current.url).toBe('blob:image-1');
  current.release();
});
