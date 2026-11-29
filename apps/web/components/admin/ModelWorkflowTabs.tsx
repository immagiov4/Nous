import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useId, useState } from 'react';
import { useHorizontalScroll } from '../../hooks/useHorizontalScroll.ts';
import { translateUiMessage as t } from '../../i18n/uiMessages.ts';

export type ModelWorkflowTab = 'lesson' | 'course' | 'media' | 'chat' | 'codex';
const tabs: ReadonlyArray<{ id: ModelWorkflowTab; title: () => string }> = [
  { id: 'lesson', title: () => t('Generazione lezione') },
  { id: 'course', title: () => t('Corso') },
  { id: 'media', title: () => t('Playback & Media') },
  { id: 'chat', title: () => t('Chat & Valutazione') },
  { id: 'codex', title: () => t('Connessione Codex') },
];
const arrow =
  'absolute top-1/2 z-10 grid size-8 -translate-y-1/2 place-items-center rounded-full border border-stone-200 bg-white dark:border-zinc-700 dark:bg-zinc-900';

export function ModelWorkflowTabs({
  children,
}: Readonly<{
  children: (tab: ModelWorkflowTab) => ReactNode;
}>) {
  const [active, setActive] = useState<ModelWorkflowTab>('lesson');
  const id = useId();
  const {
    viewportRef,
    previousButtonRef,
    nextButtonRef,
    canScrollLeft,
    canScrollRight,
    update,
    scroll,
  } = useHorizontalScroll();
  const select = (tab: ModelWorkflowTab, button: HTMLButtonElement) => {
    setActive(tab);
    const viewport = viewportRef.current;
    if (!viewport) return;
    const panelEdge = viewport.getBoundingClientRect();
    const tabEdge = button.getBoundingClientRect();
    if (tabEdge.left < panelEdge.left) viewport.scrollBy({ left: tabEdge.left - panelEdge.left });
    if (tabEdge.right > panelEdge.right)
      viewport.scrollBy({ left: tabEdge.right - panelEdge.right });
  };
  const moveFocus = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const steps: Record<string, number> = {
      ArrowLeft: index - 1,
      ArrowRight: index + 1,
      Home: 0,
      End: tabs.length - 1,
    };
    const nextIndex = steps[event.key];
    if (nextIndex === undefined) return;
    event.preventDefault();
    const next = tabs[(nextIndex + tabs.length) % tabs.length];
    if (!next) return;
    const button = document.getElementById(`${id}-${next.id}`);
    if (button instanceof HTMLButtonElement) {
      button.focus({ preventScroll: true });
      select(next.id, button);
    }
  };
  return (
    <div className="overflow-hidden rounded-2xl border border-stone-200 bg-white dark:border-zinc-700 dark:bg-zinc-900">
      <div className="relative border-b border-stone-200 dark:border-zinc-700">
        {canScrollLeft && (
          <>
            <div className="pointer-events-none absolute inset-y-0 left-0 z-10 w-8 bg-gradient-to-r from-white dark:from-zinc-900" />
            <button
              ref={previousButtonRef}
              type="button"
              className={`${arrow} left-0`}
              aria-label={t('Mostra le schede precedenti')}
              onClick={() => scroll(-1)}
            >
              <ChevronLeft size={16} />
            </button>
          </>
        )}
        <div
          ref={viewportRef}
          onScroll={update}
          role="tablist"
          aria-label={t('Flussi e connessioni')}
          className="new-home-filter-scroll flex overflow-x-auto px-4"
        >
          {tabs.map(({ id: tab, title }, index) => (
            <button
              id={`${id}-${tab}`}
              key={tab}
              type="button"
              role="tab"
              aria-selected={active === tab}
              tabIndex={active === tab ? 0 : -1}
              className="relative shrink-0 whitespace-nowrap px-4 py-4 text-sm font-medium text-stone-600 after:absolute after:inset-x-0 after:bottom-0 aria-selected:text-stone-950 aria-selected:after:border-b-2 aria-selected:after:content-[''] dark:text-zinc-400 dark:aria-selected:text-zinc-100"
              onClick={event => select(tab, event.currentTarget)}
              onKeyDown={event => moveFocus(event, index)}
            >
              {title()}
            </button>
          ))}
        </div>
        {canScrollRight && (
          <>
            <div className="pointer-events-none absolute inset-y-0 right-0 z-10 w-8 bg-gradient-to-l from-white dark:from-zinc-900" />
            <button
              ref={nextButtonRef}
              type="button"
              className={`${arrow} right-0`}
              aria-label={t('Mostra altre schede')}
              onClick={() => scroll(1)}
            >
              <ChevronRight size={16} />
            </button>
          </>
        )}
      </div>
      <div role="tabpanel" aria-labelledby={`${id}-${active}`}>
        <div className="p-4 sm:p-6">{children(active)}</div>
      </div>
    </div>
  );
}
