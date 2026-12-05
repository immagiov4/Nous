import {
  type ModelProfile,
  type ModelProfileCatalog,
  ModelProfilesSchema,
} from '@shared/account/modelProfiles';
import { Check } from 'lucide-react';
import { type SubmitEvent, useCallback, useEffect, useRef, useState } from 'react';
import { MODEL_PROFILE_MESSAGES } from '../../i18n/modelProfileMessages.ts';
import { translateUiMessage as t } from '../../i18n/uiMessages.ts';
import {
  type AdminModelProfiles,
  getAdminModelProfileCatalog,
  saveAdminModelProfiles,
} from '../../services/admin/adminApi.ts';
import CodexConnectionSettings from './CodexConnectionSettings.tsx';
import CourseCoverRegenerationControl from './CourseCoverRegenerationControl.tsx';
import { ModelWorkflowGraph } from './ModelWorkflowGraph.tsx';
import { modelSelectClass } from './ModelWorkflowNode.tsx';
import { ModelWorkflowTabs } from './ModelWorkflowTabs.tsx';

const actionClass =
  'rounded px-1.5 py-1 text-sm font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-40 dark:text-zinc-200 dark:hover:bg-zinc-800';
const newProfileOption = 'new';
const emptyCatalog: ModelProfileCatalog = {
  openrouter: [],
  codex: [],
  image: [],
  openaiImage: [],
  embedding: [],
  tts: [],
  voices: [],
};
type NameAction = 'new' | 'duplicate' | 'rename';

export function ModelProfileEditor({
  settings,
  onSaved,
}: Readonly<{
  settings: AdminModelProfiles;
  onSaved: (settings: AdminModelProfiles) => void;
}>) {
  const [selected, setSelected] = useState(settings.defaultProfileId);
  const [catalog, setCatalog] = useState<ModelProfileCatalog>(emptyCatalog);
  const catalogRequestId = useRef(0);
  const catalogLoaded = useRef(false);
  const retriedAfterEarlyConnect = useRef(false);
  const lastCodexConnected = useRef<boolean | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');
  const [nameAction, setNameAction] = useState<NameAction | null>(null);
  const [name, setName] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const defaultProfile = settings.profiles.find(
    profile => profile.id === settings.defaultProfileId
  );
  const profile = settings.profiles.find(candidate => candidate.id === selected) ?? defaultProfile;

  const refreshCatalog = useCallback(function loadCatalog() {
    const requestId = ++catalogRequestId.current;
    void getAdminModelProfileCatalog()
      .then(result => {
        if (requestId === catalogRequestId.current) {
          catalogLoaded.current = true;
          setCatalog(result);
          setError('');
          if (
            result.codex.length === 0 &&
            lastCodexConnected.current === true &&
            !retriedAfterEarlyConnect.current
          ) {
            retriedAfterEarlyConnect.current = true;
            loadCatalog();
          }
        }
      })
      .catch(() => {
        if (requestId === catalogRequestId.current) {
          catalogLoaded.current = true;
          setError(t('Il catalogo dei modelli non è disponibile.'));
        }
      });
  }, []);

  const handleCodexStatusChange = useCallback(
    (connected: boolean) => {
      const previous = lastCodexConnected.current;
      lastCodexConnected.current = connected;
      if (
        (previous !== null && previous !== connected) ||
        (connected && catalogLoaded.current && catalog.codex.length === 0)
      ) {
        refreshCatalog();
      }
    },
    [catalog.codex.length, refreshCatalog]
  );

  useEffect(() => {
    refreshCatalog();
    return () => {
      catalogRequestId.current += 1;
    };
  }, [refreshCatalog]);

  if (!profile || !defaultProfile) return null;
  const isDefault = profile.id === defaultProfile.id;
  const isAssigned = settings.assignedProfileIds.includes(profile.id);
  const save = async (next: AdminModelProfiles, selectedId = profile.id) => {
    if (isSaving) return false;
    const parsed = ModelProfilesSchema.safeParse({
      profiles: next.profiles,
      defaultProfileId: next.defaultProfileId,
    });
    if (!parsed.success) {
      setError(t('Controlla il nome, il provider, il modello e il ragionamento selezionati.'));
      return false;
    }
    setError('');
    setIsSaving(true);
    try {
      onSaved(await saveAdminModelProfiles({ ...next, ...parsed.data }));
      setSelected(selectedId);
      return true;
    } catch (error_) {
      if (error_ instanceof Error) {
        const message = error_.message;
        setError(
          message in MODEL_PROFILE_MESSAGES
            ? t(message as keyof typeof MODEL_PROFILE_MESSAGES)
            : message
        );
      } else {
        setError(t('Salvataggio profilo non riuscito.'));
      }
      return false;
    } finally {
      setIsSaving(false);
    }
  };
  const edit = (next: ModelProfile) => {
    if (JSON.stringify(next) === JSON.stringify(profile)) return;
    return save({
      ...settings,
      profiles: settings.profiles.map(item => (item.id === next.id ? next : item)),
    });
  };
  const startName = (action: NameAction) => {
    setConfirmDelete(false);
    setNameAction(action);
    setName(action === 'rename' ? profile.name : '');
    setError('');
  };
  const submitName = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    let saved: boolean | undefined;
    if (nameAction === 'rename') saved = await edit({ ...profile, name });
    else {
      const next = {
        ...(nameAction === 'duplicate' ? profile : defaultProfile),
        id: crypto.randomUUID(),
        name,
      };
      saved = await save({ ...settings, profiles: [...settings.profiles, next] }, next.id);
    }
    if (saved || (name === profile.name && nameAction === 'rename')) setNameAction(null);
  };
  const remove = async () => {
    if (
      await save(
        { ...settings, profiles: settings.profiles.filter(item => item.id !== profile.id) },
        defaultProfile.id
      )
    ) {
      setConfirmDelete(false);
    }
  };

  return (
    <section aria-labelledby="admin-configuration-title">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.14em] text-orange-700 dark:text-orange-400">
            {t('Motore di Nous')}
          </p>
          <h2 id="admin-configuration-title" className="font-serif text-3xl font-semibold">
            {t('Configurazione')}
          </h2>
        </div>
        <fieldset
          disabled={isSaving}
          className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
        >
          <label className="inline-flex items-center gap-2 text-sm">
            {t('Profilo:')}
            <select
              className={modelSelectClass}
              aria-label={t('Profilo')}
              value={profile.id}
              onChange={event => {
                if (event.target.value === newProfileOption) startName('new');
                else {
                  setSelected(event.target.value);
                  setNameAction(null);
                  setConfirmDelete(false);
                  setError('');
                }
              }}
            >
              {settings.profiles.map(item => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
              <option value={newProfileOption}>{t('+ Nuovo profilo')}</option>
            </select>
          </label>
          <button type="button" className={actionClass} onClick={() => startName('duplicate')}>
            {t('Duplica')}
          </button>
          <button type="button" className={actionClass} onClick={() => startName('rename')}>
            {t('Rinomina')}
          </button>
          <button
            type="button"
            className={actionClass}
            disabled={isDefault}
            onClick={() => void save({ ...settings, defaultProfileId: profile.id })}
          >
            {t('Predefinito')}
          </button>
          <button
            type="button"
            className={actionClass}
            disabled={isDefault || isAssigned}
            title={isAssigned ? t('Profilo assegnato agli utenti') : undefined}
            onClick={() => {
              setNameAction(null);
              setConfirmDelete(true);
            }}
          >
            {t('Elimina')}
          </button>
          {!error && (
            <output className="inline-flex items-center gap-1 text-xs text-stone-500 dark:text-zinc-400">
              {isSaving ? (
                t('Salvataggio…')
              ) : (
                <>
                  <Check size={14} />
                  {t('Salvato')}
                </>
              )}
            </output>
          )}
        </fieldset>
      </div>
      {error && (
        <p role="alert" className="mb-3 text-sm text-red-700 dark:text-red-300">
          {error}
        </p>
      )}
      {nameAction && (
        <form
          className="mb-3 flex flex-wrap items-end gap-2"
          onSubmit={event => void submitName(event)}
        >
          <label className="grid gap-1 text-sm">
            {t('Nome del profilo')}
            <input
              className={modelSelectClass}
              value={name}
              onChange={event => setName(event.target.value)}
            />
          </label>
          <button type="submit" className={actionClass} disabled={isSaving}>
            {t(nameAction === 'rename' ? 'Rinomina profilo' : 'Crea profilo')}
          </button>
          <button
            type="button"
            className={actionClass}
            onClick={() => {
              setNameAction(null);
              setError('');
            }}
          >
            {t('Annulla')}
          </button>
        </form>
      )}
      {confirmDelete && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
          <span>{t('Eliminare il profilo {profileName}?', { profileName: profile.name })}</span>
          <button
            type="button"
            className={actionClass}
            disabled={isSaving}
            onClick={() => void remove()}
          >
            {t('Conferma eliminazione')}
          </button>
          <button type="button" className={actionClass} onClick={() => setConfirmDelete(false)}>
            {t('Annulla')}
          </button>
        </div>
      )}
      <ModelWorkflowTabs>
        {tab =>
          tab === 'codex' ? (
            <CodexConnectionSettings onStatusChange={handleCodexStatusChange} />
          ) : (
            <>
              <fieldset disabled={isSaving}>
                <ModelWorkflowGraph
                  key={profile.id}
                  profile={profile}
                  catalog={catalog}
                  tab={tab}
                  onChange={next => void edit(next)}
                />
              </fieldset>
              {tab === 'course' && <CourseCoverRegenerationControl />}
            </>
          )
        }
      </ModelWorkflowTabs>
    </section>
  );
}
