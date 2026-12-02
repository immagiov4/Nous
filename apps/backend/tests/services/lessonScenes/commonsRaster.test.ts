import { expect, test, vi } from 'vitest';
import { inspectCommonsRaster } from '../../../src/services/lessonScenes/commonsRaster.js';

const canvasLoaded = vi.hoisted(() => vi.fn());
vi.mock('@napi-rs/canvas', async importOriginal => {
  canvasLoaded();
  return importOriginal();
});

test('loads the raster decoder on demand and retries a failed import', async () => {
  expect(canvasLoaded).not.toHaveBeenCalled();
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMd0AAAAASUVORK5CYII=',
    'base64'
  );
  const inspect = () =>
    inspectCommonsRaster({ bytes, mediaType: 'image/png' }, new AbortController().signal);
  const error = new Error('Canvas import failed');
  canvasLoaded.mockImplementationOnce(() => {
    throw error;
  });
  await expect(inspect()).rejects.toMatchObject({ cause: error });
  expect(canvasLoaded).toHaveBeenCalledOnce();
  vi.doUnmock('@napi-rs/canvas');
  await expect(inspect()).resolves.toMatchObject({ width: 1, height: 1 });
});
