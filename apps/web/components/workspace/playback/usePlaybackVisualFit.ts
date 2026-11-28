import { useLayoutEffect, useRef } from 'react';

/** Fit each visual independently. A scrollable card caps its height while keeping its text size. */
export function usePlaybackVisualFit(
  present: boolean,
  reportVerticalOverflow?: (overflowing: boolean) => void,
  studioCard = false
) {
  const cardRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!present) return;
    const card = cardRef.current;
    const stage = card?.closest<HTMLElement>('.listening-stage');
    // The saveable visual is also used independently of the playback stage.
    if (!card || !stage) return;
    const slot = card?.parentElement;
    const captions = stage?.querySelector<HTMLElement>('.captions');
    if (!slot || !captions) throw new Error('Playback stage must be mounted');
    if (studioCard) {
      slot.style.removeProperty('height');
      slot.style.removeProperty('--scene-scale');
      captions.style.removeProperty('--caption-card-height');
      return;
    }
    const scrollport = card.querySelector<HTMLElement>('[data-ordered-scroll]');
    const content = scrollport ?? card;
    let scrollRange = 0;
    const updateScrollProgress = () => {
      if (scrollRange <= 0) return;
      const progress = Math.min(1, Math.max(0, content.scrollTop / scrollRange));
      card.style.setProperty('--ordered-scroll-progress', String(progress));
    };
    const fitScene = () => {
      if (stage.dataset.studioLayout === 'true') return;
      const formulas = card.querySelectorAll('.katex:not(.spotlight-symbol .katex)');
      card.classList.toggle('lesson-player-formula', formulas.length === 1);
      const layout = getComputedStyle(stage);
      const padding =
        Number.parseFloat(layout.paddingTop) + Number.parseFloat(layout.paddingBottom);
      const availableHeight = stage.clientHeight - padding;
      if (!slot.clientWidth || availableHeight <= 0) return;
      if (reportVerticalOverflow)
        card.style.setProperty('--scene-height-limit', `${availableHeight}px`);
      card.style.width = `${slot.clientWidth}px`;
      const width = Math.max(card.offsetWidth, content.scrollWidth);
      card.style.width = `${width}px`;
      if (formulas.length) fitImagesAroundText(card, availableHeight);
      const contentHeight = Math.max(card.offsetHeight, content.scrollHeight);
      const height = reportVerticalOverflow
        ? Math.min(contentHeight, availableHeight)
        : contentHeight;
      if (reportVerticalOverflow) {
        scrollRange = content.scrollHeight - content.clientHeight;
        if (scrollRange > 0) {
          card.style.setProperty('--ordered-scroll-viewport', `${content.clientHeight}px`);
          card.style.setProperty(
            '--ordered-visible-fraction',
            String(content.clientHeight / content.scrollHeight)
          );
          updateScrollProgress();
        }
        reportVerticalOverflow(scrollRange > 0);
      }
      if (!width || !height) return;
      const scale = Math.min(1, slot.clientWidth / width, availableHeight / height);
      card.style.setProperty('--scene-scale', String(scale));
      card.style.setProperty('--scene-left', `${(slot.clientWidth - width * scale) / 2}px`);
      card.style.setProperty('--scene-top', `${(availableHeight - height * scale) / 2}px`);
      captions.style.setProperty('--caption-card-height', `${height * scale}px`);
      // Keep the viewport fixed while independently fitted outgoing/current cards overlap.
      slot.style.height = `${availableHeight}px`;
      slot.style.setProperty('--scene-scale', String(scale));
    };
    let frame: number | undefined;
    const schedule = () => {
      frame ??= requestAnimationFrame(() => {
        frame = undefined;
        fitScene();
      });
    };
    const observer = new ResizeObserver(schedule);
    for (const element of [slot, card, stage, captions]) observer.observe(element);
    const mutations = new MutationObserver(fitScene);
    mutations.observe(card, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', 'src', 'width', 'height'],
    });
    // Image decoding changes intrinsic layout without a React commit. Fit before that paint.
    card.addEventListener('load', fitScene, true);
    scrollport?.addEventListener('scroll', updateScrollProgress, { passive: true });
    document.fonts.addEventListener('loadingdone', fitScene);
    fitScene();
    return () => {
      observer.disconnect();
      mutations.disconnect();
      card.removeEventListener('load', fitScene, true);
      scrollport?.removeEventListener('scroll', updateScrollProgress);
      document.fonts.removeEventListener('loadingdone', fitScene);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [present, reportVerticalOverflow, studioCard]);
  return cardRef;
}

/** Vertical height images occupy in unscaled layout px, merging images that share a row. */
function measuredImageHeight(images: readonly HTMLImageElement[], heights: readonly number[]) {
  const spans: Array<readonly [number, number]> = [];
  for (let index = 0; index < images.length; index++) {
    const height = heights[index];
    if (!height) continue;
    const rect = images[index].getBoundingClientRect();
    if (rect.height <= 0) continue;
    // Normalize out any active CSS transform scale on the card so spans match offsetHeight.
    const scale = rect.height / height;
    spans.push([rect.top / scale, rect.bottom / scale]);
  }
  if (!spans.length) return heights.reduce((sum, height) => sum + height, 0);
  spans.sort((left, right) => left[0] - right[0]);
  let total = 0;
  let [start, end] = spans[0];
  for (let index = 1; index < spans.length; index++) {
    const [top, bottom] = spans[index];
    if (top <= end) {
      end = Math.max(end, bottom);
    } else {
      total += end - start;
      [start, end] = [top, bottom];
    }
  }
  return total + (end - start);
}

/** Images yield height before the whole visual scales its native formula typography. */
function fitImagesAroundText(card: HTMLElement, availableHeight: number) {
  const images = [...card.querySelectorAll<HTMLImageElement>('figure img, .prose img')];
  for (const image of images) image.style.maxHeight = '';
  const heights = images.map(image => image.offsetHeight);
  const imageHeight = measuredImageHeight(images, heights);
  if (!imageHeight) return;
  // A short stage can make the card's minimum height look like content.
  const minHeight = card.style.minHeight;
  if (Number.parseFloat(getComputedStyle(card).minHeight) > availableHeight)
    card.style.minHeight = `${availableHeight}px`;
  const textHeight = Math.max(card.offsetHeight, card.scrollHeight) - imageHeight;
  card.style.minHeight = minHeight;
  const imageScale = Math.min(1, Math.max(0, availableHeight - textHeight) / imageHeight);
  if (imageScale === 1) return;
  images.forEach((image, index) => {
    image.style.maxHeight = `${heights[index] * imageScale}px`;
    image.style.objectFit = 'contain';
  });
}
