import { useCallback, useEffect, useRef, useState } from 'react';
import { useShouldAnimate } from '../utils/motion/index.ts';

const PAGE_FRACTION = 0.85;
const BOUNDARY_TOLERANCE_PX = 2;

export const useHorizontalScroll = () => {
  const viewportRef = useRef<HTMLDivElement>(null);
  const previousButtonRef = useRef<HTMLButtonElement>(null);
  const nextButtonRef = useRef<HTMLButtonElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const shouldAnimate = useShouldAnimate();

  const update = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const left = viewport.scrollLeft > BOUNDARY_TOLERANCE_PX;
    const right =
      viewport.scrollLeft + viewport.clientWidth < viewport.scrollWidth - BOUNDARY_TOLERANCE_PX;
    if (!left && document.activeElement === previousButtonRef.current) {
      viewport.querySelector<HTMLButtonElement>('button')?.focus();
    }
    if (!right && document.activeElement === nextButtonRef.current) {
      const buttons = viewport.querySelectorAll<HTMLButtonElement>('button');
      buttons[buttons.length - 1]?.focus();
    }
    setCanScrollLeft(left);
    setCanScrollRight(right);
  }, []);

  useEffect(() => {
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [update]);

  const scroll = (direction: -1 | 1) => {
    if (direction < 0 ? !canScrollLeft : !canScrollRight) return;
    const viewport = viewportRef.current;
    viewport?.scrollBy({
      behavior: shouldAnimate ? 'smooth' : 'auto',
      left: direction * viewport.clientWidth * PAGE_FRACTION,
    });
  };

  return {
    viewportRef,
    previousButtonRef,
    nextButtonRef,
    canScrollLeft,
    canScrollRight,
    update,
    scroll,
  };
};
