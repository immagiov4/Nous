import { COURSE_COVER_PROMPT_VERSION } from '@shared/course/courseCoverPrompt';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { requestGeneratedImage } from '../../../../services/openrouter/artifacts/imageClient.ts';
import { callOpenRouter } from '../../../../services/openrouter/transport/client.ts';
import {
  ensureProjectCover,
  getProjectCoverDataUrl,
} from '../../../../services/projects/assets/courseCover.ts';

vi.mock('../../../../services/openrouter/artifacts/imageClient.ts', () => ({
  requestGeneratedImage: vi.fn(),
}));
vi.mock('../../../../services/openrouter/transport/client.ts', () => ({
  callOpenRouter: vi.fn(),
}));

const callOpenRouterMock = vi.mocked(callOpenRouter);
const requestGeneratedImageMock = vi.mocked(requestGeneratedImage);

describe('course covers', () => {
  const optimizeCover = vi.fn(async () => 'data:image/webp;base64,b3B0aW1pemVk');

  beforeEach(() => {
    callOpenRouterMock.mockReset();
    callOpenRouterMock.mockResolvedValue(
      JSON.stringify({
        subject: 'A cutaway model of a suspension bridge under load',
        composition: 'Low three-quarter view with the bridge deck crossing the frame diagonally',
        distinctiveDetails:
          'Visible tension cables, force arrows made from physical brass rods, and a cracked test beam',
        dominantColor: 'muted copper',
      })
    );
    requestGeneratedImageMock.mockReset();
    optimizeCover.mockClear();
  });

  test('returns an existing stored cover without generating another image', async () => {
    const loadCover = vi.fn(async () => ({
      data: 'c3RvcmVk',
      mimeType: 'image/webp',
      name: 'project-stored-cover-v3.webp',
    }));
    const saveCover = vi.fn();

    const dataUrl = await ensureProjectCover({
      loadCover,
      projectId: 'project-stored',
      saveCover,
      title: 'Stored course',
    });

    expect(dataUrl).toBe('data:image/webp;base64,c3RvcmVk');
    expect(loadCover).toHaveBeenCalledTimes(1);
    expect(callOpenRouterMock).not.toHaveBeenCalled();
    expect(requestGeneratedImageMock).not.toHaveBeenCalled();
    expect(saveCover).not.toHaveBeenCalled();
    expect(optimizeCover).not.toHaveBeenCalled();
  });

  test('shares the initial storage check without sharing covers between projects or later calls', async () => {
    const loadCover = vi.fn(async (projectId: string) => ({
      data: btoa(projectId),
      mimeType: 'image/webp',
      name: `${projectId}-cover-v3.webp`,
    }));
    const saveCover = vi.fn();
    const request = (projectId: string) => ({ loadCover, projectId, saveCover, title: projectId });

    const [first, second, duplicate] = await Promise.all([
      ensureProjectCover(request('first')),
      ensureProjectCover(request('second')),
      ensureProjectCover(request('first')),
    ]);

    expect(first).toBe(`data:image/webp;base64,${btoa('first')}`);
    expect(second).toBe(`data:image/webp;base64,${btoa('second')}`);
    expect(duplicate).toBe(first);
    expect(loadCover.mock.calls).toEqual([['first'], ['second']]);
    await expect(ensureProjectCover(request('first'))).resolves.toBe(first);
    expect(loadCover.mock.calls).toEqual([['first'], ['second'], ['first']]);
    expect(saveCover).not.toHaveBeenCalled();
    expect(requestGeneratedImageMock).not.toHaveBeenCalled();
  });

  test('shares one generation while the same missing cover is requested twice', async () => {
    requestGeneratedImageMock.mockResolvedValue({
      dataUrl: 'data:image/png;base64,Z2VuZXJhdGVk',
      mediaType: 'image/png',
    });
    const loadCover = vi.fn(async () => null);
    const saveCover = vi.fn(async () => {});
    const request = {
      loadCover,
      optimizeCover,
      projectId: 'project-missing',
      saveCover,
      title: 'Distributed systems',
    };

    const [firstUrl, secondUrl] = await Promise.all([
      ensureProjectCover(request),
      ensureProjectCover(request),
    ]);

    expect(firstUrl).toBe('data:image/webp;base64,b3B0aW1pemVk');
    expect(secondUrl).toBe(firstUrl);
    expect(loadCover).toHaveBeenCalledTimes(1);
    expect(requestGeneratedImageMock).toHaveBeenCalledTimes(1);
    expect(callOpenRouterMock).toHaveBeenCalledWith(
      expect.objectContaining({
        modelSlot: 'artifact',
      })
    );
    expect(requestGeneratedImageMock).toHaveBeenCalledWith(
      expect.stringContaining('A cutaway model of a suspension bridge under load')
    );
    expect(saveCover).toHaveBeenCalledWith('project-missing', {
      data: 'b3B0aW1pemVk',
      mimeType: 'image/webp',
      name: 'project-missing-cover-v3.webp',
    });
  });

  test('uses short project context while planning a specific visual direction', async () => {
    requestGeneratedImageMock.mockResolvedValue({
      dataUrl: 'data:image/webp;base64,Y292ZXI=',
      mediaType: 'image/webp',
    });

    await ensureProjectCover({
      context: 'Source: structural-mechanics.pdf. Source kind: document.',
      loadCover: vi.fn(async () => null),
      optimizeCover,
      projectId: 'project-context',
      saveCover: vi.fn(async () => {}),
      title: 'Structural mechanics',
    });

    expect(callOpenRouterMock).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({
            role: 'user',
            content: expect.stringContaining('structural-mechanics.pdf'),
          }),
        ]),
      })
    );
  });

  test('compresses a current-generation cover without regenerating it', async () => {
    let storedCover = {
      data: 'djJjb3Zlcg==',
      mimeType: 'image/png',
      name: `project-refresh-cover-v${COURSE_COVER_PROMPT_VERSION}.png`,
    };
    const loadCover = vi.fn(async () => storedCover);
    const saveCover = vi.fn(async (_projectId: string, cover: typeof storedCover) => {
      storedCover = cover;
    });
    const request = {
      loadCover,
      optimizeCover,
      projectId: 'project-refresh',
      saveCover,
      title: 'Applied thermodynamics',
    };

    const refreshedUrl = await ensureProjectCover(request);
    const reusedUrl = await ensureProjectCover(request);

    expect(refreshedUrl).toBe('data:image/webp;base64,b3B0aW1pemVk');
    expect(reusedUrl).toBe(refreshedUrl);
    expect(optimizeCover).toHaveBeenCalledWith('data:image/png;base64,djJjb3Zlcg==');
    expect(callOpenRouterMock).not.toHaveBeenCalled();
    expect(requestGeneratedImageMock).not.toHaveBeenCalled();
    expect(saveCover).toHaveBeenCalledTimes(1);
  });

  test('does not build a data URL for an empty file', () => {
    expect(getProjectCoverDataUrl({ data: '', mimeType: 'image/png', name: 'empty.png' })).toBe(
      undefined
    );
  });

  test('opens the storage circuit after one failed probe', async () => {
    const loadCover = vi.fn(async () => {
      throw new Error('cover table unavailable');
    });
    const saveCover = vi.fn(async () => {});

    const results = await Promise.allSettled([
      ensureProjectCover({ loadCover, projectId: 'missing-1', saveCover, title: 'First' }),
      ensureProjectCover({ loadCover, projectId: 'missing-2', saveCover, title: 'Second' }),
    ]);

    expect(results.every(result => result.status === 'rejected')).toBe(true);
    expect(loadCover).toHaveBeenCalledTimes(1);
    expect(requestGeneratedImageMock).not.toHaveBeenCalled();
  });
});
