// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { ImageAnnotateSpecSchema } from '@shared/lessonStudios/imageAnnotateSpec';
import type { GeometryLessonScene } from '@shared/playback/lessonScene';
import type { ProjectLessonVisual } from '@shared/project/projectAsset';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import GeneratedVisualFrame from '../../../components/shared/GeneratedVisualFrame.tsx';
import { LessonSceneVisual } from '../../../components/shared/lessonScene/LessonSceneVisual.tsx';
import { algorithmRenderer } from '../../../components/shared/lessonScene/studios/algorithmRenderer.ts';
import { useStudioImageAsset } from '../../../components/shared/lessonScene/studios/useStudioImageAsset.ts';
import { useResolvedProjectVisual } from '../../../hooks/useResolvedProjectVisual.ts';
import { clearSupabaseSession, saveSupabaseSession } from '../../../services/auth/supabaseAuth.ts';
import {
  resolveProjectImageAsset,
  resolveProjectVisual,
} from '../../../services/projects/assets/projectVisualResolver.ts';
import { createDeferred } from '../../helpers/deferred.ts';

vi.mock('../../../services/projects/assets/projectVisualResolver.ts', () => ({
  resolveProjectVisual: vi.fn(),
  resolveProjectImageAsset: vi.fn(),
}));

const durableVisual: ProjectLessonVisual = {
  altText: 'Diagramma verificato',
  createdAt: '2026-07-29T12:00:00.000Z',
  id: 'durable-visual',
  render: {
    asset: {
      byteSize: 12,
      hash: 'b'.repeat(64),
      id: 'a'.repeat(64),
      mediaType: 'image/png',
    },
    kind: 'image',
  },
  slotId: 'slot-1',
  title: 'Diagramma',
};

function annotationScene(): GeometryLessonScene {
  const { render: visual } = durableVisual;
  if (visual.kind !== 'image') throw new Error('Expected fixture raster');
  return {
    type: 'geometry',
    title: 'Diagramma',
    body: '',
    groups: [],
    items: [],
    note: '',
    quote: '',
    autoplay: true,
    narration: 'Osserva il centro.',
    studioCues: [{ anchor: 'Osserva il centro.' }],
    geometryStudio: {
      id: 'image-annotate',
      asset: { ...visual.asset, mediaType: 'image/png' },
      spec: {
        title: 'Diagramma',
        alt: 'Un diagramma di riferimento',
        image: {
          title: 'Example.png',
          source: 'https://commons.wikimedia.org/wiki/File:Example.png',
          author: 'Author',
          license: 'Public domain',
          licenseUrl: '',
          width: 640,
          height: 480,
        },
        beats: [{ at: 'b1', label: 'Il centro' }],
      },
    },
  };
}

test('credits a generated annotation after decode and advances to the next cue', async () => {
  const initial = annotationScene();
  const { geometryStudio } = initial;
  if (geometryStudio.id !== 'image-annotate') throw new Error('Expected annotation fixture');
  const scene = {
    ...initial,
    narration: 'Osserva il diagramma. Poi guarda il centro.',
    studioCues: [{ anchor: 'Osserva il diagramma.' }, { anchor: 'Poi guarda il centro.' }],
    geometryStudio: {
      ...geometryStudio,
      spec: ImageAnnotateSpecSchema.parse({
        ...geometryStudio.spec,
        beats: [{ at: 'b1' }, { at: 'b2', label: 'Il centro' }],
        image: {
          kind: 'generated',
          provider: 'openrouter',
          model: 'example/image-model',
          width: 640,
          height: 480,
        },
      }),
    },
  };
  const decoding = createDeferred();
  const decode = vi.fn(() => decoding.promise);
  vi.stubGlobal(
    'Image',
    class {
      decode = decode;
    }
  );
  const observe = vi.fn();
  let enterViewport = () => {};
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(
        onVisibility: (entries: Pick<IntersectionObserverEntry, 'isIntersecting'>[]) => void
      ) {
        enterViewport = () => onVisibility([{ isIntersecting: true }]);
      }
      observe = observe;
      disconnect() {}
    }
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 600, 300)
  );
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.mocked(resolveProjectImageAsset).mockResolvedValueOnce({
    url: 'blob:delayed',
    release: vi.fn(),
  });
  const { container } = render(<LessonSceneVisual scene={scene} projectId="project-1" />);

  await waitFor(() =>
    expect(resolveProjectImageAsset).toHaveBeenCalledWith(
      'project-1',
      scene.geometryStudio.asset,
      expect.any(AbortSignal)
    )
  );
  expect(container.querySelector('.image-annotation')).toHaveAttribute('aria-busy', 'true');
  expect(container.querySelector('.image-annotation-chart')).toBeNull();
  expect(screen.queryByText('AI illustration')).toBeNull();
  expect(observe).not.toHaveBeenCalled();

  await act(async () => decoding.resolve());
  expect(decode).toHaveBeenCalledOnce();
  expect(container.querySelector('.image-annotation-chart image')).toHaveAttribute(
    'href',
    'blob:delayed'
  );
  expect(screen.getByText('AI illustration')).toBeVisible();
  expect(screen.queryByRole('link')).toBeNull();
  const label = container.querySelector('.image-annotation-label');
  expect(label?.parentElement).toHaveAttribute('visibility', 'hidden');
  expect(observe).toHaveBeenCalledOnce();

  vi.useFakeTimers();
  try {
    act(() => enterViewport());
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(label?.parentElement).toHaveAttribute('visibility', 'visible');
    expect(label?.querySelector('title')).toHaveTextContent('Il centro');
  } finally {
    vi.useRealTimers();
  }
});

test('keeps one image drawing when the stage resizes twice before playback', () => {
  const scene = annotationScene();
  const host = document.createElement('div');
  let width = 1000;
  let resize = () => {};
  vi.spyOn(host, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, width, 508));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(onResize: () => void) {
        resize = onResize;
      }
      observe() {}
      disconnect() {}
    }
  );
  vi.useFakeTimers();
  const renderer = algorithmRenderer(host, scene, false, { imageUrl: 'blob:verified-asset' });
  try {
    resize();
    vi.advanceTimersToNextFrame();
    width = 900;
    resize();
    vi.advanceTimersToNextFrame();
    renderer.render({ durationMs: 2000, elapsedMs: 1000 });

    const drawings = [...host.querySelectorAll('[data-studio="image-annotate"] > svg')];
    expect(drawings).toHaveLength(1);
    expect(drawings[0]).toHaveAttribute('viewBox', '0 0 900 508');
    expect(drawings[0].querySelector('image')).toHaveAttribute('href', 'blob:verified-asset');
  } finally {
    renderer.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

test('opens the stored annotation raster and replaces its URL on regeneration', async () => {
  vi.stubGlobal(
    'Image',
    class {
      decode = async () => {};
    }
  );
  const { render: visual } = durableVisual;
  if (visual.kind !== 'image') throw new Error('Expected fixture raster');
  const nextAsset = { ...visual.asset, id: 'd'.repeat(64) };
  const releaseFirst = vi.fn();
  const releaseSecond = vi.fn();
  const resolver = vi.mocked(resolveProjectImageAsset);
  resolver
    .mockResolvedValueOnce({ url: 'blob:original', release: releaseFirst })
    .mockResolvedValueOnce({ url: 'blob:replacement', release: releaseSecond });
  const { result, rerender, unmount } = renderHook(
    ({ asset }) => useStudioImageAsset(asset, 'project-1'),
    { initialProps: { asset: visual.asset } }
  );
  await waitFor(() => expect(result.current.url).toBe('blob:original'));
  const firstSignal = resolver.mock.calls[0]?.[2];
  expect(resolver).toHaveBeenNthCalledWith(1, 'project-1', visual.asset, firstSignal);
  rerender({ asset: nextAsset });
  expect(result.current.url).toBeUndefined();
  expect(firstSignal?.aborted).toBe(true);
  expect(releaseFirst).toHaveBeenCalledOnce();
  await waitFor(() => expect(result.current.url).toBe('blob:replacement'));
  expect(resolver).toHaveBeenNthCalledWith(2, 'project-1', nextAsset, expect.any(AbortSignal));
  unmount();
  expect(releaseSecond).toHaveBeenCalledOnce();
});

test('renders a resolved durable visual and aborts/releases it on unmount', async () => {
  const release = vi.fn();
  vi.mocked(resolveProjectVisual).mockResolvedValue({
    release,
    trustedImageUrl: true,
    visual: {
      altText: 'Diagramma verificato',
      code: 'blob:verified-asset',
      createdAt: durableVisual.createdAt,
      id: durableVisual.id,
      kind: 'image',
      title: 'Diagramma',
    },
  });

  const rendered = render(
    <GeneratedVisualFrame projectId="project-1" title="Diagramma" visual={durableVisual} />
  );

  expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
  expect(await screen.findByRole('img', { name: 'Diagramma verificato' })).toHaveAttribute(
    'src',
    'blob:verified-asset'
  );
  const signal = vi.mocked(resolveProjectVisual).mock.calls[0]?.[0].signal;
  expect(signal?.aborted).toBe(false);

  rendered.unmount();
  await waitFor(() => expect(release).toHaveBeenCalledOnce());
  expect(signal?.aborted).toBe(true);
});

test('keeps an inline autoplay scene ready when the same account establishes a new session', async () => {
  const scene: GeometryLessonScene = {
    ...annotationScene(),
    geometryStudio: {
      id: 'function-plot',
      spec: {
        family: 'quadratic',
        xRange: [-2, 2],
        yRange: [-4, 4],
        keyframes: [{ params: { a: 1, b: 0, c: 0 } }],
      },
    },
  };
  const stored: ProjectLessonVisual = { ...durableVisual, render: { kind: 'scene', scene } };
  const release = vi.fn();
  const resolve = vi.mocked(resolveProjectVisual);
  resolve.mockClear();
  resolve.mockResolvedValue({
    release,
    trustedImageUrl: false,
    visual: {
      code: '',
      createdAt: stored.createdAt,
      id: stored.id,
      kind: 'scene',
      scene,
      title: stored.title ?? '',
    },
  });
  saveSupabaseSession({ accessToken: 'synthetic-session-a', user: { id: 'same-account' } });
  const { result, unmount } = renderHook(() => useResolvedProjectVisual(stored, 'project'));
  try {
    await waitFor(() => expect(result.current.status).toBe('ready'));
    await act(async () => {
      saveSupabaseSession({ accessToken: 'synthetic-session-b', user: { id: 'same-account' } });
    });
    expect(result.current.status).toBe('ready');
    expect(result.current.result?.visual.scene).toBe(scene);
    expect(resolve).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
  } finally {
    unmount();
    clearSupabaseSession();
  }
});
