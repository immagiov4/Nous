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

function observeMathOverflow(element: HTMLSpanElement | null) {
  if (!element) return;
  const updateTabStop = () => {
    const overflows = element.scrollWidth > element.clientWidth;
    const tabIndex = overflows ? 0 : -1;
    element.toggleAttribute('data-math-overflow', overflows);
    if (element.tabIndex !== tabIndex) element.tabIndex = tabIndex;
  };
  const observer = new ResizeObserver(updateTabStop);
  observer.observe(element);
  // Font loading can change the math width independently of the scroll viewport.
  for (const segment of element.querySelectorAll('.katex-html > :is(.base, .tag)')) {
    observer.observe(segment);
  }
  updateTabStop();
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
