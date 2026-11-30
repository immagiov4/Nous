import type { ProjectDocumentImageAsset } from '@shared/project/projectAsset';

import type { PdfDocumentImageAsset } from '../../../types.ts';
import { acquireProjectImageUrl } from './projectImageUrls.ts';

export interface ResolvedProjectDocumentImage {
  readonly release: () => void;
  readonly src: string;
}

const isDurableDocumentImage = (image: PdfDocumentImageAsset): image is ProjectDocumentImageAsset =>
  'asset' in image;

export const asLegacyProjectDocumentImage = (
  image: PdfDocumentImageAsset
): ResolvedProjectDocumentImage | null =>
  isDurableDocumentImage(image) ? null : { release: () => {}, src: image.dataUrl };

export const resolveProjectDocumentImage = async ({
  image,
  projectId,
  signal,
}: {
  readonly image: PdfDocumentImageAsset;
  readonly projectId?: string | null;
  readonly signal: AbortSignal;
}): Promise<ResolvedProjectDocumentImage> => {
  if (isDurableDocumentImage(image)) {
    const { url, release } = await acquireProjectImageUrl(projectId || '', image.asset, signal);
    return { release, src: url };
  }
  return { release: () => {}, src: image.dataUrl };
};
