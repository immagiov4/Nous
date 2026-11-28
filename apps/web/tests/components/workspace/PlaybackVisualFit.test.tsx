// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { usePlaybackVisualFit } from '../../../components/workspace/playback/usePlaybackVisualFit.ts';

let resize: () => void;
let frames: FrameRequestCallback[];

beforeEach(() => {
  frames = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    }
  );
  vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback =>
    frames.push(callback)
  );
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return Number(this.dataset.stageHeight ?? 0);
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(960);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(960);
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(960);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    if (this instanceof HTMLImageElement) {
      const natural = Number(this.dataset.naturalHeight);
      return this.style.maxHeight
        ? Math.min(natural, Number.parseFloat(this.style.maxHeight))
        : natural;
    }
    const naturalHeight =
      Number(this.dataset.textHeight ?? 0) +
      (this.dataset.sharedImageRow === 'true'
        ? Math.max(0, ...[...this.querySelectorAll('img')].map(image => image.offsetHeight))
        : [...this.querySelectorAll('img')].reduce((sum, image) => sum + image.offsetHeight, 0));
    return Math.max(naturalHeight, Number.parseFloat(this.style.minHeight) || 0);
  });
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return this.offsetHeight;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Scene({
  heights,
  textHeight,
  formula,
  onOverflow,
}: {
  readonly heights: readonly number[];
  readonly textHeight: number;
  readonly formula: boolean;
  readonly onOverflow?: (overflowing: boolean) => void;
}) {
  const ref = usePlaybackVisualFit(true, onOverflow);
  return (
    <section ref={ref} className="scene-host" data-text-height={textHeight}>
      {onOverflow ? (
        <div data-ordered-scroll data-stage-height={600} data-text-height={textHeight} />
      ) : null}
      {formula ? <span className="katex">x = 1</span> : null}
      {heights.map((height, index) => (
        <figure key={height}>
          <img alt={`Synthetic figure ${index}`} data-natural-height={height} />
        </figure>
      ))}
    </section>
  );
}

function mount(
  heights: readonly number[],
  textHeight: number,
  formula = true,
  onOverflow?: (overflowing: boolean) => void
) {
  const view = render(
    <div className="listening-stage" data-stage-height="600" style={{ padding: 0 }}>
      <div className="captions" />
      <div className="scene-fit">
        <Scene
          heights={heights}
          textHeight={textHeight}
          formula={formula}
          onOverflow={onOverflow}
        />
      </div>
    </div>
  );
  const card = view.container.querySelector<HTMLElement>('.scene-host');
  const stage = view.container.querySelector<HTMLElement>('.listening-stage');
  if (!card || !stage) throw new Error('Synthetic stage missing');
  return { card, stage, images: [...card.querySelectorAll('img')] };
}

test('a tall image yields space while formula typography keeps its native scale', () => {
  const { card, images } = mount([1200], 120);
  expect(images[0].style.maxHeight).toBe('480px');
  expect(images[0].style.objectFit).toBe('contain');
  expect(card.style.getPropertyValue('--scene-scale')).toBe('1');
  expect(card.offsetHeight).toBe(600);
});

test('natural image geometry is preserved when the formulas and images already fit', () => {
  const { card, images } = mount([100, 200], 120);
  expect(images.map(image => image.style.maxHeight)).toEqual(['', '']);
  expect(card.style.getPropertyValue('--scene-scale')).toBe('1');
});

test('resizing shares available image height and restores natural sizes when space returns', () => {
  const { card, stage, images } = mount([100, 200], 120);
  const resizeTo = (height: number) =>
    act(() => {
      stage.dataset.stageHeight = String(height);
      resize();
      for (const callback of frames.splice(0)) callback(0);
    });
  resizeTo(300);
  expect(images.map(image => image.style.maxHeight)).toEqual(['60px', '120px']);
  expect(card.style.getPropertyValue('--scene-scale')).toBe('1');
  resizeTo(600);
  expect(images.map(image => image.style.maxHeight)).toEqual(['', '']);
  expect(card.style.getPropertyValue('--scene-scale')).toBe('1');
});

test('a stage shorter than the card minimum keeps an image that fits with the formula', () => {
  const { card, stage, images } = mount([140], 80);
  act(() => {
    card.style.minHeight = '300px';
    stage.dataset.stageHeight = '240';
    resize();
    for (const callback of frames.splice(0)) callback(0);
  });
  expect(images[0].offsetHeight).toBe(140);
  expect(card.offsetHeight).toBe(300);
  expect(card.style.getPropertyValue('--scene-scale')).toBe('0.8');
});

test('an image with no intrinsic height keeps available text visible and fits on load', () => {
  const { card, images } = mount([0], 120);
  expect(images[0].style.maxHeight).toBe('');
  expect(card.style.getPropertyValue('--scene-scale')).toBe('1');
  images[0].dataset.naturalHeight = '1200';
  fireEvent.load(images[0]);
  expect(images[0].style.maxHeight).toBe('480px');
  expect(card.style.getPropertyValue('--scene-scale')).toBe('1');
});

test('formula-only content still fits when the text alone exceeds the viewport', () => {
  const { card } = mount([], 900);
  expect(Number(card.style.getPropertyValue('--scene-scale'))).toBeCloseTo(2 / 3);
});

test('an image without a formula retains whole-visual fitting', () => {
  const { card, images } = mount([1200], 0, false);
  expect(images[0].style.maxHeight).toBe('');
  expect(card.style.getPropertyValue('--scene-scale')).toBe('0.5');
});

test('an overflowing process reports its native scroll position and visible fraction', () => {
  const reportOverflow = vi.fn();
  const { card, stage } = mount([], 1200, false, reportOverflow);
  const scrollport = card.querySelector<HTMLElement>('[data-ordered-scroll]');
  if (!scrollport) throw new Error('Synthetic process scrollport missing');
  expect(reportOverflow).toHaveBeenLastCalledWith(true);
  expect(card.style.getPropertyValue('--ordered-visible-fraction')).toBe('0.5');
  expect(card.style.getPropertyValue('--ordered-scroll-progress')).toBe('0');

  for (const progress of [0.5, 1]) {
    scrollport.scrollTop = 600 * progress;
    fireEvent.scroll(scrollport);
    expect(card.style.getPropertyValue('--ordered-scroll-progress')).toBe(String(progress));
  }

  for (const height of [1200, 600]) {
    act(() => {
      scrollport.dataset.stageHeight = String(height);
      stage.dataset.stageHeight = String(height);
      resize();
      for (const callback of frames.splice(0)) callback(0);
    });
    expect(reportOverflow).toHaveBeenLastCalledWith(height < 1200);
  }
});

test('two side-by-side prose images share one vertical row budget without shrinking formulas', () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    if (this instanceof HTMLImageElement) {
      const h = this.offsetHeight;
      return {
        top: 200,
        bottom: 200 + h,
        height: h,
        left: 0,
        right: 300,
        width: 300,
        x: 0,
        y: 200,
        toJSON: () => ({}),
      };
    }
    return {
      top: 0,
      bottom: 0,
      height: 0,
      left: 0,
      right: 0,
      width: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
  });
  function TwoColumnScene() {
    const ref = usePlaybackVisualFit(true);
    return (
      <section ref={ref} className="scene-host" data-text-height={200} data-shared-image-row="true">
        <div className="prose">
          <span className="katex">x = 1</span>
          <table>
            <tbody>
              <tr>
                <td>
                  <img alt="Left" data-natural-height={600} />
                </td>
                <td>
                  <img alt="Right" data-natural-height={600} />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    );
  }
  const view = render(
    <div className="listening-stage" data-stage-height="600" style={{ padding: 0 }}>
      <div className="captions" />
      <div className="scene-fit">
        <TwoColumnScene />
      </div>
    </div>
  );
  const card = view.container.querySelector<HTMLElement>('.scene-host');
  const images = [...view.container.querySelectorAll('img')];
  expect(images.map(image => image.style.maxHeight)).toEqual(['400px', '400px']);
  expect(card?.style.getPropertyValue('--scene-scale')).toBe('1');
  expect(card?.offsetHeight).toBe(600);
});
