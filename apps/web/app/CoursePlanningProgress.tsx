import { LoaderCircle } from 'lucide-react';
import logoUrl from '../assets/logo.svg';
import logoDarkModeUrl from '../assets/logo_darkmode.svg';
import GenerationProgress from '../components/shared/GenerationProgress.tsx';
import ThinkingStream from '../components/shared/ThinkingStream.tsx';
import { translateUiMessage as t } from '../i18n/uiMessages.ts';
import {
  selectBlockingProgress,
  selectBlockingReasoning,
  type WorkspaceWorkflowState,
} from '../services/workspace/workflow.ts';

export default function CoursePlanningProgress({
  isDarkMode,
  message,
  workflowState,
}: {
  isDarkMode: boolean;
  message?: string | null;
  workflowState: WorkspaceWorkflowState;
}) {
  const progress = selectBlockingProgress(workflowState);
  const reasoningText = selectBlockingReasoning(workflowState);

  return (
    <main className="min-h-dvh bg-paper-light px-5 pb-8 pt-5 text-stone-950 sm:px-8 dark:bg-paper-dark dark:text-zinc-100">
      <header className="flex items-center gap-3">
        <img src={isDarkMode ? logoDarkModeUrl : logoUrl} alt="" className="size-8" />
        <span className="font-serif text-xl">Nous</span>
      </header>
      {progress ? (
        <div className="mx-auto mt-8 max-w-5xl">
          <GenerationProgress displayMode="embedded" progress={progress} />
        </div>
      ) : (
        <div className="mx-auto mt-10 max-w-3xl sm:mt-16">
          <h1 className="font-serif text-3xl sm:text-5xl">{t('Corso in preparazione...')}</h1>
          <output className="mt-4 flex items-center gap-2 text-sm text-stone-600 dark:text-zinc-300">
            <LoaderCircle
              aria-hidden="true"
              className="size-4 shrink-0 text-amber-700 motion-safe:animate-spin dark:text-amber-400"
            />
            {message || t('Costruzione piano...')}
          </output>
          {reasoningText?.trim() ? (
            <ThinkingStream
              className="mt-6 h-[58dvh] min-h-56 max-h-[36rem]"
              isDarkMode={isDarkMode}
              text={reasoningText}
            />
          ) : (
            <div
              aria-hidden="true"
              className="mt-6 space-y-5 rounded-xl border border-stone-200 bg-white/55 p-6 sm:p-8 dark:border-zinc-700 dark:bg-paper-surface"
            >
              <div className="h-6 w-1/2 rounded-full bg-stone-200 dark:bg-zinc-700" />
              <div className="h-3 w-full rounded-full bg-stone-200 dark:bg-zinc-700" />
              <div className="h-3 w-4/5 rounded-full bg-stone-200 dark:bg-zinc-700" />
            </div>
          )}
        </div>
      )}
    </main>
  );
}
