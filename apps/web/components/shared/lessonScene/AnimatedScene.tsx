import { authoredCatalogScene } from '@shared/playback/authoredCatalogScene';
import {
  type AnimatedLessonScene,
  GUIDED_PATH_STEPS_PER_ROW,
  type GuidedPathLessonScene,
  isStudioLessonScene,
  type ProportionalLessonScene,
} from '@shared/playback/lessonScene';
import {
  automaticDuration,
  automaticQuantity,
  PROPORTIONAL_REPLICA_LIMIT,
  proportionalResult,
  type ReadSceneAnimationFrame,
  type SceneAnimationFrame,
} from '@shared/playback/lessonSceneAnimation';
import {
  type CSSProperties,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { getAppLocale, translateUiMessage as t } from '../../../i18n/uiMessages.ts';
import { useShouldAnimate } from '../../../utils/motion/useShouldAnimate.ts';
import { visualJsonKey } from '../../../utils/visuals/visualJsonKey.ts';
import SurfaceErrorBoundary from '../SurfaceErrorBoundary.tsx';
import { concepts } from './lessonSceneRendering.tsx';
import { SceneIcon } from './SceneIcon.tsx';
import type { algorithmRenderer } from './studios/algorithmRenderer.ts';
import { ImageAnnotationCredit, UnavailableAnnotation } from './studios/ImageAnnotationCredit.tsx';
import { useStudioImageAsset } from './studios/useStudioImageAsset.ts';
import { WhiteboardCatalog } from './WhiteboardCatalog.tsx';

export type {
  ReadSceneAnimationFrame,
  SceneAnimationFrame,
} from '@shared/playback/lessonSceneAnimation';

function quantityRenderer(
  element: HTMLElement,
  scene: ProportionalLessonScene,
  numbers: Intl.NumberFormat
) {
  const units = Array.from(element.querySelectorAll<HTMLElement>('[data-unit]'));
  const output = element.querySelector('[data-quantity-value]');
  const formula = element.querySelector('.formula');
  const input = element.querySelector('[data-quantity-input]');
  const summary = element.querySelector('[data-quantity-summary]');
  const fill = element.querySelector<HTMLElement>('.quantity-fill');
  if (!output || !formula || !input) throw new Error('Quantity result must be mounted');
  let previous: number | undefined;
  return (frame: SceneAnimationFrame) => {
    const elapsed = Math.max(0, Math.min(frame.durationMs, frame.elapsedMs));
    let quantity = scene.initial;
    if (frame.cueTimes) {
      const index = frame.cueTimes.reduce(
        (last, time, cueIndex) => (time <= elapsed ? cueIndex : last),
        -1
      );
      if (index >= 0) {
        if (!scene.cues) throw new Error('Synchronized quantity cues must exist');
        quantity = scene.cues[index].value;
      }
    } else quantity = automaticQuantity({ ...scene, durationMs: frame.durationMs }, elapsed);
    if (previous === quantity) return;
    previous = quantity;
    output.textContent = numbers.format(proportionalResult(scene, quantity));
    formula.textContent = `${numbers.format(quantity)} × ${numbers.format(scene.amountPerUnit)} ${scene.outputUnit}`;
    input.textContent = `${scene.inputLabel}: ${numbers.format(quantity)}`;
    if (summary) summary.textContent = input.textContent;
    if (fill) fill.style.transform = `scaleX(${quantity / scene.max})`;
    units.forEach(unit => {
      unit.classList.toggle('present', Number(unit.dataset.unit) <= quantity);
    });
  };
}

function pathRenderer(element: HTMLElement, scene: GuidedPathLessonScene) {
  const stops = Array.from(element.querySelectorAll<HTMLElement>('[data-stop]'));
  const route = element.querySelector<HTMLOListElement>('.guided-stops');
  const details = element.querySelector<HTMLOListElement>('.path-details');
  const panel = element.querySelector<HTMLElement>('.path-explanation');
  const position = element.querySelector('.path-position');
  const explanation = element.querySelector('.path-explanation p');
  if (!route || !details || !panel || !position || !explanation)
    throw new Error('Guided path must be mounted');
  let previous = '';
  return (frame: SceneAnimationFrame) => {
    const elapsed = Math.max(0, Math.min(frame.durationMs, frame.elapsedMs));
    const index = frame.cueTimes
      ? frame.cueTimes.reduce((last, time, cueIndex) => (time <= elapsed ? cueIndex : last), -1)
      : Math.min(
          scene.steps.length - 1,
          Math.floor((elapsed / frame.durationMs) * scene.steps.length)
        );
    const complete = elapsed === frame.durationMs;
    const key = `${index}:${complete}`;
    if (previous === key) return;
    previous = key;
    route.hidden = complete;
    panel.hidden = complete;
    details.hidden = !complete;
    stops.forEach((stop, stopIndex) => {
      const active =
        !complete &&
        (frame.cueTimes
          ? frame.cueTimes[stopIndex] === frame.cueTimes[index]
          : stopIndex === index);
      stop.classList.toggle('current', active);
      stop.classList.toggle('visited', stopIndex < index || complete);
      if (active) stop.setAttribute('aria-current', 'step');
      else stop.removeAttribute('aria-current');
    });
    if (complete) return;
    if (index < 0) {
      position.textContent = t('Segui il testo');
      explanation.textContent = scene.body;
    } else {
      position.textContent = t('Tappa {step} di {count}', {
        step: index + 1,
        count: scene.steps.length,
      });
      explanation.textContent = scene.steps
        .filter((_, stepIndex) =>
          frame.cueTimes ? frame.cueTimes[stepIndex] === frame.cueTimes[index] : stepIndex === index
        )
        .map(step => step.detail)
        .join(' ');
    }
  };
}

type AnimatedSceneProps = {
  readonly imageLayoutFallback?: ReactNode;
  readonly projectId?: string | null;
  readonly scene: AnimatedLessonScene;
  readonly readFrame?: ReadSceneAnimationFrame;
};

const StudioAnimatedScene = lazy(async () => {
  const {
    algorithmRenderer: createStudio,
    isStudioInterFontLoaded,
    loadStudioInterFont,
  } = await import('./studios/algorithmRenderer.ts');
  return {
    default: function StudioWithFont(props: AnimatedSceneProps) {
      const [font, setFont] = useState<'loading' | 'ready' | { error: unknown }>(() =>
        isStudioInterFontLoaded() ? 'ready' : 'loading'
      );
      useEffect(() => {
        if (font !== 'loading') return;
        let mounted = true;
        // A failed asset request must not reject the cached renderer import.
        void loadStudioInterFont().then(
          () => {
            if (mounted) setFont('ready');
          },
          (error: unknown) => {
            if (mounted) setFont({ error });
          }
        );
        return () => {
          mounted = false;
        };
      }, [font]);
      if (font === 'loading') return <div aria-busy="true" />;
      if (font !== 'ready') throw font.error;
      return <AnimatedSceneContent {...props} createStudio={createStudio} />;
    },
  };
});

export function AnimatedScene(props: AnimatedSceneProps) {
  if (!isStudioLessonScene(props.scene)) return <AnimatedSceneContent {...props} />;
  return (
    <SurfaceErrorBoundary surface="visual" resetKey={props.scene.title}>
      <Suspense fallback={null}>
        <StudioAnimatedScene {...props} />
      </Suspense>
    </SurfaceErrorBoundary>
  );
}

function studioCatalogFallback(
  scene: AnimatedLessonScene,
  rejectedScene: AnimatedLessonScene | null
) {
  if (scene !== rejectedScene || !isStudioLessonScene(scene)) return null;
  if (scene.type === 'geometry' && scene.geometryStudio.id === 'diagram') {
    const { spec } = scene.geometryStudio;
    if (spec.kind === 'whiteboard') return <WhiteboardCatalog spec={spec} />;
  }
  return concepts(
    {
      scene: authoredCatalogScene(
        { sectionTitle: scene.title, sectionDescription: scene.narration },
        scene.studioCues.map(cue => cue.anchor)
      ),
    },
    { className: 'concept-map' }
  );
}

function useAnnotationScene(sourceScene: AnimatedLessonScene) {
  const annotation =
    sourceScene.type === 'geometry' && sourceScene.geometryStudio.id === 'image-annotate'
      ? sourceScene.geometryStudio
      : undefined;
  // An equivalent reader update can retry the asset without recreating a painted studio.
  const annotationSource = annotation ? visualJsonKey(sourceScene) : undefined;
  const annotationScene = useMemo<AnimatedLessonScene | undefined>(
    () => (annotationSource ? JSON.parse(annotationSource) : undefined),
    [annotationSource]
  );
  return { annotation, scene: annotationScene ?? sourceScene };
}

function AnimatedSceneContent({
  imageLayoutFallback,
  projectId,
  scene: sourceScene,
  readFrame: sourceFrame,
  createStudio,
}: AnimatedSceneProps & {
  readonly createStudio?: typeof algorithmRenderer;
}) {
  const host = useRef<HTMLDivElement>(null);
  const { annotation, scene } = useAnnotationScene(sourceScene);
  const { url: imageUrl, unavailable: annotationUnavailable } = useStudioImageAsset(
    annotation?.asset,
    projectId
  );
  const locale = getAppLocale();
  const numbers = useMemo(
    () => new Intl.NumberFormat(locale, { maximumSignificantDigits: 21 }),
    [locale]
  );
  const shouldAnimate = useShouldAnimate();
  const standalonePlayback = useRef({ scene, imageUrl, elapsedMs: 0 });
  const [catalogFallback, setCatalogFallback] = useState<AnimatedLessonScene | null>(null);
  const annotationPending = Boolean(annotation && !imageUrl);
  const staticAnnotation = annotation?.spec.beats.length === 0;
  const readFrame = staticAnnotation ? undefined : sourceFrame;
  const [completedPath, setCompletedPath] = useState<GuidedPathLessonScene | null>(null);
  const staticPath =
    scene.type === 'guided-path' &&
    !readFrame &&
    (!scene.autoplay || !shouldAnimate || completedPath === scene);
  useEffect(() => {
    if (staticPath || annotationPending || annotationUnavailable) return;
    const element = host.current;
    if (!element) throw new Error('Animated scene must be mounted');
    const studio = isStudioLessonScene(scene)
      ? createStudio?.(element, scene, shouldAnimate, {
          imageUrl,
          onCatalogFallback: active => setCatalogFallback(active ? scene : null),
        })
      : undefined;
    let render: (frame: SceneAnimationFrame) => void;
    if (studio) render = studio.render;
    else if (scene.type === 'proportional') render = quantityRenderer(element, scene, numbers);
    else if (scene.type === 'guided-path') render = pathRenderer(element, scene);
    else throw new Error('Animated scene has no renderer');
    const previousClock = standalonePlayback.current;
    if (previousClock.scene !== scene || previousClock.imageUrl !== imageUrl) {
      standalonePlayback.current = { scene, imageUrl, elapsedMs: 0 };
    }
    const standaloneClock = standalonePlayback.current;
    const durationMs = automaticDuration(scene);
    let elapsedMs = standaloneClock.elapsedMs;
    let frameId = 0;
    let lastTime: number | null = null;
    let intersecting = false;
    const pause = () => {
      lastTime = null;
      cancelAnimationFrame(frameId);
    };
    const dispose = () => {
      pause();
      studio?.dispose();
    };
    const tick = (now: number) => {
      if (readFrame) {
        const frame = readFrame();
        if (frame) render(frame);
        frameId = requestAnimationFrame(tick);
        return;
      }
      if (lastTime !== null) elapsedMs = Math.min(durationMs, elapsedMs + now - lastTime);
      lastTime = now;
      standaloneClock.elapsedMs = elapsedMs;
      render({ elapsedMs, durationMs });
      if (elapsedMs < durationMs) frameId = requestAnimationFrame(tick);
      else if (scene.type === 'guided-path') setCompletedPath(scene);
    };
    const initialFrame = readFrame
      ? readFrame()
      : {
          elapsedMs: isStudioLessonScene(scene) && !shouldAnimate ? durationMs : elapsedMs,
          durationMs,
        };
    if (initialFrame) render(initialFrame);
    if (readFrame) {
      frameId = requestAnimationFrame(tick);
      return dispose;
    }
    const updatePlayback = () => {
      pause();
      if (
        !staticAnnotation &&
        intersecting &&
        scene.autoplay &&
        !document.hidden &&
        elapsedMs < durationMs
      ) {
        if (!shouldAnimate) return;
        frameId = requestAnimationFrame(tick);
      }
    };
    const observer = new IntersectionObserver(entries => {
      intersecting = entries[0].isIntersecting;
      updatePlayback();
    });
    const card = element.closest('.interaction-card');
    if (!card) throw new Error('Animated scene card must be mounted');
    observer.observe(card);
    document.addEventListener('visibilitychange', updatePlayback);
    return () => {
      dispose();
      observer.disconnect();
      document.removeEventListener('visibilitychange', updatePlayback);
    };
  }, [
    scene,
    readFrame,
    numbers,
    staticPath,
    shouldAnimate,
    createStudio,
    imageUrl,
    annotationPending,
    annotationUnavailable,
    staticAnnotation,
  ]);

  if (annotationUnavailable) return <UnavailableAnnotation />;
  if (annotation) {
    return (
      <div ref={host} className="lesson-studio image-annotation" aria-busy={!imageUrl}>
        {imageUrl ? <ImageAnnotationCredit image={annotation.spec.image} /> : null}
        <div className="image-annotation-layout-fallback">{imageLayoutFallback}</div>
      </div>
    );
  }

  return (
    <div ref={host} className={isStudioLessonScene(scene) ? 'lesson-studio' : undefined}>
      {studioCatalogFallback(scene, catalogFallback)}
      {scene.type === 'proportional' ? (
        <>
          <div className="quantity-layout">
            <div>
              {scene.max > PROPORTIONAL_REPLICA_LIMIT ? (
                <div className="quantity-summary">
                  <p data-quantity-summary />
                  <div className="quantity-bar" aria-hidden="true">
                    <div className="quantity-fill" />
                  </div>
                </div>
              ) : (
                <div className="replica-grid" aria-hidden="true">
                  {Array.from({ length: scene.max }, (_, index) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: the unit number is its stable identity
                    <div key={index + 1} className="replica" data-unit={index + 1}>
                      <span className="server-symbol">
                        <SceneIcon name="server" />
                      </span>
                      <strong>{numbers.format(scene.amountPerUnit)}</strong>
                      <span>
                        {scene.unitLabel} {numbers.format(index + 1)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <output className="quantity-result">
              <span className="sr-only" data-quantity-input />
              <span>{scene.outputLabel}</span>
              <strong>
                <span data-quantity-value /> <small>{scene.outputUnit}</small>
              </strong>
              <span className="formula" />
            </output>
          </div>
          <aside className="scene-note" aria-label={t('Nota')}>
            <SceneIcon name="info-circle" />
            <p>{scene.assumption}</p>
          </aside>
        </>
      ) : null}
      {scene.type === 'guided-path' ? (
        // biome-ignore lint/a11y/useSemanticElements lint/a11y/noRedundantRoles: Safari loses list semantics when native markers are hidden.
        <ol className="path-details" role="list" hidden={!staticPath}>
          {scene.steps.map((step, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: authored step order is fixed
            <li key={`${index}:${step.label}`}>
              <span className="stop-number">{index + 1}</span>
              <div>
                <strong>{step.label}</strong>
                <p>{step.detail}</p>
              </div>
            </li>
          ))}
        </ol>
      ) : null}
      {scene.type === 'guided-path' && !staticPath ? (
        <>
          <ol
            className="guided-stops"
            style={{ '--path-columns': GUIDED_PATH_STEPS_PER_ROW } as CSSProperties}
          >
            {scene.steps.map((step, index) => (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: authored steps may repeat labels; their order is fixed
                key={`${index}:${step.label}`}
                data-row-turn={
                  index === GUIDED_PATH_STEPS_PER_ROW - 1 && index < scene.steps.length - 1
                    ? true
                    : undefined
                }
                data-return-row={index >= GUIDED_PATH_STEPS_PER_ROW ? true : undefined}
                style={
                  {
                    '--path-column':
                      index < GUIDED_PATH_STEPS_PER_ROW
                        ? index + 1
                        : GUIDED_PATH_STEPS_PER_ROW - (index % GUIDED_PATH_STEPS_PER_ROW),
                    '--path-row': Math.floor(index / GUIDED_PATH_STEPS_PER_ROW) + 1,
                  } as CSSProperties
                }
              >
                <div className="guided-stop" data-stop={index}>
                  <span className="stop-number">{index + 1}</span>
                  <strong>{step.label}</strong>
                </div>
              </li>
            ))}
          </ol>
          <div className="path-explanation" aria-live="polite">
            <span className="path-position" />
            <p />
          </div>
        </>
      ) : null}
    </div>
  );
}
