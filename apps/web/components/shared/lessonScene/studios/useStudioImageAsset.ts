import type { ProjectAssetRef } from '@shared/projectAsset';
import { useEffect, useState } from 'react';
import { useProjectImageSession } from '../../../../hooks/useProjectImageSession.ts';
import { resolveProjectImageAsset } from '../../../../services/projects/projectVisualResolver.ts';

type ImageResolution = { asset: ProjectAssetRef; projectId: string; session: number; url?: string };

/** Resolve through project storage and release the object URL on navigation or replacement. */
export function useStudioImageAsset(asset?: ProjectAssetRef, projectId?: string | null) {
  const [image, setImage] = useState<ImageResolution>();
  const session = useProjectImageSession();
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
    image?.asset === asset && image?.projectId === projectId && image?.session === session
      ? image
      : undefined;
  return {
    url: currentImage?.url,
    unavailable: Boolean(asset && (!projectId || (currentImage && !currentImage.url))),
  };
}
