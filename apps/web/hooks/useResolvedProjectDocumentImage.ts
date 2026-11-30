import { projectAssetRefsMatch } from '@shared/project/projectAsset';
import { useEffect, useState } from 'react';

import {
  asLegacyProjectDocumentImage,
  type ResolvedProjectDocumentImage,
  resolveProjectDocumentImage,
} from '../services/projects/assets/projectDocumentImageResolver.ts';
import type { PdfDocumentImageAsset } from '../types.ts';
import { useProjectImageSession } from './useProjectImageSession.ts';

interface ResolutionState {
  readonly image: PdfDocumentImageAsset;
  readonly session: number;
  readonly projectId?: string | null;
  readonly result?: ResolvedProjectDocumentImage;
  readonly status: 'failed' | 'loading' | 'ready';
}

export const useResolvedProjectDocumentImage = (
  image: PdfDocumentImageAsset,
  projectId?: string | null
): Pick<ResolutionState, 'result' | 'status'> => {
  const session = useProjectImageSession('asset' in image);
  const legacy = asLegacyProjectDocumentImage(image);
  const [state, setState] = useState<ResolutionState>();

  useEffect(() => {
    if (legacy) return;

    const controller = new AbortController();
    let release = () => {};
    void resolveProjectDocumentImage({ image, projectId, signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) {
          result.release();
          return;
        }
        release = result.release;
        setState({ image, projectId, session, result, status: 'ready' });
      })
      .catch(error => {
        if (controller.signal.aborted) return;
        console.error('[Nous] PDF image resolution failed.', {
          errorType: error instanceof Error ? error.name : 'UnknownError',
          imageId: image.id,
        });
        setState({ image, projectId, session, status: 'failed' });
      });

    return () => {
      controller.abort();
      release();
    };
  }, [image, legacy, projectId, session]);

  if (legacy) return { result: legacy, status: 'ready' };

  if (
    state?.projectId !== projectId ||
    state?.session !== session ||
    !('asset' in image) ||
    !('asset' in state.image) ||
    !projectAssetRefsMatch(state.image.asset, image.asset)
  ) {
    return { status: 'loading' };
  }
  return { result: state.result, status: state.status };
};
