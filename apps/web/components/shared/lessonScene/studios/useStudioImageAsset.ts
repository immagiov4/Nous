import { type ProjectAssetRef, projectAssetRefsMatch } from '@shared/project/projectAsset';
import { useEffect, useState } from 'react';
import { useProjectImageSession } from '../../../../hooks/useProjectImageSession.ts';
import { resolveProjectImageAsset } from '../../../../services/projects/assets/projectVisualResolver.ts';

type ImageResolution = { asset: ProjectAssetRef; projectId: string; session: number; url?: string };

/** Retain the decoded raster while a replacement view requests the same verified asset. */
export function useStudioImageAsset(asset?: ProjectAssetRef, projectId?: string | null) {
  const [image, setImage] = useState<ImageResolution>();
  const session = useProjectImageSession(Boolean(asset));
  useEffect(() => {
    if (!asset || !projectId) return;
    const controller = new AbortController();
    let release: (() => void) | undefined;
    void resolveProjectImageAsset(projectId, asset, controller.signal)
      .then(async resource => {
        if (controller.signal.aborted) {
          resource.release();
          return;
        }
        release = resource.release;
        const raster = new Image();
        raster.src = resource.url;
        await raster.decode();
        if (!controller.signal.aborted) setImage({ asset, projectId, session, url: resource.url });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        release?.();
        release = undefined;
        setImage({ asset, projectId, session });
      });
    return () => {
      controller.abort();
      release?.();
    };
  }, [asset, projectId, session]);
  const currentImage =
    asset &&
    image?.projectId === projectId &&
    image?.session === session &&
    projectAssetRefsMatch(image.asset, asset)
      ? image
      : undefined;
  return {
    url: currentImage?.url,
    unavailable: Boolean(asset && (!projectId || (currentImage && !currentImage.url))),
  };
}
