import { expect, test, vi } from 'vitest';
import { loadSceneIconNodes, readSceneIconNodes } from '../../../utils/visuals/sceneIconNodes.ts';

test('loads and caches icon paths on the next request after a failed load', async () => {
  vi.doMock('@tabler-icon-nodes', () => {
    throw new Error('Icon asset unavailable');
  });
  const reportFailure = vi.spyOn(console, 'error').mockImplementation(() => {});

  try {
    await expect(loadSceneIconNodes()).rejects.toThrow();
    expect(readSceneIconNodes()).toBeNull();

    vi.doUnmock('@tabler-icon-nodes');
    const nodes = { point: [['circle', { r: '4' }]] };
    vi.doMock('@tabler-icon-nodes', () => ({ default: nodes }));

    await expect(loadSceneIconNodes()).resolves.toBe(nodes);
    expect(readSceneIconNodes()).toBe(nodes);
  } finally {
    vi.doUnmock('@tabler-icon-nodes');
    reportFailure.mockRestore();
  }
});
