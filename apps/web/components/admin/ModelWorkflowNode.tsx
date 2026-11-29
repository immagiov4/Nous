import {
  type ModelProfile,
  type ModelProfileCatalog,
  ModelProviderSchema,
  type TextModelTarget,
  TextModelTargetSchema,
} from '@shared/modelProfiles';
import { type LucideIcon, Zap } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { translateUiMessage as t, type UiMessage } from '../../i18n/uiMessages.ts';

export const modelSelectClass =
  'min-w-0 rounded-lg border border-stone-300 bg-white px-2 py-2 text-sm text-stone-900 focus-visible:outline-orange-600 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100';
const FAST_LABEL = 'Modalità Fast (Codex)';
const NEW_PROVIDER_MESSAGE = 'Seleziona un modello per questo provider.';
const reasons = ['none', 'minimal', 'low', 'medium', 'high'] as const;
const reasonLabels = {
  none: 'Nessuno',
  minimal: 'Minimo',
  low: 'Basso',
  medium: 'Medio',
  high: 'Alto',
} as const;
type ModelProvider = TextModelTarget['provider'];

export interface ModelNodeLabel {
  id: string;
  name: UiMessage;
  icon: LucideIcon;
}

function ModelNodeCard({
  node,
  action,
  children,
}: {
  node: ModelNodeLabel;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <article
      aria-label={t(node.name)}
      className="h-full min-w-0 rounded-2xl border border-stone-200 bg-white p-4 dark:border-zinc-700 dark:bg-zinc-900"
    >
      <header className="mb-3 flex items-start gap-3">
        <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-stone-100 text-stone-700 dark:bg-zinc-800 dark:text-stone-200">
          <node.icon size={20} />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="font-serif text-lg font-semibold leading-6 sm:text-xl">{t(node.name)}</h3>
          <p className="truncate text-xs text-stone-500 dark:text-zinc-400">{node.id}</p>
        </div>
        {action}
      </header>
      {children}
    </article>
  );
}

function ProviderOptions({ allowCodex = true }: { allowCodex?: boolean }) {
  return (
    <>
      <option value="openrouter">OpenRouter</option>
      {allowCodex && <option value="codex">Codex</option>}
    </>
  );
}

function ModelOptions({ ids, selected }: { ids: string[]; selected: string }) {
  return (
    <>
      {!selected && (
        <option value="" disabled>
          {t('Scegli modello')}
        </option>
      )}
      {[...new Set(selected ? [selected, ...ids] : ids)]
        .sort((left, right) => left.localeCompare(right))
        .map(id => (
          <option key={id} value={id}>
            {id}
          </option>
        ))}
    </>
  );
}

function availableReasons(catalog: ModelProfileCatalog, provider: ModelProvider, model: string) {
  if (provider === 'codex') {
    const supported =
      catalog.codex.find(option => option.model === model)?.supportedReasoningEfforts ?? [];
    return reasons.filter(
      reason => reason !== 'minimal' && reason !== 'none' && supported.includes(reason)
    );
  }
  return catalog.openrouter.find(option => option.id === model)?.supportsReasoning
    ? reasons
    : (['none'] as const);
}

export function TextWorkflowNode({
  node,
  target,
  catalog,
  onChange,
  children,
}: {
  node: ModelNodeLabel;
  target: TextModelTarget;
  catalog: ModelProfileCatalog;
  onChange: (target: TextModelTarget) => void;
  children?: ReactNode;
}) {
  const [pendingProvider, setPendingProvider] = useState<ModelProvider | null>(null);
  const provider = pendingProvider ?? target.provider;
  const name = t(node.name);
  const model = pendingProvider ? '' : target.model;
  const options = (provider === 'codex' ? catalog.codex : catalog.openrouter).map(entry =>
    'id' in entry ? entry.id : entry.model
  );
  const choices = availableReasons(catalog, provider, model);
  const supported = catalog.codex.find(option => option.model === model);
  const fast = target.provider === 'codex' && target.serviceTier === 'fast';
  const canToggleFast = provider === 'codex' && Boolean(supported?.supportsFast);
  const changeModel = (next: string) => {
    const valid = availableReasons(catalog, provider, next);
    const preferred =
      provider === 'codex'
        ? catalog.codex.find(option => option.model === next)?.defaultReasoningEffort
        : 'none';
    const effort =
      valid.find(reason => reason === target.reasoningEffort) ??
      valid.find(reason => reason === preferred) ??
      valid[0];
    const parsed = TextModelTargetSchema.safeParse({
      provider,
      model: next,
      reasoningEffort: effort,
    });
    if (!parsed.success) return;
    setPendingProvider(null);
    onChange(parsed.data);
  };
  const changeReasoning = (reasoningEffort: string) => {
    const parsed = TextModelTargetSchema.safeParse({ ...target, reasoningEffort });
    if (parsed.success) onChange(parsed.data);
  };
  const action =
    canToggleFast && target.provider === 'codex' ? (
      <button
        type="button"
        title={t(FAST_LABEL)}
        aria-label={`${t(FAST_LABEL)} ${name}`}
        aria-pressed={fast}
        className="grid size-8 shrink-0 place-items-center rounded-lg text-stone-500 hover:bg-stone-100 aria-pressed:bg-amber-100 aria-pressed:text-amber-700 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:aria-pressed:bg-amber-950 dark:aria-pressed:text-amber-300"
        onClick={() => onChange({ ...target, serviceTier: fast ? undefined : 'fast' })}
      >
        <Zap size={17} fill={fast ? 'currentColor' : 'none'} />
      </button>
    ) : undefined;
  return (
    <ModelNodeCard node={node} action={action}>
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-1.5">
        <select
          className={modelSelectClass}
          aria-label={`Provider ${name}`}
          value={provider}
          onChange={event => {
            const next = ModelProviderSchema.parse(event.target.value);
            setPendingProvider(next === target.provider ? null : next);
          }}
        >
          <ProviderOptions />
        </select>
        <select
          className={modelSelectClass}
          aria-label={`${t('Modello')} ${name}`}
          title={model}
          aria-invalid={Boolean(pendingProvider)}
          value={model}
          onChange={event => changeModel(event.target.value)}
        >
          <ModelOptions ids={options} selected={model} />
        </select>
        <select
          className={modelSelectClass}
          aria-label={`${t('Ragionamento')} ${name}`}
          disabled={Boolean(pendingProvider)}
          value={target.reasoningEffort}
          onChange={event => changeReasoning(event.target.value)}
        >
          {reasons
            .filter(
              reason =>
                reason === target.reasoningEffort || choices.some(choice => choice === reason)
            )
            .map(reason => (
              <option key={reason} value={reason}>
                {t(reasonLabels[reason])}
              </option>
            ))}
        </select>
      </div>
      {pendingProvider && (
        <p role="alert" className="mt-2 text-xs text-red-700 dark:text-red-300">
          {t(NEW_PROVIDER_MESSAGE)}
        </p>
      )}
      {children}
    </ModelNodeCard>
  );
}

export function MediaWorkflowNode({
  node,
  target,
  ids,
  codexIds,
  onChange,
}: {
  node: ModelNodeLabel;
  target: ModelProfile['image'];
  ids: string[];
  codexIds?: string[];
  onChange: (target: ModelProfile['image']) => void;
}) {
  const [pendingProvider, setPendingProvider] = useState<ModelProvider | null>(null);
  const name = t(node.name);
  const provider = pendingProvider ?? target.provider;
  const model = pendingProvider ? '' : target.model;
  return (
    <ModelNodeCard node={node}>
      <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-1.5">
        <select
          className={modelSelectClass}
          aria-label={`Provider ${name}`}
          value={provider}
          onChange={event => {
            const next = ModelProviderSchema.parse(event.target.value);
            setPendingProvider(next === target.provider ? null : next);
          }}
        >
          <ProviderOptions allowCodex={Boolean(codexIds)} />
        </select>
        <select
          className={modelSelectClass}
          aria-label={`${t('Modello')} ${name}`}
          title={model}
          aria-invalid={Boolean(pendingProvider)}
          value={model}
          onChange={event => {
            onChange({ provider, model: event.target.value });
            setPendingProvider(null);
          }}
        >
          <ModelOptions ids={provider === 'codex' ? (codexIds ?? []) : ids} selected={model} />
        </select>
      </div>
      {pendingProvider && (
        <p role="alert" className="mt-2 text-xs text-red-700 dark:text-red-300">
          {t(NEW_PROVIDER_MESSAGE)}
        </p>
      )}
    </ModelNodeCard>
  );
}
