import {
  getRenderedMathSourceRanges,
  normalizeMathMarkdownSegment,
} from '@shared/text/markdownMathNormalization';
import remarkMath from '@shared/text/remarkPandocMath';
import { Fragment, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';

const remarkPlugins = [remarkMath];
const rehypePlugins = [rehypeKatex];
const components = { p: ({ children }: { children?: ReactNode }) => <>{children}</> };

function scenePlainText(text: string) {
  return text.replaceAll(
    /(\\+)\$/gu,
    (_match, slashes: string) => `${'\\'.repeat(Math.floor(slashes.length / 2))}$`
  );
}

function clipMathBox(element: Element, content: HTMLElement, box: DOMRect) {
  let { left, right, top, bottom } = box;
  for (
    let parent = element.parentElement;
    parent && parent !== content;
    parent = parent.parentElement
  ) {
    const { overflowX, overflowY } = getComputedStyle(parent);
    if (overflowX === 'visible' && overflowY === 'visible') continue;
    const clip = parent.getBoundingClientRect();
    if (overflowX !== 'visible') {
      left = Math.max(left, clip.left);
      right = Math.min(right, clip.right);
    }
    if (overflowY !== 'visible') {
      top = Math.max(top, clip.top);
      bottom = Math.min(bottom, clip.bottom);
    }
    if (left >= right || top >= bottom) return null;
  }
  return { left, top, bottom };
}

function mathPaintBounds(content: HTMLElement, range: Range) {
  const { left, top, bottom } = range.getBoundingClientRect();
  const bounds = { left, top, bottom };
  // Empty spans can paint CSS rules and fractions that a text range alone misses.
  for (const element of content.querySelectorAll('*')) {
    const box = element.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    if (box.left >= bounds.left && box.top >= bounds.top && box.bottom <= bounds.bottom) continue;
    // KaTeX draws some SVG shapes wide and clips them inside the expression.
    const painted = clipMathBox(element, content, box);
    if (!painted) continue;
    bounds.left = Math.min(bounds.left, painted.left);
    bounds.top = Math.min(bounds.top, painted.top);
    bounds.bottom = Math.max(bounds.bottom, painted.bottom);
  }
  return bounds;
}

function reserveMathSpace(
  element: HTMLElement,
  edge: 'paddingInlineStart' | 'paddingBlockStart' | 'paddingBlockEnd',
  overhang: number
) {
  const current = Number.parseFloat(element.style[edge]) || 0;
  const needed = Math.ceil(Math.max(0, current + overhang));
  if (needed !== current) element.style[edge] = needed ? `${needed}px` : '';
}

function fitScrollableMath(viewport: HTMLSpanElement, content: HTMLElement, range: Range) {
  const box = viewport.getBoundingClientRect();
  if (!box.width || !box.height || !viewport.offsetWidth || !viewport.offsetHeight) return;
  const math = mathPaintBounds(content, range);
  // Convert painted positions to the unscrolled CSS coordinates of the viewport.
  const scaleX = box.width / viewport.offsetWidth;
  const scaleY = box.height / viewport.offsetHeight;
  const mathTop = (math.top - box.top) / scaleY + viewport.scrollTop;
  const mathBottom = (math.bottom - box.top) / scaleY + viewport.scrollTop;
  reserveMathSpace(
    content,
    'paddingInlineStart',
    (box.left - math.left) / scaleX - viewport.scrollLeft
  );
  if (viewport.scrollWidth <= viewport.clientWidth) {
    viewport.style.paddingBlock = '';
    return;
  }
  reserveMathSpace(viewport, 'paddingBlockStart', -mathTop);
  reserveMathSpace(viewport, 'paddingBlockEnd', mathBottom - viewport.clientHeight);
}

function observeMathOverflow(element: HTMLSpanElement | null) {
  if (!element) return;
  const content = element.querySelector<HTMLElement>('.katex-html') ?? element;
  const tagged = content.querySelector(':scope > .tag') !== null;
  const math = element.ownerDocument.createRange();
  math.selectNodeContents(content);
  const updateScrollViewport = () => {
    if (tagged || element.scrollWidth > element.clientWidth) {
      fitScrollableMath(element, content, math);
    } else {
      content.style.paddingInlineStart = '';
      element.style.paddingBlock = '';
    }
    const scrollable = element.scrollWidth > element.clientWidth;
    const tabIndex = scrollable ? 0 : -1;
    element.toggleAttribute('data-math-overflow', scrollable);
    if (element.tabIndex !== tabIndex) element.tabIndex = tabIndex;
  };
  const observer = new ResizeObserver(updateScrollViewport);
  observer.observe(element);
  // Font loading can change the math width independently of the scroll viewport.
  for (const segment of element.querySelectorAll('.katex-html > :is(.base, .tag)')) {
    observer.observe(segment);
  }
  updateScrollViewport();
  return () => observer.disconnect();
}

/** Scene copy is plain text except for authored mathematical notation. */
export function SceneText({
  children,
  scrollMath = false,
}: {
  readonly children: string;
  readonly scrollMath?: boolean;
}) {
  const ranges = getRenderedMathSourceRanges(children);
  if (!ranges.length) return scenePlainText(children);
  return (
    <>
      {ranges.map((range, index) => {
        const plain = children.slice(ranges[index - 1]?.end ?? 0, range.start);
        const source = children.slice(range.start, range.end);
        const math = (
          <ReactMarkdown
            remarkPlugins={remarkPlugins}
            rehypePlugins={rehypePlugins}
            components={components}
          >
            {normalizeMathMarkdownSegment(source)}
          </ReactMarkdown>
        );
        return (
          <Fragment key={range.start}>
            {scenePlainText(plain)}
            {scrollMath ? (
              <span className="scene-math-scroll" key={source} ref={observeMathOverflow}>
                {math}
              </span>
            ) : (
              math
            )}
          </Fragment>
        );
      })}
      {scenePlainText(children.slice(ranges[ranges.length - 1].end))}
    </>
  );
}
