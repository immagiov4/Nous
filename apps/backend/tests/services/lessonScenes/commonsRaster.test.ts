import { expect, test, vi } from 'vitest';
import { inspectCommonsRaster } from '../../../src/services/lessonScenes/commonsRaster.js';

const canvasLoaded = vi.hoisted(() => vi.fn());
vi.mock('@napi-rs/canvas', async importOriginal => {
  canvasLoaded();
  return importOriginal();
});

test('loads the raster decoder only when inspecting image dimensions', async () => {
  expect(canvasLoaded).not.toHaveBeenCalled();
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMd0AAAAASUVORK5CYII=',
    'base64'
  );
  await expect(
    inspectCommonsRaster({ bytes, mediaType: 'image/png' }, new AbortController().signal)
  ).resolves.toMatchObject({ width: 1, height: 1 });
  expect(canvasLoaded).toHaveBeenCalledOnce();
});
