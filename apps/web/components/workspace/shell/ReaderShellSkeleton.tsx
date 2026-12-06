import { READER_SIDEBAR_WIDTH_PX } from '../../../constants/layout.ts';
import { translateUiMessage as t } from '../../../i18n/uiMessages.ts';

const placeholder = 'rounded-full bg-stone-200 dark:bg-zinc-700';

export default function ReaderShellSkeleton() {
  return (
    <div className="flex h-dvh overflow-hidden bg-paper-light dark:bg-paper-dark">
      <output className="sr-only">{t('Apertura progetto...')}</output>
      <aside
        aria-hidden="true"
        className="hidden shrink-0 border-r border-stone-200 bg-stone-50 p-6 lg:block dark:border-zinc-800 dark:bg-paper-surface"
        style={{ width: READER_SIDEBAR_WIDTH_PX }}
      >
        <div className={`${placeholder} h-4 w-24`} />
        <div className={`${placeholder} mt-10 h-7 w-3/4`} />
        <div className="mt-8 space-y-3">
          <div className="h-12 rounded-lg border border-amber-900/10 bg-amber-100/70 dark:border-amber-300/10 dark:bg-amber-300/10" />
          <div className={`${placeholder} h-3 w-4/5`} />
          <div className={`${placeholder} h-3 w-3/5`} />
          <div className={`${placeholder} h-3 w-2/3`} />
        </div>
      </aside>
      <main aria-busy="true" className="min-w-0 flex-1">
        <div aria-hidden="true">
          <div className="flex h-16 items-center gap-3 px-5 lg:border-b lg:border-stone-200/70 lg:bg-white/80 lg:px-8 dark:lg:border-zinc-800 dark:lg:bg-zinc-800/80">
            <div className={`${placeholder} size-8 lg:hidden`} />
            <div className={`${placeholder} h-3 w-36`} />
          </div>
          <div className="mx-auto max-w-3xl space-y-10 px-6 pt-10 sm:px-8 sm:pt-14">
            <div className={`${placeholder} h-8 w-3/4 sm:h-10`} />
            <div className="space-y-4">
              <div className={`${placeholder} h-3 w-full`} />
              <div className={`${placeholder} h-3 w-11/12`} />
              <div className={`${placeholder} h-3 w-4/5`} />
            </div>
            <div className="space-y-4">
              <div className={`${placeholder} h-3 w-full`} />
              <div className={`${placeholder} h-3 w-2/3`} />
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
