import type { ReadSceneAnimationFrame } from '@shared/playback/lessonSceneAnimation';
import {
  type FormulaSpotlightData,
  renderSpotlightFormula,
  renderSpotlightSymbol,
} from '@shared/text/formulaSpotlight';
import { memo, useEffect, useMemo, useRef } from 'react';
import 'katex/dist/katex.min.css';

const SYMBOL_CLASS_PREFIX = 'nous-formula-symbol-';

const isAtom = (child: Element) => !child.classList.contains('mspace');

function renderHighlightMarkup(scene: FormulaSpotlightData): string {
  const template = document.createElement('template');
  template.innerHTML = renderSpotlightFormula(scene);
  for (const term of template.content.querySelectorAll(
    `.enclosing[class*="${SYMBOL_CLASS_PREFIX}"]`
  )) {
    const symbolClass = Array.from(term.classList).find(name =>
      name.startsWith(SYMBOL_CLASS_PREFIX)
    );
    if (!symbolClass) continue;
    const children = Array.from(term.children);

    const first = children.findIndex(isAtom);
    if (first < 0) continue;
    let last = children.length - 1;
    while (!isAtom(children[last])) last--;
    if (first === 0 && last === children.length - 1) continue;

    // Keep KaTeX edge spacing in the original sizing context and paint only the expression.
    const highlight = document.createElement('span');
    highlight.className = symbolClass;
    term.classList.remove(symbolClass);
    term.insertBefore(highlight, children[first]);
    highlight.append(...children.slice(first, last + 1));
  }
  return template.innerHTML;
}

/** Variant B keeps symbol names visible and follows the owning caption clock. */
export const FormulaSpotlight = memo(function FormulaSpotlight({
  scene,
  readFrame,
}: {
  readonly scene: FormulaSpotlightData;
  readonly readFrame?: ReadSceneAnimationFrame;
}) {
  const host = useRef<HTMLDivElement>(null);
  const formula = useMemo(() => renderHighlightMarkup(scene), [scene]);
  const formulaMarkup = useMemo(() => ({ __html: formula }), [formula]);
  const symbols = useMemo(
    () =>
      scene.symbols.map(symbol => ({
        ...symbol,
        html: renderSpotlightSymbol(symbol.latex),
      })),
    [scene.symbols]
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: formula changes replace the DOM nodes read by this effect.
  useEffect(() => {
    const element = host.current;
    if (!element) throw new Error('Formula spotlight must be mounted');
    const rows = Array.from(element.querySelectorAll<HTMLElement>('[data-formula-symbol]'));
    const terms = symbols.map(symbol =>
      Array.from(element.querySelectorAll<HTMLElement>(`.${SYMBOL_CLASS_PREFIX}${symbol.id}`))
    );
    let previous: number | undefined;
    let frame = 0;
    const tick = () => {
      const current = readFrame?.();
      const active =
        current?.cueTimes?.reduce(
          (last, time, index) =>
            time <= current.elapsedMs && current.elapsedMs < (current.cueEndTimes?.[index] ?? time)
              ? index
              : last,
          -1
        ) ?? -1;
      if (active !== previous) {
        previous = active;
        for (const [index, row] of rows.entries()) {
          const selected = index === active;
          row.dataset.active = String(selected);
          const definition = row.querySelector('dd');
          if (!definition) throw new Error('Symbol definition must be mounted');
          definition.hidden = !selected;
          for (const term of terms[index]) term.dataset.active = String(selected);
        }
      }
      if (readFrame) frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [formulaMarkup, readFrame, symbols]);
  return (
    <div className="formula-spotlight" ref={host}>
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: validated KaTeX output trusts renderer-owned classes only, with authored HTML and URLs rejected. */}
      <div className="spotlight-formula" dangerouslySetInnerHTML={formulaMarkup} />
      <dl className="spotlight-symbols">
        {symbols.map(symbol => (
          <div key={symbol.id} data-formula-symbol={symbol.id}>
            <dt>
              <span
                className="spotlight-symbol"
                // biome-ignore lint/security/noDangerouslySetInnerHtml: KaTeX escapes validated notation with trust disabled.
                dangerouslySetInnerHTML={{ __html: symbol.html }}
              />
              <span>{symbol.name}</span>
            </dt>
            <dd hidden>{symbol.meaning}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
});
