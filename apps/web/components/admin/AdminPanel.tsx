import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Flag,
  FlaskConical,
  KeyRound,
  Link2,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  UsersRound,
} from 'lucide-react';
import { type SyntheticEvent, useCallback, useEffect, useRef, useState } from 'react';
import { translateUiMessage as t } from '../../i18n/uiMessages.ts';
import {
  type AdminAccessEmailDelivery,
  type AdminModelProfiles,
  type AdminUser,
  type AdminUserPatch,
  createAdminUser,
  getAdminModelProfiles,
  listAdminUsers,
  sendAdminAccessEmail,
  sendAdminMagicLink,
  updateAdminUser,
} from '../../services/admin/adminApi.ts';
import {
  readSupabaseSession,
  refreshSupabaseSession,
  subscribeToSupabaseSession,
} from '../../services/auth/supabaseAuth.ts';
import AdminFeedbackPanel from './AdminFeedbackPanel.tsx';
import { ModelProfileEditor } from './ModelProfileEditor.tsx';
import { ModelProfileAssignmentSelect } from './UserModelProfileSelect.tsx';

type AdminSection = 'configuration' | 'feedback' | 'users';

const refreshErrorMessages = {
  users: 'Caricamento utenti non riuscito.',
  profiles: 'Caricamento profili modelli non riuscito.',
  session: 'Aggiornamento sessione non riuscito.',
} as const;

type AdminRefreshTarget = keyof typeof refreshErrorMessages;
const refreshTargets = Object.keys(refreshErrorMessages) as AdminRefreshTarget[];

const USERS_PER_PAGE = 8;
const adminFieldClassName =
  'w-full rounded-xl border border-stone-300 bg-white px-3 py-2.5 text-sm text-stone-950 outline-none transition-colors focus:border-orange-500 focus:ring-1 focus:ring-orange-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100';

const getUserRole = (user: AdminUser): 'admin' | 'user' =>
  user.app_metadata?.role === 'admin' ? 'admin' : 'user';

const isDisabledUser = (user: AdminUser): boolean => Boolean(user.banned_until);

const getUserAccessEmailActionLabel = (user: AdminUser, includeDestination = false): string => {
  const pendingSetup = user.app_metadata?.password_setup_required === true;
  if (includeDestination) {
    return t(
      pendingSetup
        ? 'Invia link per completare l’account a {userEmail}'
        : 'Invia link di accesso a {userEmail}',
      { userEmail: user.email || user.id }
    );
  }
  return t(pendingSetup ? 'Invia link per completare l’account' : 'Invia link di accesso');
};

const getAccessEmailStatusMessage = (
  delivery: AdminAccessEmailDelivery,
  destination: string
): string => {
  if (delivery === 'invitation') {
    return t('Invito inviato a {userEmail}. Dovrà scegliere una password prima di entrare.', {
      userEmail: destination,
    });
  }
  if (delivery === 'setup') {
    return t(
      'Link per completare l’account inviato a {userEmail}. Dovrà scegliere una password prima di entrare.',
      { userEmail: destination }
    );
  }
  return t('Link di accesso inviato a {userEmail}. La password esistente non è stata modificata.', {
    userEmail: destination,
  });
};

export default function AdminPanel() {
  const [activeSection, setActiveSection] = useState<AdminSection>('users');
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [modelProfiles, setModelProfiles] = useState<AdminModelProfiles | null>(null);
  const [accessEmail, setAccessEmail] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [passwordEditor, setPasswordEditor] = useState<{ userId: string; draft: string } | null>(
    null
  );
  const [newUserProfileId, setNewUserProfileId] = useState<string | null>(null);
  const [role, setRole] = useState<'admin' | 'user'>('user');
  const [invitedEmail, setInvitedEmail] = useState('');
  const [userActionStatus, setUserActionStatus] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [refreshErrors, setRefreshErrors] = useState<Partial<Record<AdminRefreshTarget, number>>>(
    {}
  );
  const [isLoading, setIsLoading] = useState(false);
  const [magicLinkUserId, setMagicLinkUserId] = useState<string | null>(null);
  const [isSendingAccessEmail, setIsSendingAccessEmail] = useState(false);
  const [userSearch, setUserSearch] = useState('');
  const [userPage, setUserPage] = useState(1);
  const [userHasMore, setUserHasMore] = useState(false);
  const refreshRequestVersion = useRef(0);
  const lastSuccessfulRefresh = useRef<Partial<Record<AdminRefreshTarget, number>>>({});
  const latestUserListNavigation = useRef(0);
  const visibleUserPage = useRef(userPage);
  const sessionAccessToken = useRef<string | undefined>(undefined);

  const userQuery = userSearch.trim().toLowerCase();
  const visibleUsers = userQuery
    ? users.filter(user => `${user.email || ''} ${user.id}`.toLowerCase().includes(userQuery))
    : users;

  const recordRefreshSuccess = useCallback((target: AdminRefreshTarget, version: number) => {
    if (version < (lastSuccessfulRefresh.current[target] ?? 0)) return;
    lastSuccessfulRefresh.current[target] = version;
    setRefreshErrors(current => {
      const failure = current[target];
      if (failure === undefined || failure > version) return current;
      const remaining = { ...current };
      delete remaining[target];
      return remaining;
    });
  }, []);

  const loadUsers = useCallback(
    async (
      page: number,
      {
        version = ++refreshRequestVersion.current,
        navigate = false,
      }: {
        version?: number;
        navigate?: boolean;
      } = {}
    ) => {
      const result = await listAdminUsers(page, USERS_PER_PAGE);
      if (version < latestUserListNavigation.current) return;
      if (
        !navigate &&
        (page !== visibleUserPage.current || version < (lastSuccessfulRefresh.current.users ?? 0))
      ) {
        return;
      }
      if (navigate) {
        latestUserListNavigation.current = version;
        visibleUserPage.current = page;
        setUserPage(page);
      }
      setUsers(result.users);
      setUserHasMore(result.hasMore);
      recordRefreshSuccess('users', version);
    },
    [recordRefreshSuccess]
  );

  const loadModelProfiles = useCallback(
    async (version = ++refreshRequestVersion.current) => {
      const profiles = await getAdminModelProfiles();
      if (version < (lastSuccessfulRefresh.current.profiles ?? 0)) return;
      setModelProfiles(profiles);
      recordRefreshSuccess('profiles', version);
    },
    [recordRefreshSuccess]
  );

  const loadAdminData = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage('');
    try {
      await Promise.all([loadUsers(1, { navigate: true }), loadModelProfiles()]);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : t('Pannello admin non disponibile.')
      );
    } finally {
      setIsLoading(false);
    }
  }, [loadModelProfiles, loadUsers]);

  useEffect(() => {
    queueMicrotask(() => {
      void loadAdminData();
    });
  }, [loadAdminData]);

  useEffect(
    () =>
      subscribeToSupabaseSession(session => {
        if (!session || session.accessToken === sessionAccessToken.current) return;
        sessionAccessToken.current = session.accessToken;
        recordRefreshSuccess('session', ++refreshRequestVersion.current);
      }),
    [recordRefreshSuccess]
  );

  const reportRefreshFailure = (
    target: AdminRefreshTarget,
    diagnostic: string,
    version: number
  ) => {
    console.warn(diagnostic);
    if (version < (lastSuccessfulRefresh.current[target] ?? 0)) return;
    setRefreshErrors(current =>
      (current[target] ?? 0) >= version ? current : { ...current, [target]: version }
    );
  };

  const refreshUserList = (page: number) => {
    const usersVersion = ++refreshRequestVersion.current;
    return loadUsers(page, { version: usersVersion }).catch(() =>
      reportRefreshFailure(
        'users',
        '[Nous][Admin] User list could not be refreshed after a user change.',
        usersVersion
      )
    );
  };

  const refreshUserManagementData = async (includeModelProfiles = false) => {
    const refreshUsers = refreshUserList(userPage);
    if (!includeModelProfiles) {
      await refreshUsers;
      return;
    }
    const profilesVersion = ++refreshRequestVersion.current;
    await Promise.all([
      refreshUsers,
      loadModelProfiles(profilesVersion).catch(() =>
        reportRefreshFailure(
          'profiles',
          '[Nous][Admin] Model profiles could not be refreshed after a user change.',
          profilesVersion
        )
      ),
    ]);
  };

  const createUser = async () => {
    setErrorMessage('');
    try {
      await createAdminUser({
        email,
        password,
        role,
        ...(newUserProfileId ? { modelProfileId: newUserProfileId } : {}),
      });
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : t('Creazione account non riuscita.')
      );
      return;
    }
    setEmail('');
    setPassword('');
    setNewUserProfileId(null);
    setRole('user');
    setUserActionStatus(t('Account creato.'));
    await refreshUserManagementData(Boolean(newUserProfileId));
  };

  const handleCreateUser = (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    void createUser();
  };

  const sendAccessEmail = async () => {
    const destination = accessEmail.trim();
    if (!destination) {
      return;
    }

    setErrorMessage('');
    setInvitedEmail('');
    setUserActionStatus('');
    setIsSendingAccessEmail(true);
    try {
      const delivery = await sendAdminAccessEmail(destination).catch(() => null);
      if (delivery === null) {
        setErrorMessage(t("Invio dell'email di accesso non riuscito."));
        return;
      }
      setAccessEmail('');
      if (delivery !== 'invitation') {
        setUserActionStatus(getAccessEmailStatusMessage(delivery, destination));
        return;
      }
      setInvitedEmail(destination);
      let page: number;
      do {
        page = visibleUserPage.current;
        await refreshUserList(page);
      } while (page !== visibleUserPage.current);
    } finally {
      setIsSendingAccessEmail(false);
    }
  };

  const handleAccessEmailSend = (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    void sendAccessEmail();
  };

  const updateUser = async (user: AdminUser, patch: AdminUserPatch): Promise<boolean> => {
    setErrorMessage('');
    try {
      await updateAdminUser(user.id, patch);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : t('Aggiornamento utente non riuscito.')
      );
      return false;
    }
    return true;
  };

  const handleUserPatch = async (user: AdminUser, patch: AdminUserPatch) => {
    if (!(await updateUser(user, patch))) return;

    const profileChanged = 'modelProfileId' in patch;
    if (profileChanged) {
      const sessionVersion = ++refreshRequestVersion.current;
      try {
        const session = readSupabaseSession();
        if (session?.user?.id === user.id) {
          sessionAccessToken.current = session.accessToken;
          await refreshSupabaseSession();
          recordRefreshSuccess('session', sessionVersion);
        }
      } catch {
        reportRefreshFailure(
          'session',
          '[Nous][Admin] Session could not be refreshed after a profile change.',
          sessionVersion
        );
        return;
      }
    }
    await refreshUserManagementData(profileChanged);
  };

  const handleMagicLinkSend = async (user: AdminUser) => {
    setErrorMessage('');
    setUserActionStatus('');
    setInvitedEmail(current =>
      current.toLowerCase() === user.email?.toLowerCase() ? '' : current
    );
    setMagicLinkUserId(user.id);
    try {
      const delivery = await sendAdminMagicLink(user.id);
      setUserActionStatus(getAccessEmailStatusMessage(delivery, user.email || user.id));
    } catch {
      setErrorMessage(t('Invio magic link non riuscito.'));
    } finally {
      setMagicLinkUserId(null);
    }
  };

  const handlePasswordSave = async (user: AdminUser) => {
    if (passwordEditor?.userId !== user.id) return;

    const nextPassword = passwordEditor.draft.trim();
    if (!nextPassword) {
      setErrorMessage(t('Inserisci una password.'));
      return;
    }

    if (!(await updateUser(user, { password: nextPassword }))) {
      return;
    }
    setPasswordEditor(current => (current === passwordEditor ? null : current));
    setUserActionStatus(t('Password aggiornata.'));
    await refreshUserManagementData();
  };

  const handleUserPageChange = async (nextPage: number) => {
    setIsLoading(true);
    setErrorMessage('');
    try {
      await loadUsers(nextPage, { navigate: true });
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : t('Caricamento utenti non riuscito.')
      );
    } finally {
      setIsLoading(false);
    }
  };

  const alertMessage = [
    errorMessage,
    ...refreshTargets.flatMap(target =>
      refreshErrors[target] ? [t(refreshErrorMessages[target])] : []
    ),
  ]
    .filter(Boolean)
    .join(' ');
  const invitationStatus = invitedEmail
    ? getAccessEmailStatusMessage('invitation', invitedEmail)
    : '';
  const statusMessage = [invitationStatus, userActionStatus].filter(Boolean).join(' ');

  return (
    <main className="min-h-screen bg-[#f8f7f4] px-3 py-4 text-stone-950 sm:px-5 sm:py-6 dark:bg-zinc-950 dark:text-zinc-100">
      <div className="mx-auto max-w-7xl">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-200 pb-5 dark:border-zinc-800">
          <div>
            <a
              href="/"
              className="inline-flex items-center gap-2 text-sm text-stone-600 hover:text-stone-950 dark:text-zinc-400 dark:hover:text-zinc-100"
            >
              <ArrowLeft className="h-4 w-4" />
              {t('Libreria')}
            </a>
            <h1 className="mt-2 font-serif text-3xl sm:text-4xl">{t('Amministrazione')}</h1>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <a
              href="/admin/youtube-lab"
              className="inline-flex items-center gap-2 rounded-full border border-stone-300 bg-white px-4 py-2 text-sm font-semibold transition-colors hover:border-stone-500 dark:border-zinc-700 dark:bg-zinc-900"
            >
              <FlaskConical className="h-4 w-4" />
              YouTube Lab
            </a>
            <button
              type="button"
              onClick={() => void loadAdminData()}
              className="inline-flex items-center gap-2 rounded-full border border-stone-300 bg-white px-4 py-2 text-sm font-semibold transition-colors hover:border-stone-500 dark:border-zinc-700 dark:bg-zinc-900"
            >
              <RefreshCw className={`h-4 w-4 ${isLoading ? 'animate-spin' : ''}`} />
              {t('Aggiorna')}
            </button>
          </div>
        </header>

        {alertMessage ? (
          <p role="alert" className="mt-4 text-sm text-red-600 dark:text-red-300">
            {alertMessage}
          </p>
        ) : null}
        {statusMessage ? (
          <output className="mt-4 block text-sm text-emerald-700 dark:text-emerald-300">
            {statusMessage}
          </output>
        ) : null}

        <nav
          aria-label={t('Sezioni amministrazione')}
          className="mt-5 grid grid-cols-3 gap-1 rounded-2xl border border-stone-200 bg-white p-1 sm:flex sm:w-fit dark:border-zinc-800 dark:bg-zinc-900"
        >
          {(
            [
              ['users', UsersRound, t('Utenti')],
              ['feedback', Flag, t('Segnalazioni')],
              ['configuration', Settings2, t('Configurazione')],
            ] as const
          ).map(([section, Icon, label]) => (
            <button
              key={section}
              type="button"
              aria-current={activeSection === section ? 'page' : undefined}
              onClick={() => setActiveSection(section)}
              className="inline-flex min-w-0 items-center justify-center gap-2 rounded-xl px-3 py-2.5 text-xs font-semibold text-stone-500 transition-colors hover:text-stone-900 aria-[current=page]:bg-stone-950 aria-[current=page]:text-stone-50 sm:min-w-36 sm:text-sm dark:text-zinc-400 dark:hover:text-zinc-100 dark:aria-[current=page]:bg-zinc-100 dark:aria-[current=page]:text-zinc-950"
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span className="truncate">{label}</span>
            </button>
          ))}
        </nav>

        <section className="mt-7">
          {activeSection === 'users' ? (
            <>
              <div>
                <div className="flex flex-wrap items-end justify-between gap-4">
                  <div>
                    <p className="text-xs font-semibold uppercase tracking-[0.16em] text-orange-600 dark:text-orange-400">
                      {t('Accessi e ruoli')}
                    </p>
                    <h2 className="mt-1 flex items-center gap-2 font-serif text-2xl">
                      <ShieldCheck className="h-5 w-5 text-stone-500 dark:text-zinc-400" />
                      {t('Utenti')}
                    </h2>
                  </div>
                  <label className="relative w-full sm:w-72">
                    <span className="sr-only">{t('Cerca utenti')}</span>
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400" />
                    <input
                      type="search"
                      value={userSearch}
                      onChange={event => setUserSearch(event.target.value)}
                      placeholder={t('Cerca in questa pagina per email o ID')}
                      className={`${adminFieldClassName} pl-9`}
                    />
                  </label>
                </div>
                <div className="mt-4 overflow-hidden rounded-2xl border border-stone-200 bg-white dark:border-zinc-700 dark:bg-zinc-900">
                  {visibleUsers.map(user => (
                    <div
                      key={user.id}
                      className="grid gap-3 border-b border-stone-100 p-4 last:border-b-0 sm:grid-cols-[1fr_auto] dark:border-zinc-800"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold">{user.email || user.id}</p>
                        <p className="mt-1 text-xs text-stone-500 dark:text-zinc-400">
                          {t(isDisabledUser(user) ? 'disabilitato' : 'attivo')}
                        </p>
                        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
                          <label className="flex items-center gap-2 text-xs text-stone-500 dark:text-zinc-400">
                            <span>{t('Ruolo')}</span>
                            <select
                              aria-label={t('Ruolo per {userName}', {
                                userName: user.email || user.id,
                              })}
                              value={getUserRole(user)}
                              onChange={event =>
                                void handleUserPatch(user, {
                                  role: event.target.value === 'admin' ? 'admin' : 'user',
                                })
                              }
                              className="rounded-lg border border-stone-300 bg-white px-2 py-1 text-xs font-medium text-stone-700 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
                            >
                              <option value="user">{t('Base')}</option>
                              <option value="admin">Admin</option>
                            </select>
                          </label>
                          <ModelProfileAssignmentSelect
                            label={t('Profilo modelli per {userName}', {
                              userName: user.email || user.id,
                            })}
                            settings={modelProfiles}
                            user={user}
                            onChange={modelProfileId =>
                              void handleUserPatch(user, { modelProfileId })
                            }
                          />
                        </div>
                      </div>
                      <div className="flex flex-wrap items-start gap-1.5 sm:justify-end">
                        <button
                          type="button"
                          aria-label={getUserAccessEmailActionLabel(user, true)}
                          disabled={magicLinkUserId !== null}
                          onClick={() => void handleMagicLinkSend(user)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs font-medium disabled:cursor-wait disabled:opacity-60 dark:border-zinc-600"
                        >
                          <Link2 className="h-3.5 w-3.5" />
                          {magicLinkUserId === user.id
                            ? t('Invio in corso…')
                            : getUserAccessEmailActionLabel(user)}
                        </button>
                        <button
                          type="button"
                          aria-label={t('{action} {userName}', {
                            action: t(isDisabledUser(user) ? 'Abilita' : 'Disabilita'),
                            userName: user.email || user.id,
                          })}
                          onClick={() =>
                            void handleUserPatch(user, { disabled: !isDisabledUser(user) })
                          }
                          className="rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs font-medium dark:border-zinc-600"
                        >
                          {t(isDisabledUser(user) ? 'Abilita' : 'Disabilita')}
                        </button>
                        <button
                          type="button"
                          aria-label={t('Imposta password per {userName}', {
                            userName: user.email || user.id,
                          })}
                          onClick={() =>
                            setPasswordEditor(current =>
                              current?.userId === user.id ? null : { userId: user.id, draft: '' }
                            )
                          }
                          className="inline-flex items-center gap-1.5 rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs font-medium dark:border-zinc-600"
                        >
                          <KeyRound className="h-3.5 w-3.5" />
                          Password
                        </button>
                      </div>
                      {passwordEditor?.userId === user.id ? (
                        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-stone-200 bg-stone-50 p-3 sm:col-span-2 dark:border-zinc-700 dark:bg-zinc-800/50">
                          <input
                            type="password"
                            aria-label={t('Nuova password per {userName}', {
                              userName: user.email || user.id,
                            })}
                            value={passwordEditor.draft}
                            onChange={event =>
                              setPasswordEditor({ userId: user.id, draft: event.target.value })
                            }
                            className={`${adminFieldClassName} min-w-[14rem] flex-1`}
                          />
                          <button
                            type="button"
                            onClick={() => void handlePasswordSave(user)}
                            className="rounded-full bg-stone-950 px-4 py-2 text-xs font-semibold text-white dark:bg-zinc-100 dark:text-zinc-950"
                          >
                            {t('Salva password')}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ))}
                  {visibleUsers.length === 0 ? (
                    <p className="px-4 py-10 text-center text-sm text-stone-500 dark:text-zinc-400">
                      {t('Nessun utente corrisponde alla ricerca.')}
                    </p>
                  ) : null}
                  <nav
                    aria-label={t('Pagine utenti')}
                    className="flex items-center justify-between border-t border-stone-200 px-4 py-3 dark:border-zinc-700"
                  >
                    <button
                      type="button"
                      aria-label={t('Pagina precedente')}
                      disabled={isLoading || userPage <= 1}
                      onClick={() => void handleUserPageChange(userPage - 1)}
                      className="flex h-9 w-9 items-center justify-center rounded-full text-stone-500 hover:bg-stone-100 disabled:opacity-30 dark:hover:bg-zinc-800"
                    >
                      <ChevronLeft className="h-4 w-4" />
                    </button>
                    <span className="text-xs text-stone-500 dark:text-zinc-400">
                      {t('Pagina {currentPage}', { currentPage: userPage })}
                    </span>
                    <button
                      type="button"
                      aria-label={t('Pagina successiva')}
                      disabled={isLoading || !userHasMore}
                      onClick={() => void handleUserPageChange(userPage + 1)}
                      className="flex h-9 w-9 items-center justify-center rounded-full text-stone-500 hover:bg-stone-100 disabled:opacity-30 dark:hover:bg-zinc-800"
                    >
                      <ChevronRight className="h-4 w-4" />
                    </button>
                  </nav>
                </div>
              </div>

              <div className="mt-6 grid gap-4 lg:grid-cols-2">
                <form
                  onSubmit={handleAccessEmailSend}
                  className="rounded-2xl border border-stone-200 bg-white p-5 dark:border-zinc-700 dark:bg-zinc-900"
                >
                  <h2 className="text-sm font-semibold">{t('Invita o invia accesso')}</h2>
                  <p className="mt-2 text-xs leading-5 text-stone-500 dark:text-zinc-400">
                    {t(
                      'Un nuovo indirizzo riceve un link per completare l’account. Un account ancora in attesa riceve di nuovo il completamento; un account completo riceve un link di accesso.'
                    )}
                  </p>
                  <input
                    type="email"
                    aria-label={t('Email per invito o accesso')}
                    placeholder="email"
                    value={accessEmail}
                    onChange={event => setAccessEmail(event.target.value)}
                    className={`${adminFieldClassName} mt-3`}
                    required
                  />
                  <button
                    type="submit"
                    disabled={isSendingAccessEmail}
                    aria-busy={isSendingAccessEmail}
                    className="mt-3 inline-flex items-center justify-center gap-2 rounded-full bg-stone-950 px-4 py-2.5 text-sm font-semibold text-white disabled:cursor-wait disabled:opacity-60 dark:bg-zinc-100 dark:text-zinc-950"
                  >
                    <Link2 className="h-4 w-4" />
                    {t(isSendingAccessEmail ? 'Invio in corso…' : 'Invia email')}
                  </button>
                </form>

                <form
                  onSubmit={handleCreateUser}
                  className="rounded-2xl border border-stone-200 bg-white p-5 dark:border-zinc-700 dark:bg-zinc-900"
                >
                  <h2 className="text-sm font-semibold">{t('Crea account')}</h2>
                  <input
                    type="email"
                    aria-label={t('Email nuovo account')}
                    placeholder="email"
                    value={email}
                    onChange={event => setEmail(event.target.value)}
                    className={`${adminFieldClassName} mt-3`}
                    required
                  />
                  <input
                    type="password"
                    aria-label={t('Password nuovo account')}
                    placeholder="password"
                    value={password}
                    onChange={event => setPassword(event.target.value)}
                    className={`${adminFieldClassName} mt-2`}
                    required
                  />
                  <select
                    aria-label={t('Ruolo nuovo account')}
                    value={role}
                    onChange={event => setRole(event.target.value === 'admin' ? 'admin' : 'user')}
                    className={`${adminFieldClassName} mt-2`}
                  >
                    <option value="user">{t('Base')}</option>
                    <option value="admin">Admin</option>
                  </select>
                  <div className="mt-2">
                    <ModelProfileAssignmentSelect
                      label={t('Profilo modelli nuovo account')}
                      selectedProfileId={newUserProfileId}
                      settings={modelProfiles}
                      onChange={setNewUserProfileId}
                    />
                  </div>
                  <button
                    type="submit"
                    className="mt-3 inline-flex items-center justify-center gap-2 rounded-full bg-stone-950 px-4 py-2.5 text-sm font-semibold text-white dark:bg-zinc-100 dark:text-zinc-950"
                  >
                    <Plus className="h-4 w-4" />
                    {t('Crea')}
                  </button>
                </form>
              </div>
            </>
          ) : null}

          {activeSection === 'feedback' ? <AdminFeedbackPanel /> : null}

          {activeSection === 'configuration' && modelProfiles && (
            <ModelProfileEditor settings={modelProfiles} onSaved={setModelProfiles} />
          )}
        </section>
      </div>
    </main>
  );
}
