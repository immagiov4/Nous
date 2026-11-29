import {
  getRenderedMathSourceRanges,
  normalizeMathMarkdownSegment,
} from '@shared/markdownMathNormalization';
import remarkMath from '@shared/remarkPandocMath';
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

function measureLeadingInset(element: HTMLSpanElement, math: Range, previousInset: number) {
  const viewport = element.getBoundingClientRect();
  const scale = viewport.width / element.offsetWidth;
  if (!Number.isFinite(scale) || scale === 0) return previousInset;
  // Use the unscrolled origin, including when playback has scaled the entire scene.
  return Math.ceil(
    Math.max(
      0,
      (viewport.left - math.getBoundingClientRect().left) / scale -
        element.scrollLeft +
        previousInset
    )
  );
}

function observeMathOverflow(element: HTMLSpanElement | null) {
  if (!element) return;
  const math = element.ownerDocument.createRange();
  math.selectNodeContents(element.querySelector('.katex-html') ?? element);
  let leadingInset = 0;
  const updateScrollViewport = () => {
    const overflows = element.scrollWidth > element.clientWidth;
    const inset = overflows ? measureLeadingInset(element, math, leadingInset) : 0;
    if (inset !== leadingInset) {
      leadingInset = inset;
      element.style.paddingInlineStart = inset ? `${inset}px` : '';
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
