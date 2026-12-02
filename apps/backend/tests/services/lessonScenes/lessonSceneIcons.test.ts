import { expect, test, vi } from 'vitest';
import {
  loadIconIndex,
  nearestIcons,
} from '../../../src/services/lessonScenes/lessonSceneIcons.js';

const resolveIcon = vi.hoisted(() => vi.fn());
vi.mock('node:module', async importOriginal => {
  const actual = await importOriginal<typeof import('node:module')>();
  return {
    ...actual,
    createRequire: (url: string | URL) => {
      const require = actual.createRequire(url);
      const resolve = require.resolve;
      require.resolve = Object.assign(
        (id: string, options?: { paths?: string[] }) => {
          if (id === '@tabler/icons/outline/point.svg') resolveIcon();
          return resolve(id, options);
        },
        { paths: resolve.paths }
      );
      return require;
    },
  };
});

test('resolves the Tabler catalog only when the index is requested', async () => {
  expect(resolveIcon).not.toHaveBeenCalled();
  resolveIcon.mockImplementationOnce(() => {
    throw new Error('test catalog unavailable');
  });
  await expect(loadIconIndex('test-embedding-model')).rejects.toThrow('test catalog unavailable');
  expect(resolveIcon).toHaveBeenCalledOnce();
});

test('returns the same best icons as a stable full sort, including ties at the cutoff', () => {
  const icons = Array.from({ length: 5_184 }, (_, row) => ({
    category: '',
    name: `icon-${row}`,
    tags: [],
  }));
  const vectors = icons.map((_, row) => Float32Array.of(row % 29, row % 3));
  const query = Float32Array.of(1, -2);
  const reference = icons
    .map((icon, row) => ({ icon, score: (row % 29) - 2 * (row % 3) }))
    .sort((first, second) => second.score - first.score);

  for (const count of [-icons.length - 1, -3, -1, 0, 1, 12, icons.length, icons.length + 1]) {
    expect(nearestIcons({ icons, vectors }, query, count)).toEqual(
      reference.slice(0, count).map(({ icon }) => icon)
    );
  }
});
