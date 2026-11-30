import { useEffect, useState } from 'react';

import {
  type ResolvedProjectVisual,
  resolveProjectVisual,
} from '../services/projects/assets/projectVisualResolver.ts';
import type { StoredLessonVisual } from '../types.ts';
import {
  asLegacyLessonVisual,
  isProjectLessonVisual,
} from '../utils/visuals/storedLessonVisual.ts';
import { visualJsonKey } from '../utils/visuals/visualJsonKey.ts';
import { useProjectImageSession } from './useProjectImageSession.ts';

interface ResolutionState {
  readonly projectId?: string | null;
  readonly session: number;
  readonly result?: ResolvedProjectVisual;
  readonly status: 'failed' | 'loading' | 'ready';
  readonly source: StoredLessonVisual;
  readonly imageSource?: string;
}

export const useResolvedProjectVisual = (
  visual: StoredLessonVisual,
  projectId?: string | null
): Pick<ResolutionState, 'result' | 'status'> => {
  const durable = isProjectLessonVisual(visual);
  const resolvesAssetUrl =
    durable &&
    (visual.render.kind === 'image' ||
      (visual.render.kind === 'html' && visual.render.embeddedAssets.length > 0));
  const session = useProjectImageSession(resolvesAssetUrl);
  const imageSource =
    durable && (visual.render.kind === 'scene' || visual.render.kind === 'image')
      ? visualJsonKey(visual)
      : undefined;
  const legacyVisual = asLegacyLessonVisual(visual);
  const [state, setState] = useState<ResolutionState>();

  useEffect(() => {
    if (legacyVisual) return;

    const controller = new AbortController();
    let release = () => {};
    void resolveProjectVisual({ projectId, signal: controller.signal, visual })
      .then(result => {
        if (controller.signal.aborted) {
          result.release();
          return;
        }
        release = result.release;
        setState({ imageSource, projectId, result, session, source: visual, status: 'ready' });
      })
      .catch(error => {
        if (controller.signal.aborted) return;
        console.error('[Nous] Project visual resolution failed.', {
          errorType: error instanceof Error ? error.name : 'UnknownError',
          visualId: visual.id,
        });
        setState({ imageSource, projectId, session, source: visual, status: 'failed' });
      });

    return () => {
      controller.abort();
      release();
    };
  }, [imageSource, legacyVisual, projectId, session, visual]);

  if (legacyVisual) {
    return {
      result: { release: () => {}, trustedImageUrl: false, visual: legacyVisual },
      status: 'ready',
    };
  }
  const sameVisual = imageSource ? state?.imageSource === imageSource : state?.source === visual;
  if (!sameVisual || state?.projectId !== projectId || state?.session !== session) {
    return { status: 'loading' };
  }
  return { result: state.result, status: state.status };
};
