// @vitest-environment jsdom
import type { ProjectAssetRef } from '@shared/projectAsset';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { clearSupabaseSession, saveSupabaseSession } from '../../../services/auth/supabaseAuth.ts';
import { downloadProjectAssetBytes } from '../../../services/projects/projectAssetClient.ts';
import { acquireProjectImageUrl } from '../../../services/projects/projectImageUrls.ts';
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
  download.mockResolvedValue(imageBytes);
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
  abandoned.abort();
  response.resolve(imageBytes);

  await expect(first).rejects.toMatchObject({ name: 'AbortError' });
  const image = await second;
  expect(download).toHaveBeenCalledOnce();
  expect(download.mock.calls[0]?.[2]?.aborted).toBe(false);
  expect(image.url).toBe('blob:image-1');
  image.release();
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
