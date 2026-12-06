import {
  ImageProviderSchema,
  type ModelProfile,
  type ModelProfileCatalog,
  ModelProviderSchema,
  type TextModelTarget,
  TextModelTargetSchema,
} from '@shared/account/modelProfiles';
import { Info, type LucideIcon, Zap } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import { translateUiMessage as t } from '../../i18n/uiMessages.ts';

export const modelSelectClass =
  'min-w-0 rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-xs text-stone-900 focus-visible:outline-orange-600 sm:text-[13px] dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100';
const FAST_LABEL = () => t('Modalità Fast (Codex)');
const NEW_PROVIDER_MESSAGE = () => t('Seleziona un modello per questo provider.');
const reasons = ['none', 'minimal', 'low', 'medium', 'high'] as const;
const reasonLabels = {
  none: () => t('Nessuno'),
  minimal: () => t('Minimo'),
  low: () => t('Basso'),
  medium: () => t('Medio'),
  high: () => t('Alto'),
} as const;
type ModelProvider = TextModelTarget['provider'];

export interface ModelNodeLabel {
  id: string;
  name: () => string;
  description: () => string;
  icon: LucideIcon;
  highlighted?: boolean;
}

function NodeInfoTooltip({ label, description }: Readonly<{ label: string; description: string }>) {
  const tooltipId = useId();
  return (
    <div className="group relative shrink-0">
      <button
        type="button"
        aria-label={t('Informazioni su {nodeName}', { nodeName: label })}
        aria-describedby={tooltipId}
        className="grid size-8 place-items-center rounded-lg text-stone-400 transition-colors hover:bg-stone-100 hover:text-stone-700 focus-visible:outline-orange-600 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
      >
        <Info size={16} />
      </button>
      <div
        id={tooltipId}
        role="tooltip"
        className="pointer-events-none absolute right-0 top-full z-20 mt-1.5 w-64 rounded-xl border border-stone-200 bg-stone-950 px-3 py-2 text-xs leading-5 text-stone-50 opacity-0 shadow-lg transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100 dark:border-zinc-700 dark:bg-zinc-800"
      >
        {description}
      </div>
    </div>
  );
}

function ModelNodeCard({
  node,
  action,
  children,
}: Readonly<{
  node: ModelNodeLabel;
  action?: ReactNode;
  children: ReactNode;
}>) {
  const label = node.name();
  return (
    <article
      aria-label={label}
      className={`h-full min-w-0 rounded-2xl border bg-white p-4 dark:bg-zinc-900 ${
        node.highlighted
          ? 'border-orange-400/90 ring-1 ring-orange-200/70 dark:border-orange-500/70 dark:ring-orange-500/20'
          : 'border-stone-200 dark:border-zinc-700'
      }`}
    >
      <header className="mb-3 flex items-start gap-3">
        <div
          className={`grid size-10 shrink-0 place-items-center rounded-xl ${
            node.highlighted
              ? 'bg-orange-50 text-orange-700 dark:bg-orange-950/60 dark:text-orange-300'
              : 'bg-stone-100 text-stone-700 dark:bg-zinc-800 dark:text-stone-200'
          }`}
        >
          <node.icon size={20} />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="font-serif text-lg font-semibold leading-6 sm:text-xl">{label}</h3>
          <p className="truncate text-xs text-stone-500 dark:text-zinc-400">{node.id}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {action}
          <NodeInfoTooltip label={label} description={node.description()} />
        </div>
      </header>
      {children}
    </article>
  );
}

function ProviderOptions({
  allowCodex = true,
  allowOpenAI = false,
}: Readonly<{ allowCodex?: boolean; allowOpenAI?: boolean }>) {
  return (
    <>
      <option value="openrouter">OpenRouter</option>
      {allowCodex && <option value="codex">Codex</option>}
      {allowOpenAI && <option value="openai">OpenAI</option>}
    </>
  );
}

function ModelOptions({ ids, selected }: Readonly<{ ids: string[]; selected: string }>) {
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
}: Readonly<{
  node: ModelNodeLabel;
  target: TextModelTarget;
  catalog: ModelProfileCatalog;
  onChange: (target: TextModelTarget) => void;
  children?: ReactNode;
}>) {
  const [pendingProvider, setPendingProvider] = useState<ModelProvider | null>(null);
  const provider = pendingProvider ?? target.provider;
  const name = node.name();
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
    const nextCodexModel =
      provider === 'codex' ? catalog.codex.find(option => option.model === next) : undefined;
    const preserveFast = provider === 'codex' && fast && Boolean(nextCodexModel?.supportsFast);
    const parsed = TextModelTargetSchema.safeParse({
      provider,
      model: next,
      reasoningEffort: effort,
      ...(preserveFast ? { serviceTier: 'fast' as const } : {}),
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
        title={FAST_LABEL()}
        aria-label={`${FAST_LABEL()} ${name}`}
        aria-pressed={fast}
        className="grid size-8 shrink-0 place-items-center rounded-lg text-stone-500 hover:bg-stone-100 aria-pressed:bg-amber-100 aria-pressed:text-amber-700 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:aria-pressed:bg-amber-950 dark:aria-pressed:text-amber-300"
        onClick={() => onChange({ ...target, serviceTier: fast ? undefined : 'fast' })}
      >
        <Zap size={17} fill={fast ? 'currentColor' : 'none'} />
      </button>
    ) : undefined;
  return (
    <ModelNodeCard node={node} action={action}>
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-[auto_minmax(0,1fr)_auto]">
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
          className={`${modelSelectClass} col-span-2 order-3 sm:col-span-1 sm:order-none`}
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
                {reasonLabels[reason]()}
              </option>
            ))}
        </select>
      </div>
      {pendingProvider && (
        <p role="alert" className="mt-2 text-xs text-red-700 dark:text-red-300">
          {NEW_PROVIDER_MESSAGE()}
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
  openaiIds,
  onChange,
}: Readonly<{
  node: ModelNodeLabel;
  target: ModelProfile['image'];
  ids: string[];
  codexIds?: string[];
  openaiIds?: string[];
  onChange: (target: ModelProfile['image']) => void;
}>) {
  const [pendingProvider, setPendingProvider] = useState<ModelProfile['image']['provider'] | null>(
    null
  );
  const name = node.name();
  const provider = pendingProvider ?? target.provider;
  const model = pendingProvider ? '' : target.model;
  const modelIds = { openrouter: ids, codex: codexIds ?? [], openai: openaiIds ?? [] };
  return (
    <ModelNodeCard node={node}>
      <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-1.5">
        <select
          className={modelSelectClass}
          aria-label={`Provider ${name}`}
          value={provider}
          onChange={event => {
            const next = ImageProviderSchema.parse(event.target.value);
            setPendingProvider(next === target.provider ? null : next);
          }}
        >
          <ProviderOptions
            allowCodex={Boolean(codexIds)}
            allowOpenAI={target.provider === 'openai' || Boolean(openaiIds?.length)}
          />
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
          <ModelOptions ids={modelIds[provider]} selected={model} />
        </select>
      </div>
      {pendingProvider && (
        <p role="alert" className="mt-2 text-xs text-red-700 dark:text-red-300">
          {NEW_PROVIDER_MESSAGE()}
        </p>
      )}
    </ModelNodeCard>
  );
}
