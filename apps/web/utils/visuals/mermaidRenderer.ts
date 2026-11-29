import { createContext } from 'react';
import { waitForPlaybackCancellation } from '../reader/lessonPlaybackBuffer.ts';

type Mermaid = typeof import('mermaid')['default'];

export type MermaidConfiguration = Parameters<Mermaid['initialize']>[0];
export type MermaidRenderCache = Map<string, Promise<string>>;
export const MermaidRenderCacheContext = createContext<MermaidRenderCache | null>(null);

let nextRenderId = 0;
let renderQueue: Promise<unknown> = Promise.resolve();
let playbackWarmup: { wait: Promise<void>; canPrepare: () => boolean } | undefined;
const OPTIONAL_WARMUP_TIMEOUT_MS = 1_000;
const reportWarmupFailure = (error: unknown) =>
  console.warn('Lesson diagram warmup was incomplete.', error);

/**
 * Runs Mermaid tasks one at a time across every renderer: each task initializes Mermaid's global
 * configuration before rendering, so concurrent tasks would draw with each other's settings.
 */
const runMermaidTask = <T>(task: (mermaid: Mermaid) => Promise<T>): Promise<T> => {
  const run = async () => task((await import('mermaid')).default);
  const result = renderQueue.then(run, run);
  renderQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
};

/** Load the engines for generated playback diagrams before narration can start. */
export function prewarmPlaybackMermaid() {
  if (playbackWarmup) return playbackWarmup;
  const deadline = new AbortController();
  let drawing = false;
  // Loading the optional module must not hold the global drawing queue.
  const pending = import('mermaid')
    .then(() => {
      if (deadline.signal.aborted) return;
      return runMermaidTask(async mermaid => {
        if (deadline.signal.aborted) return;
        drawing = true;
        mermaid.initialize({ securityLevel: 'strict', startOnLoad: false });
        // Parsing alone leaves the layout and drawing code cold for the first real diagram.
        for (const code of [
          'flowchart LR\nA --> B',
          'sequenceDiagram\nA->>B: Message',
          'journey\n  title Lesson\n  section Start\n    Step: 5: Reader',
        ]) {
          if (deadline.signal.aborted) break;
          await renderPlaybackSvg(mermaid, nextMermaidRenderId(), code).catch(reportWarmupFailure);
        }
      });
    })
    .finally(() => {
      drawing = false;
    });
  playbackWarmup = {
    wait: waitForPlaybackCancellation(pending, deadline.signal, OPTIONAL_WARMUP_TIMEOUT_MS).catch(
      error => {
        deadline.abort();
        reportWarmupFailure(error);
      }
    ),
    canPrepare: () => !drawing,
  };
  return playbackWarmup;
}

/** Keep Mermaid's SVG measurement outside the reader layout. */
async function renderPlaybackSvg(mermaid: Mermaid, id: string, code: string) {
  // Give the browser a rendering opportunity between uncached drawings.
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  const surface = document.createElement('div');
  Object.assign(surface.style, {
    position: 'fixed',
    inset: '0 0 auto',
    visibility: 'hidden',
    contain: 'layout',
  });
  document.body.append(surface);
  try {
    return await mermaid.render(id, code, surface);
  } finally {
    surface.remove();
  }
}

/** A unique element id for one Mermaid render. */
const nextMermaidRenderId = (): string => `nous-mermaid-${++nextRenderId}`;

/** Reuses a completed diagram within its owner's lifetime, including its exact appearance. */
export async function renderConfiguredMermaid({
  code,
  configuration,
  cache,
  signal,
}: {
  code: string;
  configuration: MermaidConfiguration;
  cache?: MermaidRenderCache | null;
  signal?: AbortSignal;
}): Promise<string> {
  signal?.throwIfAborted();
  const key = JSON.stringify([code, configuration]);
  let pending = cache?.get(key);
  if (!pending) {
    const draw = () =>
      runMermaidTask(async mermaid => {
        // A shared preparation belongs to the cache owner, rather than one retiring view.
        if (!cache) signal?.throwIfAborted();
        mermaid.initialize(configuration);
        const id = nextMermaidRenderId();
        const { svg } = cache
          ? await renderPlaybackSvg(mermaid, id, code)
          : await mermaid.render(id, code);
        if (!cache) signal?.throwIfAborted();
        return svg;
      });
    const warmup = playbackWarmup;
    pending = warmup
      ? warmup.wait.then(() => {
          // Keep the renderer serialized and let the view show its existing fallback.
          if (!warmup.canPrepare()) throw new Error('Mermaid warmup still occupies the renderer.');
          return draw();
        })
      : draw();
    cache?.set(key, pending);
    const request = pending;
    void pending.catch(() => {
      if (cache?.get(key) === request) cache.delete(key);
    });
  }
  const svg = await pending;
  signal?.throwIfAborted();
  return svg;
}

/** Renders Mermaid with the deploy's bundled version and no diagram callbacks. */
export const renderMermaidDiagram = (
  code: string,
  isDarkMode: boolean,
  signal: AbortSignal,
  cache?: MermaidRenderCache | null
): Promise<string> =>
  renderConfiguredMermaid({
    code,
    configuration: {
      securityLevel: 'strict',
      startOnLoad: false,
      theme: isDarkMode ? 'dark' : 'default',
    },
    signal,
    cache,
  });
