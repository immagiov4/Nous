import { profileProviderSummary } from '@shared/account/modelProfiles';
import { translateUiMessage as t } from '../../i18n/uiMessages.ts';
import type { AdminModelProfiles, AdminUser } from '../../services/admin/adminApi.ts';
import { modelSelectClass } from './ModelWorkflowNode.tsx';

const legacyId = 'legacy';
const badges = {
  openrouter: 'Solo OpenRouter',
  codex: 'Solo Codex',
  mixed: 'Mix OpenRouter + Codex',
} as const;

export function ModelProfileAssignmentSelect({
  settings,
  user,
  selectedProfileId,
  label,
  onChange,
}: Readonly<{
  settings: AdminModelProfiles | null;
  user?: AdminUser;
  selectedProfileId?: string | null;
  label: string;
  onChange: (id: string | null) => void;
}>) {
  const metadata = user?.app_metadata;
  const userOverrides = metadata?.ai_provider_overrides ?? {};
  const profileId = user ? metadata?.modelProfileId : (selectedProfileId ?? undefined);
  const legacy =
    Boolean(user) &&
    !profileId &&
    Boolean(metadata?.ai_provider || Object.keys(userOverrides).length);
  const value = profileId ?? (legacy ? legacyId : '');
  const defaultProfile = settings?.profiles.find(
    profile => profile.id === settings.defaultProfileId
  );
  const assigned = settings?.profiles.find(profile => profile.id === profileId);
  const effective = profileId ? assigned : defaultProfile;
  const overrides = metadata?.ai_provider
    ? userOverrides
    : { ...settings?.legacyRouting?.overrides, ...userOverrides };
  const legacyProviders = new Set([
    metadata?.ai_provider ?? settings?.legacyRouting?.provider,
    ...Object.values(overrides),
  ]);
  const legacySummary = legacyProviders.size === 1 ? [...legacyProviders][0] : 'mixed';
  const summary = legacy ? legacySummary : effective && profileProviderSummary(effective);
  return (
    <div className="grid min-w-0 gap-1.5">
      <label className="grid gap-1 text-xs text-stone-600 dark:text-zinc-300">
        {t('Profilo modelli')}
        <select
          className={modelSelectClass}
          aria-label={label}
          value={value}
          disabled={!settings}
          onChange={event => onChange(event.target.value || null)}
        >
          <option value="">
            {defaultProfile
              ? t('Predefinito ({profileName})', { profileName: defaultProfile.name })
              : t('Predefinito')}
          </option>
          {legacy && (
            <option value={legacyId} disabled>
              {t('Configurazione precedente')}
            </option>
          )}
          {settings?.profiles.map(profile => (
            <option key={profile.id} value={profile.id}>
              {profile.name}
            </option>
          ))}
        </select>
      </label>
      {user && summary && (
        <span
          title={t('Il riepilogo riguarda i nodi con più provider disponibili.')}
          className="w-fit rounded-md bg-stone-100 px-2 py-0.5 text-xs text-stone-700 dark:bg-zinc-800 dark:text-zinc-200"
        >
          {t(badges[summary])}
        </span>
      )}
    </div>
  );
}
