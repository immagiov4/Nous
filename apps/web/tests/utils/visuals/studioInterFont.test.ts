import { afterEach, beforeEach, expect, test, vi } from 'vitest';

beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test.each(['', '<html>'])('rejects invalid WOFF2 response body %j', async body => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));
  const { isStudioInterFontLoaded, loadStudioInterFont } = await import(
    '../../../utils/visuals/studioInterFont'
  );

  await expect(loadStudioInterFont()).rejects.toThrow('WOFF2');
  expect(isStudioInterFontLoaded()).toBe(false);
});

test('bypasses the HTTP cache when retrying a failed production font request', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  const font = Uint8Array.of(0x77, 0x4f, 0x46, 0x32, 0);
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(font));
  vi.stubGlobal('fetch', fetch);
  const { loadStudioInterFont, readStudioInterFont } = await import(
    '../../../utils/visuals/studioInterFont'
  );

  await expect(loadStudioInterFont()).rejects.toThrow('404');
  await expect(loadStudioInterFont()).resolves.toEqual(font);
  expect(readStudioInterFont()).toEqual(font);
  expect(fetch).toHaveBeenNthCalledWith(1, expect.any(String), { cache: 'force-cache' });
  expect(fetch).toHaveBeenNthCalledWith(2, expect.any(String), { cache: 'reload' });
});
