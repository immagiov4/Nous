// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import type { ProjectDocumentImageAsset } from '@shared/project/projectAsset';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import ResolvedPdfImage from '../../../components/shared/ResolvedPdfImage.tsx';
import { resolveProjectDocumentImage } from '../../../services/projects/assets/projectDocumentImageResolver.ts';

vi.mock(
  '../../../services/projects/assets/projectDocumentImageResolver.ts',
  async importOriginal => ({
    ...(await importOriginal()),
    resolveProjectDocumentImage: vi.fn(),
  })
);

const durableImage: ProjectDocumentImageAsset = {
  asset: {
    byteSize: 4,
    hash: 'b'.repeat(64),
    id: 'a'.repeat(64),
    mediaType: 'image/png',
  },
  id: 'pdf-image-logical-1',
  sourceOrder: 1,
  textAfter: 'dopo',
  textBefore: 'prima',
};

beforeEach(() => {
  vi.clearAllMocks();
});

test('reserves the stored image ratio through asset resolution and decoding', async () => {
  let finish!: (result: { release: () => void; src: string }) => void;
  vi.mocked(resolveProjectDocumentImage).mockImplementation(
    () =>
      new Promise(resolve => {
        finish = resolve;
      })
  );
  const image = { ...durableImage, intrinsicWidth: 600, intrinsicHeight: 400 };
  render(<ResolvedPdfImage alt="Circuit" image={image} className="block w-full" />);
  expect(screen.queryByRole('img', { name: 'Circuit' })).not.toBeInTheDocument();
  const pending = screen.getByRole('presentation', { hidden: true });
  expect(pending).toHaveAttribute('width', '600');
  expect(pending).toHaveAttribute('height', '400');
  expect(pending).not.toHaveAttribute('src');
  finish({ release: vi.fn(), src: 'blob:circuit' });
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'Circuit' })).toHaveAttribute('src', 'blob:circuit')
  );
  expect(screen.getByRole('img', { name: 'Circuit' })).toHaveAttribute('width', '600');
  expect(screen.getByRole('img', { name: 'Circuit' })).toHaveAttribute('height', '400');
});

test('renders a durable PDF image and aborts/releases it on unmount', async () => {
  const release = vi.fn();
  vi.mocked(resolveProjectDocumentImage).mockResolvedValue({
    release,
    src: 'blob:verified-pdf-image',
  });

  const rendered = render(
    <ResolvedPdfImage alt="Schema verificato" image={durableImage} projectId="project-1" />
  );

  expect(await screen.findByRole('img', { name: 'Schema verificato' })).toHaveAttribute(
    'src',
    'blob:verified-pdf-image'
  );
  const signal = vi.mocked(resolveProjectDocumentImage).mock.calls[0]?.[0].signal;
  expect(signal?.aborted).toBe(false);

  rendered.unmount();
  await waitFor(() => expect(release).toHaveBeenCalledOnce());
  expect(signal?.aborted).toBe(true);
});

test('releases a late result after unmount instead of exposing it', async () => {
  const release = vi.fn();
  let finish: ((result: { release: () => void; src: string }) => void) | undefined;
  vi.mocked(resolveProjectDocumentImage).mockImplementation(
    () =>
      new Promise(resolve => {
        finish = resolve;
      })
  );

  const rendered = render(
    <ResolvedPdfImage alt="Schema verificato" image={durableImage} projectId="project-1" />
  );
  rendered.unmount();
  finish?.({ release, src: 'blob:late-pdf-image' });

  await waitFor(() => expect(release).toHaveBeenCalledOnce());
  expect(screen.queryByRole('img', { name: 'Schema verificato' })).not.toBeInTheDocument();
});

test('aborts and releases the previous image before resolving a new project', async () => {
  const firstRelease = vi.fn();
  const secondRelease = vi.fn();
  vi.mocked(resolveProjectDocumentImage)
    .mockResolvedValueOnce({ release: firstRelease, src: 'blob:first-project' })
    .mockResolvedValueOnce({ release: secondRelease, src: 'blob:second-project' });

  const rendered = render(
    <ResolvedPdfImage alt="Schema verificato" image={durableImage} projectId="project-1" />
  );
  expect(await screen.findByRole('img', { name: 'Schema verificato' })).toHaveAttribute(
    'src',
    'blob:first-project'
  );
  const firstSignal = vi.mocked(resolveProjectDocumentImage).mock.calls[0]?.[0].signal;

  rendered.rerender(
    <ResolvedPdfImage alt="Schema verificato" image={durableImage} projectId="project-2" />
  );

  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'Schema verificato' })).toHaveAttribute(
      'src',
      'blob:second-project'
    )
  );
  expect(firstSignal?.aborted).toBe(true);
  expect(firstRelease).toHaveBeenCalledOnce();

  rendered.unmount();
  expect(secondRelease).toHaveBeenCalledOnce();
});

test('keeps a visible fallback when a persisted image cannot be retrieved', async () => {
  vi.mocked(resolveProjectDocumentImage).mockRejectedValue(new Error('asset unavailable'));
  const onUnavailable = vi.fn();

  render(
    <ResolvedPdfImage
      alt="Schema persistito"
      className="h-12 rounded-xl"
      image={durableImage}
      projectId="project-1"
      onUnavailable={onUnavailable}
    />
  );

  expect(await screen.findByRole('img', { name: 'Immagine non disponibile' })).toHaveClass(
    'h-12',
    'rounded-xl'
  );
  await waitFor(() => expect(onUnavailable).toHaveBeenCalledWith('pdf-image-logical-1'));
});

test('reports an image decoding failure to its owner and preserves the caller error event', async () => {
  vi.mocked(resolveProjectDocumentImage).mockResolvedValue({
    release: () => {},
    src: 'blob:broken',
  });
  const onUnavailable = vi.fn();
  const onError = vi.fn();
  render(
    <ResolvedPdfImage
      alt="Figura"
      image={durableImage}
      projectId="project-1"
      onUnavailable={onUnavailable}
      onError={onError}
    />
  );
  const image = await screen.findByRole('img', { name: 'Figura' });
  fireEvent.error(image);
  expect(onUnavailable).toHaveBeenCalledWith('pdf-image-logical-1');
  expect(onError.mock.calls[0]?.[0].target).toBe(image);
});

test('retries a transient image error when a new resolution reuses the verified URL', async () => {
  const src = 'blob:retained-figure';
  vi.mocked(resolveProjectDocumentImage)
    .mockResolvedValueOnce({ release: vi.fn(), src })
    .mockResolvedValueOnce({ release: vi.fn(), src });
  const rendered = render(
    <ResolvedPdfImage alt="Figura" image={durableImage} projectId="project-1" />
  );

  fireEvent.error(await screen.findByRole('img', { name: 'Figura' }));
  expect(screen.getByRole('img', { name: 'Immagine non disponibile' })).toBeVisible();

  rendered.rerender(
    <ResolvedPdfImage alt="Figura" image={{ ...durableImage }} projectId="project-1" />
  );

  expect(await screen.findByRole('img', { name: 'Figura' })).toHaveAttribute('src', src);
});

test('a new image element finishes its own decode even when the resolved URL was already used', async () => {
  const src = 'blob:retained-figure';
  vi.mocked(resolveProjectDocumentImage)
    .mockResolvedValueOnce({ release: vi.fn(), src })
    .mockRejectedValueOnce(new Error('replacement unavailable'))
    .mockResolvedValueOnce({ release: vi.fn(), src });
  const renderImage = (image: ProjectDocumentImageAsset) => (
    <ResolvedPdfImage alt="Figura" image={image} projectId="project-1" />
  );
  const rendered = render(renderImage(durableImage));
  const first = await screen.findByRole('img', { name: 'Figura' });
  Object.defineProperty(first, 'decode', { value: async () => {} });
  fireEvent.load(first);
  await waitFor(() => expect(first).toHaveAttribute('aria-busy', 'false'));

  rendered.rerender(
    renderImage({ ...durableImage, asset: { ...durableImage.asset, id: 'c'.repeat(64) } })
  );
  expect(await screen.findByRole('img', { name: 'Immagine non disponibile' })).toBeVisible();
  rendered.rerender(renderImage(durableImage));

  const returned = await screen.findByRole('img', { name: 'Figura' });
  expect(returned).not.toBe(first);
  expect(returned).toHaveAttribute('src', src);
  expect(returned).toHaveAttribute('aria-busy', 'true');
  Object.defineProperty(returned, 'decode', { value: async () => {} });
  fireEvent.load(returned);
  await waitFor(() => expect(returned).toHaveAttribute('aria-busy', 'false'));
});
