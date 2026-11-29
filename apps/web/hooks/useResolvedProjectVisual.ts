import { useEffect, useMemo, useState } from 'react';

import {
  type ResolvedProjectVisual,
  resolveProjectVisual,
} from '../services/projects/projectVisualResolver.ts';
import type { StoredLessonVisual } from '../types.ts';
import {
  asLegacyLessonVisual,
  isProjectLessonVisual,
} from '../utils/visuals/storedLessonVisual.ts';
import { useProjectImageSession } from './useProjectImageSession.ts';

interface ResolutionState {
  readonly projectId?: string | null;
  readonly session: number;
  readonly result?: ResolvedProjectVisual;
  readonly status: 'failed' | 'loading' | 'ready';
  readonly source: StoredLessonVisual;
}

export const useResolvedProjectVisual = (
  source: StoredLessonVisual,
  projectId?: string | null
): Omit<ResolutionState, 'projectId' | 'session' | 'source'> => {
  const session = useProjectImageSession();
  const imageSource =
    isProjectLessonVisual(source) &&
    (source.render.kind === 'scene' || source.render.kind === 'image')
      ? JSON.stringify(source)
      : undefined;
  const storedImage = useMemo<StoredLessonVisual | undefined>(
    () => (imageSource ? JSON.parse(imageSource) : undefined),
    [imageSource]
  );
  const visual = storedImage ?? source;
  const legacyVisual = asLegacyLessonVisual(visual);
  const [state, setState] = useState<ResolutionState>(() => ({
    projectId,
    session,
    ...(legacyVisual
      ? {
          result: { release: () => {}, trustedImageUrl: false, visual: legacyVisual },
          status: 'ready' as const,
        }
      : { status: 'loading' as const }),
    source: visual,
  }));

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
        setState({ projectId, result, session, source: visual, status: 'ready' });
      })
      .catch(error => {
        if (controller.signal.aborted) return;
        console.error('[Nous] Project visual resolution failed.', {
          errorType: error instanceof Error ? error.name : 'UnknownError',
          visualId: visual.id,
        });
        setState({ projectId, session, source: visual, status: 'failed' });
      });

    return () => {
      controller.abort();
      release();
    };
  }, [legacyVisual, projectId, session, visual]);

  if (legacyVisual) {
    return {
      result: { release: () => {}, trustedImageUrl: false, visual: legacyVisual },
      status: 'ready',
    };
  }
  if (state.source !== visual || state.projectId !== projectId || state.session !== session) {
    return { status: 'loading' };
  }
  return { result: state.result, status: state.status };
};
