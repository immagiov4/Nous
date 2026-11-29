// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { ModelProfilesSchema, PROFILE_TEXT_SLOTS } from '@shared/modelProfiles';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import AdminPanel from '../../../components/admin/AdminPanel.tsx';
import {
  createAdminUser,
  getAdminModelProfileCatalog,
  getAdminModelProfiles,
  listAdminFeedback,
  listAdminUsers,
  loadAdminFeedbackScreenshot,
  loadCourseCoverRegenerationStatus,
  retryAdminFeedback,
  saveAdminModelProfiles,
  sendAdminAccessEmail,
  sendAdminMagicLink,
  updateAdminUser,
} from '../../../services/admin/adminApi.ts';
import {
  readSupabaseSession,
  refreshSupabaseSession,
  subscribeToSupabaseSession,
} from '../../../services/auth/supabaseAuth.ts';

const fetchWithSupabaseAuthMock = vi.hoisted(() => vi.fn());

vi.mock('../../../services/auth/supabaseAuth.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../services/auth/supabaseAuth.ts')>()),
  fetchWithSupabaseAuth: fetchWithSupabaseAuthMock,
  readSupabaseSession: vi.fn(),
  refreshSupabaseSession: vi.fn(),
  subscribeToSupabaseSession: vi.fn(() => () => undefined),
}));

const codexApiMocks = vi.hoisted(() => ({
  cancelCodexDeviceLogin: vi.fn(),
  loadCodexProviderStatus: vi.fn(),
  logoutCodexProvider: vi.fn(),
  startCodexDeviceLogin: vi.fn(),
}));

vi.mock('../../../services/ai/codexAccountApi.ts', () => codexApiMocks);

vi.mock('../../../services/admin/adminApi.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../services/admin/adminApi.ts')>();
  return {
    ...actual,
    createAdminUser: vi.fn(),
    getAdminModelProfiles: vi.fn(),
    getAdminModelProfileCatalog: vi.fn(),
    listAdminFeedback: vi.fn(),
    listAdminUsers: vi.fn(),
    loadCourseCoverRegenerationStatus: vi.fn(),
    loadAdminFeedbackScreenshot: vi.fn(),
    saveAdminModelProfiles: vi.fn(),
    retryAdminFeedback: vi.fn(),
    sendAdminAccessEmail: vi.fn(),
    sendAdminMagicLink: vi.fn(),
    startCourseCoverRegeneration: vi.fn(),
    updateAdminUser: vi.fn(),
  };
});

const openConfiguration = async (user: ReturnType<typeof userEvent.setup>) => {
  await screen.findByText('student@example.com');
  await user.click(screen.getByRole('button', { name: 'Configurazione' }));
};

const codexProfileId = 'e93dbb6a-1aa2-4023-b482-b845fb9808b4';
const openrouterDraft = {
  provider: 'openrouter',
  model: 'openai/gpt-6.1-terra',
  reasoningEffort: 'medium',
};
const codexReview = { provider: 'codex', model: 'gpt-5.6-luna', reasoningEffort: 'high' };
const defaultProfile = {
  id: 'default',
  name: 'Default',
  text: Object.fromEntries(PROFILE_TEXT_SLOTS.map(slot => [slot, openrouterDraft])),
  lesson: {
    draftLesson: openrouterDraft,
    reviewLesson: codexReview,
    learningAids: openrouterDraft,
  },
  studioSelection: openrouterDraft,
  image: { provider: 'openrouter', model: 'google/model-image' },
  embedding: { provider: 'openrouter', model: 'google/model-embedding' },
  tts: { provider: 'openrouter', model: 'google/model-tts' },
  voice: 'Zephyr',
  visualReview: { enabled: true, maxRounds: 1 },
};
const namedProfiles = {
  ...ModelProfilesSchema.parse({
    profiles: [defaultProfile, { ...defaultProfile, id: codexProfileId, name: 'Codex Famiglia' }],
    defaultProfileId: 'default',
  }),
  assignedProfileIds: [codexProfileId],
  updatedAt: '2026-07-11T00:00:00.000Z',
};

const createDeferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(resolvePromise => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
};

describe('AdminPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithSupabaseAuthMock.mockReset();
    codexApiMocks.loadCodexProviderStatus.mockResolvedValue({
      account: null,
      enabled: true,
      models: [],
    });
    vi.mocked(listAdminUsers).mockResolvedValue({
      hasMore: false,
      page: 1,
      pageSize: 8,
      users: [
        {
          id: 'user-1',
          email: 'student@example.com',
          app_metadata: { role: 'user' },
        },
      ],
    });
    vi.mocked(getAdminModelProfiles).mockResolvedValue(namedProfiles);
    vi.mocked(saveAdminModelProfiles).mockImplementation(async next => next);
    vi.mocked(getAdminModelProfileCatalog).mockResolvedValue({
      openrouter: [{ id: openrouterDraft.model, supportsReasoning: true }],
      codex: [
        {
          model: codexReview.model,
          supportedReasoningEfforts: ['low', 'high'],
          supportsFast: true,
        },
      ],
      image: [{ id: 'google/model-image' }],
      embedding: [{ id: 'google/model-embedding' }],
      tts: [{ id: 'google/model-tts' }],
      voices: ['Zephyr', 'Kore'],
    });
    vi.mocked(listAdminFeedback).mockResolvedValue({
      page: 1,
      pageSize: 10,
      reports: [],
      total: 0,
    });
    vi.mocked(loadAdminFeedbackScreenshot).mockResolvedValue(new Blob(['image']));
    vi.mocked(loadCourseCoverRegenerationStatus).mockResolvedValue(null);
    vi.mocked(retryAdminFeedback).mockResolvedValue();
    vi.mocked(updateAdminUser).mockResolvedValue({
      id: 'user-1',
      email: 'student@example.com',
      app_metadata: { role: 'user' },
    });
    vi.mocked(createAdminUser).mockResolvedValue({
      id: 'user-2',
      email: 'new@example.com',
      app_metadata: { ai_provider: 'openrouter', role: 'user' },
    });
    vi.mocked(sendAdminMagicLink).mockResolvedValue('access');
    vi.mocked(sendAdminAccessEmail).mockResolvedValue('access');
  });

  test('assigns a named model profile to a user', async () => {
    const user = userEvent.setup();
    render(<AdminPanel />);
    await user.selectOptions(
      await screen.findByLabelText('Profilo modelli per student@example.com'),
      codexProfileId
    );
    await waitFor(() =>
      expect(updateAdminUser).toHaveBeenCalledWith('user-1', { modelProfileId: codexProfileId })
    );
  });

  test('reports a profile refresh failure after the assignment is saved', async () => {
    const user = userEvent.setup();
    render(<AdminPanel />);
    const profile = await screen.findByLabelText('Profilo modelli per student@example.com');
    vi.mocked(getAdminModelProfiles).mockRejectedValueOnce(new Error('private profile detail'));
    vi.mocked(listAdminUsers).mockResolvedValueOnce({
      hasMore: false,
      page: 1,
      pageSize: 8,
      users: [
        {
          id: 'user-1',
          email: 'student@example.com',
          app_metadata: { modelProfileId: codexProfileId, role: 'user' },
        },
      ],
    });

    await user.selectOptions(profile, codexProfileId);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Caricamento profili modelli non riuscito.'
    );
    expect(profile).toHaveValue(codexProfileId);
    expect(screen.queryByText('private profile detail')).not.toBeInTheDocument();
  });

  test('reports a failed session refresh after a self-assignment without starting more reads', async () => {
    const user = userEvent.setup();
    render(<AdminPanel />);
    const profile = await screen.findByLabelText('Profilo modelli per student@example.com');
    vi.mocked(readSupabaseSession).mockReturnValueOnce({
      accessToken: 'synthetic-token',
      user: { id: 'user-1' },
    });
    vi.mocked(refreshSupabaseSession).mockRejectedValueOnce(new Error('private session detail'));

    await user.selectOptions(profile, codexProfileId);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Aggiornamento sessione non riuscito.'
    );
    expect(screen.queryByText('private session detail')).not.toBeInTheDocument();
    expect(listAdminUsers).toHaveBeenCalledTimes(1);
    expect(getAdminModelProfiles).toHaveBeenCalledTimes(1);
  });

  test('still reports a failed session refresh after the admin data reloads', async () => {
    const user = userEvent.setup();
    const sessionRefresh = createDeferred<void>();
    render(<AdminPanel />);
    const profile = await screen.findByLabelText('Profilo modelli per student@example.com');
    vi.mocked(readSupabaseSession).mockReturnValueOnce({
      accessToken: 'synthetic-token',
      user: { id: 'user-1' },
    });
    vi.mocked(refreshSupabaseSession).mockReturnValueOnce(
      sessionRefresh.promise.then(() => {
        throw new Error('private session detail');
      })
    );
    await user.selectOptions(profile, codexProfileId);
    await user.click(screen.getByRole('button', { name: 'Aggiorna' }));

    await act(async () => sessionRefresh.resolve());

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Aggiornamento sessione non riuscito.'
    );
    expect(listAdminUsers).toHaveBeenCalledTimes(2);

    const notifySessionChange = vi.mocked(subscribeToSupabaseSession).mock.lastCall?.[0];
    expect(notifySessionChange).toBeDefined();
    await act(async () => notifySessionChange?.({ accessToken: 'synthetic-token' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Aggiornamento sessione non riuscito.');
    await act(async () => notifySessionChange?.({ accessToken: 'recovered-token' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('changes review reasoning and Fast independently of the draft', async () => {
    const user = userEvent.setup();
    render(<AdminPanel />);
    await openConfiguration(user);
    await user.selectOptions(
      await screen.findByLabelText('Ragionamento Revisione e verifica'),
      'low'
    );
    await waitFor(() => expect(saveAdminModelProfiles).toHaveBeenCalledTimes(1));
    const fast = await screen.findByRole('button', {
      name: 'Modalità Fast (Codex) Revisione e verifica',
    });
    await waitFor(() => expect(fast).toBeEnabled());
    await user.click(fast);
    await waitFor(() => expect(fast).toHaveAttribute('aria-pressed', 'true'));
    expect(vi.mocked(saveAdminModelProfiles).mock.lastCall?.[0].profiles[0]?.lesson).toEqual({
      draftLesson: openrouterDraft,
      reviewLesson: { ...codexReview, reasoningEffort: 'low', serviceTier: 'fast' },
      learningAids: openrouterDraft,
    });
  });

  test('manages named profiles and protects the default and assigned ones', async () => {
    const user = userEvent.setup();
    render(<AdminPanel />);
    await openConfiguration(user);
    const selector = await screen.findByLabelText('Profilo');
    const remove = screen.getByRole('button', { name: 'Elimina' });
    expect(remove).toBeDisabled();
    await user.selectOptions(selector, codexProfileId);
    expect(remove).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Duplica' }));
    const name = screen.getByLabelText('Nome del profilo');
    await user.type(name, 'Default');
    await user.click(screen.getByRole('button', { name: 'Crea profilo' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Controlla il nome');
    expect(saveAdminModelProfiles).not.toHaveBeenCalled();
    await user.clear(name);
    await user.type(name, 'Sperimentale');
    await user.click(screen.getByRole('button', { name: 'Crea profilo' }));
    const created = await screen.findByRole('option', { name: 'Sperimentale' });
    expect(created).toHaveProperty('selected', true);
    await user.click(screen.getByRole('button', { name: 'Rinomina' }));
    await user.clear(screen.getByLabelText('Nome del profilo'));
    await user.type(screen.getByLabelText('Nome del profilo'), 'Verifica');
    await user.click(screen.getByRole('button', { name: 'Rinomina profilo' }));
    expect(await screen.findByRole('option', { name: 'Verifica' })).toHaveProperty(
      'selected',
      true
    );
    await user.click(remove);
    await user.click(screen.getByRole('button', { name: 'Conferma eliminazione' }));
    await waitFor(() => expect(screen.queryByRole('option', { name: 'Verifica' })).toBeNull());
    expect(selector).toHaveValue('default');
    await user.selectOptions(selector, codexProfileId);
    await user.click(screen.getByRole('button', { name: 'Predefinito' }));
    expect(vi.mocked(saveAdminModelProfiles).mock.lastCall?.[0].defaultProfileId).toBe(
      codexProfileId
    );
  });

  test('requires a model before saving a provider change and exposes only overflowed tabs', async () => {
    const user = userEvent.setup();
    render(<AdminPanel />);
    await openConfiguration(user);
    const tabs = await screen.findByRole('tablist', { name: 'Flussi e connessioni' });
    expect(screen.queryByRole('button', { name: 'Mostra altre schede' })).toBeNull();
    Object.defineProperties(tabs, {
      clientWidth: { value: 320 },
      scrollWidth: { value: 600 },
      scrollBy: { value: vi.fn() },
    });
    fireEvent.scroll(tabs);
    await user.click(screen.getByRole('button', { name: 'Mostra altre schede' }));
    expect(tabs.scrollBy).toHaveBeenCalledWith(
      expect.objectContaining({ left: expect.any(Number) })
    );
    expect(screen.queryByRole('button', { name: 'Mostra le schede precedenti' })).toBeNull();
    await user.selectOptions(screen.getByLabelText('Provider Stesura lezione'), 'codex');
    expect(screen.getByLabelText('Modello Stesura lezione')).toHaveAttribute(
      'aria-invalid',
      'true'
    );
    expect(saveAdminModelProfiles).not.toHaveBeenCalled();
    await user.selectOptions(screen.getByLabelText('Modello Stesura lezione'), 'gpt-5.6-luna');
    await waitFor(() => expect(saveAdminModelProfiles).toHaveBeenCalledTimes(1));
    const lesson = screen.getByRole('tab', { name: 'Generazione lezione' });
    lesson.focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Corso' })).toHaveAttribute('aria-selected', 'true');
  });

  test('sends an invitation for a new address and explains the required password step', async () => {
    const user = userEvent.setup();
    vi.mocked(sendAdminAccessEmail).mockResolvedValue('invitation');
    render(<AdminPanel />);
    await screen.findByText('student@example.com');
    vi.mocked(listAdminUsers).mockResolvedValueOnce({
      hasMore: false,
      page: 1,
      pageSize: 8,
      users: [{ id: 'user-2', email: 'new@example.com', app_metadata: { role: 'user' } }],
    });

    await user.type(await screen.findByLabelText('Email per invito o accesso'), 'new@example.com');
    await user.click(screen.getByRole('button', { name: 'Invia email' }));

    await waitFor(() => expect(sendAdminAccessEmail).toHaveBeenCalledWith('new@example.com'));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Invito inviato a new@example.com. Dovrà scegliere una password prima di entrare.'
    );
    expect(await screen.findByText('new@example.com')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('keeps invitation success visible when the user list cannot refresh', async () => {
    const user = userEvent.setup();
    vi.mocked(sendAdminAccessEmail).mockResolvedValue('invitation');
    render(<AdminPanel />);
    await screen.findByText('student@example.com');
    vi.mocked(listAdminUsers).mockRejectedValueOnce(new Error('private list failure detail'));

    const email = screen.getByLabelText('Email per invito o accesso');
    await user.type(email, 'new@example.com');
    await user.click(screen.getByRole('button', { name: 'Invia email' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Caricamento utenti non riuscito.');
    expect(screen.getByRole('status')).toHaveTextContent('Invito inviato a new@example.com.');
    expect(screen.queryByText('private list failure detail')).not.toBeInTheDocument();
    expect(screen.getByText('student@example.com')).toBeInTheDocument();
    expect(email).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Invia email' })).toBeEnabled();

    await user.click(
      screen.getByRole('button', { name: 'Invia link di accesso a student@example.com' })
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Caricamento utenti non riuscito.');
  });

  test('reports an access email send failure and keeps the address for retry', async () => {
    const user = userEvent.setup();
    vi.mocked(sendAdminAccessEmail).mockRejectedValueOnce(new Error('private send failure detail'));
    render(<AdminPanel />);
    await screen.findByText('student@example.com');

    const email = screen.getByLabelText('Email per invito o accesso');
    await user.type(email, 'new@example.com');
    await user.click(screen.getByRole('button', { name: 'Invia email' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Invio dell'email di accesso non riuscito."
    );
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByText('private send failure detail')).not.toBeInTheDocument();
    expect(email).toHaveValue('new@example.com');
    expect(listAdminUsers).toHaveBeenCalledTimes(1);
  });

  test('reports both the invitation refresh failure and a separate magic-link send failure', async () => {
    const user = userEvent.setup();
    const refresh = createDeferred<void>();
    vi.mocked(sendAdminAccessEmail).mockResolvedValue('invitation');
    vi.mocked(sendAdminMagicLink).mockRejectedValueOnce(new Error('private link failure detail'));
    render(<AdminPanel />);
    await screen.findByText('student@example.com');
    vi.mocked(listAdminUsers).mockReturnValueOnce(
      refresh.promise.then(() => {
        throw new Error('private list failure detail');
      })
    );

    await user.type(screen.getByLabelText('Email per invito o accesso'), 'new@example.com');
    await user.click(screen.getByRole('button', { name: 'Invia email' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Invito inviato a new@example.com.'
    );
    await user.click(
      screen.getByRole('button', { name: 'Invia link di accesso a student@example.com' })
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Invio magic link non riuscito.');

    await act(async () => refresh.resolve());

    expect(screen.getByRole('alert')).toHaveTextContent('Invio magic link non riuscito.');
    expect(screen.getByRole('alert')).toHaveTextContent('Caricamento utenti non riuscito.');
  });

  test('keeps the invitation list warning until a pending manual reload succeeds', async () => {
    const user = userEvent.setup();
    const refresh = createDeferred<void>();
    const reload = createDeferred<Awaited<ReturnType<typeof listAdminUsers>>>();
    vi.mocked(sendAdminAccessEmail).mockResolvedValue('invitation');
    render(<AdminPanel />);
    await screen.findByText('student@example.com');
    vi.mocked(listAdminUsers)
      .mockReturnValueOnce(
        refresh.promise.then(() => {
          throw new Error('private list detail');
        })
      )
      .mockReturnValueOnce(reload.promise);

    await user.type(screen.getByLabelText('Email per invito o accesso'), 'new@example.com');
    await user.click(screen.getByRole('button', { name: 'Invia email' }));
    await user.click(screen.getByRole('button', { name: 'Aggiorna' }));
    await act(async () => refresh.resolve());

    expect(await screen.findByRole('alert')).toHaveTextContent('Caricamento utenti non riuscito.');
    expect(screen.getByRole('status')).toHaveTextContent('Invito inviato a new@example.com.');

    await act(async () =>
      reload.resolve({
        hasMore: false,
        page: 1,
        pageSize: 8,
        users: [{ id: 'user-2', email: 'new@example.com' }],
      })
    );
    expect(screen.getByText('new@example.com')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('reports an invitation refresh failure after an older list request completes', async () => {
    const user = userEvent.setup();
    const olderList = createDeferred<Awaited<ReturnType<typeof listAdminUsers>>>();
    const refresh = createDeferred<void>();
    vi.mocked(sendAdminAccessEmail).mockResolvedValue('invitation');
    render(<AdminPanel />);
    await screen.findByText('student@example.com');
    vi.mocked(listAdminUsers)
      .mockReturnValueOnce(olderList.promise)
      .mockReturnValueOnce(
        refresh.promise.then(() => {
          throw new Error('private list detail');
        })
      );

    await user.click(screen.getByRole('button', { name: 'Aggiorna' }));
    await user.type(screen.getByLabelText('Email per invito o accesso'), 'new@example.com');
    await user.click(screen.getByRole('button', { name: 'Invia email' }));
    await act(async () =>
      olderList.resolve({
        hasMore: false,
        page: 1,
        pageSize: 8,
        users: [{ id: 'user-1', email: 'student@example.com' }],
      })
    );
    await act(async () => refresh.resolve());

    expect(await screen.findByRole('alert')).toHaveTextContent('Caricamento utenti non riuscito.');
    expect(screen.getByRole('status')).toHaveTextContent('Invito inviato a new@example.com.');
  });

  test('keeps the newer user list when an older list response arrives after recovery', async () => {
    const user = userEvent.setup();
    const olderList = createDeferred<Awaited<ReturnType<typeof listAdminUsers>>>();
    vi.mocked(sendAdminAccessEmail).mockResolvedValue('invitation');
    render(<AdminPanel />);
    await screen.findByText('student@example.com');
    vi.mocked(listAdminUsers)
      .mockReturnValueOnce(olderList.promise)
      .mockRejectedValueOnce(new Error('private list detail'))
      .mockResolvedValueOnce({
        hasMore: false,
        page: 1,
        pageSize: 8,
        users: [{ id: 'user-2', email: 'new@example.com' }],
      });

    await user.click(screen.getByRole('button', { name: 'Aggiorna' }));
    await user.type(screen.getByLabelText('Email per invito o accesso'), 'new@example.com');
    await user.click(screen.getByRole('button', { name: 'Invia email' }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Aggiorna' }));
    expect(await screen.findByText('new@example.com')).toBeInTheDocument();
    await act(async () =>
      olderList.resolve({
        hasMore: false,
        page: 1,
        pageSize: 8,
        users: [{ id: 'user-1', email: 'student@example.com' }],
      })
    );

    expect(screen.getByText('new@example.com')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('refreshes the page that becomes visible during the invitation follow-up', async () => {
    const user = userEvent.setup();
    const manualReload = createDeferred<Awaited<ReturnType<typeof listAdminUsers>>>();
    const invitationRefresh = createDeferred<Awaited<ReturnType<typeof listAdminUsers>>>();
    const firstPage = {
      hasMore: true,
      page: 1,
      pageSize: 8,
      users: [{ id: 'user-1', email: 'student@example.com' }],
    };
    const secondPage = {
      hasMore: false,
      page: 2,
      pageSize: 8,
      users: [{ id: 'user-9', email: 'student9@example.com' }],
    };
    vi.mocked(sendAdminAccessEmail).mockResolvedValue('invitation');
    vi.mocked(listAdminUsers)
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(secondPage)
      .mockReturnValueOnce(manualReload.promise)
      .mockReturnValueOnce(invitationRefresh.promise)
      .mockResolvedValueOnce({ ...firstPage, users: [{ id: 'user-2', email: 'new@example.com' }] });
    render(<AdminPanel />);
    await screen.findByText('student@example.com');
    await user.click(screen.getByRole('button', { name: 'Pagina successiva' }));
    await screen.findByText('student9@example.com');
    await user.click(screen.getByRole('button', { name: 'Aggiorna' }));
    await user.type(screen.getByLabelText('Email per invito o accesso'), 'new@example.com');
    await user.click(screen.getByRole('button', { name: 'Invia email' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Invito inviato a new@example.com.'
    );

    await act(async () => manualReload.resolve(firstPage));
    await act(async () => invitationRefresh.resolve(secondPage));

    expect(screen.getByText('new@example.com')).toBeInTheDocument();
    expect(screen.getByText('Pagina 1')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test.each([
    false,
    true,
  ])('reports account creation refresh outcomes (followed by manual reload: %s)', async reload => {
    const user = userEvent.setup();
    render(<AdminPanel />);
    await screen.findByText('student@example.com');
    vi.mocked(listAdminUsers).mockRejectedValueOnce(new Error('private list failure detail'));
    const profilesRefresh = createDeferred<void>();
    vi.mocked(getAdminModelProfiles).mockReturnValueOnce(
      profilesRefresh.promise.then(() => {
        throw new Error('private profile failure detail');
      })
    );

    await user.type(screen.getByLabelText('Email nuovo account'), 'new@example.com');
    await user.type(screen.getByLabelText('Password nuovo account'), 'password-example');
    await user.selectOptions(
      screen.getByLabelText('Profilo modelli nuovo account'),
      codexProfileId
    );
    await user.click(screen.getByRole('button', { name: /^Crea$/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Caricamento utenti non riuscito.');
    expect(screen.getByRole('status')).toHaveTextContent('Account creato.');
    expect(screen.queryByText('private list failure detail')).not.toBeInTheDocument();
    if (reload) {
      await user.click(screen.getByRole('button', { name: 'Aggiorna' }));
    }
    await act(async () => profilesRefresh.resolve());
    if (reload) {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    } else {
      expect(screen.getByRole('alert')).toHaveTextContent('Caricamento utenti non riuscito.');
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Caricamento profili modelli non riuscito.'
      );
    }
  });

  test('lets admins set a user password manually', async () => {
    const user = userEvent.setup();
    render(<AdminPanel />);

    await screen.findByText('student@example.com');
    await user.click(screen.getByRole('button', { name: /password/i }));
    await user.type(screen.getByLabelText('Nuova password per student@example.com'), 'g1ovann1');
    await user.click(screen.getByRole('button', { name: 'Salva password' }));

    expect(updateAdminUser).toHaveBeenCalledWith('user-1', { password: 'g1ovann1' });
  });

  test('keeps the password editor open and does not report success when the update fails', async () => {
    const user = userEvent.setup();
    vi.mocked(updateAdminUser).mockRejectedValue(new Error('Aggiornamento rifiutato.'));
    render(<AdminPanel />);

    await user.click(
      await screen.findByRole('button', { name: 'Imposta password per student@example.com' })
    );
    await user.type(screen.getByLabelText('Nuova password per student@example.com'), 'g1ovann1');
    await user.click(screen.getByRole('button', { name: 'Salva password' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Aggiornamento rifiutato.');
    expect(screen.getByLabelText('Nuova password per student@example.com')).toHaveValue('g1ovann1');
    expect(screen.queryByText('Password aggiornata.')).toBeNull();
  });

  test('closes the password editor after the password changes even if the list refresh fails', async () => {
    const user = userEvent.setup();
    render(<AdminPanel />);
    await user.click(
      await screen.findByRole('button', { name: 'Imposta password per student@example.com' })
    );
    vi.mocked(listAdminUsers).mockRejectedValueOnce(new Error('private list failure detail'));
    await user.type(
      screen.getByLabelText('Nuova password per student@example.com'),
      'password-example'
    );
    await user.click(screen.getByRole('button', { name: 'Salva password' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Caricamento utenti non riuscito.');
    expect(screen.getByRole('status')).toHaveTextContent('Password aggiornata.');
    expect(
      screen.queryByLabelText('Nuova password per student@example.com')
    ).not.toBeInTheDocument();
    expect(screen.queryByText('private list failure detail')).not.toBeInTheDocument();
  });

  test('preserves another password draft while a failed list refresh finishes', async () => {
    const user = userEvent.setup();
    vi.mocked(listAdminUsers).mockResolvedValueOnce({
      hasMore: false,
      page: 1,
      pageSize: 8,
      users: [
        { id: 'user-1', email: 'student@example.com', app_metadata: { role: 'user' } },
        { id: 'user-2', email: 'other@example.com', app_metadata: { role: 'user' } },
      ],
    });
    const refresh = createDeferred<void>();
    render(<AdminPanel />);
    await user.click(
      await screen.findByRole('button', { name: 'Imposta password per student@example.com' })
    );
    vi.mocked(listAdminUsers).mockReturnValueOnce(
      refresh.promise.then(() => {
        throw new Error('private list failure detail');
      })
    );
    await user.type(
      screen.getByLabelText('Nuova password per student@example.com'),
      'password-example'
    );
    await user.click(screen.getByRole('button', { name: 'Salva password' }));
    await user.click(
      screen.getByRole('button', { name: 'Imposta password per other@example.com' })
    );
    await user.type(
      screen.getByLabelText('Nuova password per other@example.com'),
      'unsaved-password'
    );

    await act(async () => refresh.resolve());

    expect(screen.getByRole('status')).toHaveTextContent('Password aggiornata.');
    expect(screen.getByLabelText('Nuova password per other@example.com')).toHaveValue(
      'unsaved-password'
    );
  });

  test('keeps an invitation confirmation when an overlapping password save also succeeds', async () => {
    const user = userEvent.setup();
    const passwordUpdate = createDeferred<Awaited<ReturnType<typeof updateAdminUser>>>();
    vi.mocked(updateAdminUser).mockReturnValueOnce(passwordUpdate.promise);
    vi.mocked(sendAdminAccessEmail).mockResolvedValue('invitation');
    render(<AdminPanel />);
    await user.click(
      await screen.findByRole('button', { name: 'Imposta password per student@example.com' })
    );
    vi.mocked(listAdminUsers)
      .mockRejectedValueOnce(new Error('private list failure detail'))
      .mockRejectedValueOnce(new Error('private list failure detail'));
    await user.type(
      screen.getByLabelText('Nuova password per student@example.com'),
      'password-example'
    );
    await user.click(screen.getByRole('button', { name: 'Salva password' }));
    await user.type(screen.getByLabelText('Email per invito o accesso'), 'new@example.com');
    await user.click(screen.getByRole('button', { name: 'Invia email' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Invito inviato a new@example.com.'
    );

    await act(async () => passwordUpdate.resolve({ id: 'user-1', email: 'student@example.com' }));

    expect(screen.getByRole('status')).toHaveTextContent('Password aggiornata.');
    expect(screen.getByRole('status')).toHaveTextContent('Invito inviato a new@example.com.');
    expect(screen.getByRole('alert')).toHaveTextContent('Caricamento utenti non riuscito.');
  });

  test('keeps an invitation confirmation when a later password save is rejected', async () => {
    const user = userEvent.setup();
    vi.mocked(sendAdminAccessEmail).mockResolvedValue('invitation');
    vi.mocked(updateAdminUser).mockRejectedValueOnce(new Error('Aggiornamento rifiutato.'));
    render(<AdminPanel />);
    await screen.findByText('student@example.com');
    await user.type(screen.getByLabelText('Email per invito o accesso'), 'new@example.com');
    await user.click(screen.getByRole('button', { name: 'Invia email' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Invito inviato a new@example.com.'
    );

    await user.click(
      screen.getByRole('button', { name: 'Imposta password per student@example.com' })
    );
    await user.type(
      screen.getByLabelText('Nuova password per student@example.com'),
      'password-example'
    );
    await user.click(screen.getByRole('button', { name: 'Salva password' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Aggiornamento rifiutato.');
    expect(screen.getByRole('status')).toHaveTextContent('Invito inviato a new@example.com.');
  });

  test('shows the magic-link destination and prevents duplicate sends while pending', async () => {
    const user = userEvent.setup();
    const sendRequest = createDeferred<'access'>();
    vi.mocked(sendAdminMagicLink).mockReturnValue(sendRequest.promise);
    render(<AdminPanel />);

    const button = await screen.findByRole('button', {
      name: 'Invia link di accesso a student@example.com',
    });
    await user.click(button);

    expect(sendAdminMagicLink).toHaveBeenCalledWith('user-1');
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent('Invio in corso…');

    await act(async () => sendRequest.resolve('access'));
    expect(screen.getByRole('status')).toHaveTextContent(
      'Link di accesso inviato a student@example.com. La password esistente non è stata modificata.'
    );
    expect(button).toBeEnabled();
  });

  test('labels and reports setup delivery truthfully for a pending invited user', async () => {
    const user = userEvent.setup();
    vi.mocked(listAdminUsers).mockResolvedValue({
      hasMore: false,
      page: 1,
      pageSize: 8,
      users: [
        {
          id: 'pending-user',
          email: 'pending@example.com',
          app_metadata: { password_setup_required: true, role: 'user' },
        },
      ],
    });
    vi.mocked(sendAdminMagicLink).mockResolvedValue('setup');
    render(<AdminPanel />);

    await user.click(
      await screen.findByRole('button', {
        name: 'Invia link per completare l’account a pending@example.com',
      })
    );

    expect(await screen.findByRole('status')).toHaveTextContent(
      'Link per completare l’account inviato a pending@example.com. Dovrà scegliere una password prima di entrare.'
    );
  });

  test('shows a stable error when magic-link delivery fails', async () => {
    const user = userEvent.setup();
    vi.mocked(sendAdminMagicLink).mockRejectedValue(new Error('provider detail'));
    render(<AdminPanel />);

    await user.click(
      await screen.findByRole('button', {
        name: 'Invia link di accesso a student@example.com',
      })
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('Invio magic link non riuscito.');
    expect(screen.queryByText('provider detail')).not.toBeInTheDocument();
  });

  test('replaces an earlier access-link confirmation when a resend to the same user fails', async () => {
    const user = userEvent.setup();
    vi.mocked(sendAdminMagicLink).mockRejectedValueOnce(new Error('provider detail'));
    render(<AdminPanel />);
    await screen.findByText('student@example.com');
    await user.type(screen.getByLabelText('Email per invito o accesso'), 'student@example.com');
    await user.click(screen.getByRole('button', { name: 'Invia email' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Link di accesso inviato a student@example.com.'
    );

    await user.click(
      screen.getByRole('button', { name: 'Invia link di accesso a student@example.com' })
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('Invio magic link non riuscito.');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  test('replaces an invitation confirmation when a setup-link resend to its recipient fails', async () => {
    const user = userEvent.setup();
    vi.mocked(sendAdminAccessEmail).mockResolvedValue('invitation');
    vi.mocked(sendAdminMagicLink).mockRejectedValueOnce(new Error('provider detail'));
    render(<AdminPanel />);
    await screen.findByText('student@example.com');
    vi.mocked(listAdminUsers).mockResolvedValueOnce({
      hasMore: false,
      page: 1,
      pageSize: 8,
      users: [
        { id: 'user-2', email: 'new@example.com', app_metadata: { password_setup_required: true } },
      ],
    });

    await user.type(screen.getByLabelText('Email per invito o accesso'), 'NEW@example.com');
    await user.click(screen.getByRole('button', { name: 'Invia email' }));
    await user.click(
      await screen.findByRole('button', {
        name: 'Invia link per completare l’account a new@example.com',
      })
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('Invio magic link non riuscito.');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  test('paginates users without hiding their management actions', async () => {
    const user = userEvent.setup();
    vi.mocked(listAdminUsers)
      .mockResolvedValueOnce({
        hasMore: true,
        page: 1,
        pageSize: 8,
        users: Array.from({ length: 8 }, (_, index) => ({
          id: `user-${index + 1}`,
          email: `student${index + 1}@example.com`,
          app_metadata: { role: 'user' },
        })),
      })
      .mockResolvedValueOnce({
        hasMore: false,
        page: 2,
        pageSize: 8,
        users: [
          {
            id: 'user-9',
            email: 'student9@example.com',
            app_metadata: { role: 'user' },
          },
        ],
      });
    render(<AdminPanel />);

    expect(await screen.findByText('student1@example.com')).toBeInTheDocument();
    expect(screen.queryByText('student9@example.com')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Pagina successiva' }));

    expect(await screen.findByText('student9@example.com')).toBeInTheDocument();
    expect(listAdminUsers).toHaveBeenLastCalledWith(2, 8);
    expect(screen.getByRole('button', { name: /Invia link di accesso a student9/ })).toBeEnabled();
  });

  test('keeps a requested page change when a role-update refresh finishes first', async () => {
    const user = userEvent.setup();
    const nextPage = createDeferred<Awaited<ReturnType<typeof listAdminUsers>>>();
    vi.mocked(listAdminUsers).mockResolvedValueOnce({
      hasMore: true,
      page: 1,
      pageSize: 8,
      users: [{ id: 'user-1', email: 'student@example.com' }],
    });
    render(<AdminPanel />);
    await screen.findByText('student@example.com');
    vi.mocked(listAdminUsers).mockReturnValueOnce(nextPage.promise);

    await user.click(screen.getByRole('button', { name: 'Pagina successiva' }));
    await user.selectOptions(screen.getByLabelText('Ruolo per student@example.com'), 'admin');
    await waitFor(() => expect(listAdminUsers).toHaveBeenLastCalledWith(1, 8));
    await act(async () =>
      nextPage.resolve({
        hasMore: false,
        page: 2,
        pageSize: 8,
        users: [{ id: 'user-9', email: 'student9@example.com' }],
      })
    );

    expect(screen.getByText('student9@example.com')).toBeInTheDocument();
    expect(screen.getByText('Pagina 2')).toBeInTheDocument();
  });

  test('shows a successful invitation refresh even when switching pages fails', async () => {
    const user = userEvent.setup();
    const refreshedUsers = createDeferred<Awaited<ReturnType<typeof listAdminUsers>>>();
    vi.mocked(sendAdminAccessEmail).mockResolvedValue('invitation');
    vi.mocked(listAdminUsers).mockResolvedValueOnce({
      hasMore: true,
      page: 1,
      pageSize: 8,
      users: [{ id: 'user-1', email: 'student@example.com' }],
    });
    render(<AdminPanel />);
    await screen.findByText('student@example.com');
    vi.mocked(listAdminUsers)
      .mockReturnValueOnce(refreshedUsers.promise)
      .mockRejectedValueOnce(new Error('Pagina non disponibile.'));

    await user.type(screen.getByLabelText('Email per invito o accesso'), 'new@example.com');
    await user.click(screen.getByRole('button', { name: 'Invia email' }));
    await user.click(screen.getByRole('button', { name: 'Pagina successiva' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Pagina non disponibile.');
    await act(async () =>
      refreshedUsers.resolve({
        hasMore: true,
        page: 1,
        pageSize: 8,
        users: [{ id: 'user-2', email: 'new@example.com' }],
      })
    );

    expect(screen.getByText('new@example.com')).toBeInTheDocument();
    expect(screen.getByText('Pagina 1')).toBeInTheDocument();
  });

  test('keeps the visible page when a mutation started from another page finishes later', async () => {
    const user = userEvent.setup();
    const roleUpdate = createDeferred<Awaited<ReturnType<typeof updateAdminUser>>>();
    const invitedPage = createDeferred<Awaited<ReturnType<typeof listAdminUsers>>>();
    vi.mocked(updateAdminUser).mockReturnValueOnce(roleUpdate.promise);
    vi.mocked(sendAdminAccessEmail).mockResolvedValue('invitation');
    vi.mocked(listAdminUsers)
      .mockResolvedValueOnce({
        hasMore: true,
        page: 1,
        pageSize: 8,
        users: [{ id: 'user-1', email: 'student@example.com' }],
      })
      .mockResolvedValueOnce({
        hasMore: false,
        page: 2,
        pageSize: 8,
        users: [{ id: 'user-9', email: 'student9@example.com' }],
      });
    render(<AdminPanel />);
    await screen.findByText('student@example.com');
    await user.selectOptions(screen.getByLabelText('Ruolo per student@example.com'), 'admin');
    await user.click(screen.getByRole('button', { name: 'Pagina successiva' }));
    await screen.findByText('student9@example.com');
    vi.mocked(listAdminUsers).mockReturnValueOnce(invitedPage.promise);
    await user.type(screen.getByLabelText('Email per invito o accesso'), 'new@example.com');
    await user.click(screen.getByRole('button', { name: 'Invia email' }));

    await act(async () => roleUpdate.resolve({ id: 'user-1', email: 'student@example.com' }));
    await act(async () =>
      invitedPage.resolve({
        hasMore: false,
        page: 2,
        pageSize: 8,
        users: [{ id: 'user-10', email: 'new@example.com' }],
      })
    );

    expect(screen.getByText('new@example.com')).toBeInTheDocument();
    expect(screen.getByText('Pagina 2')).toBeInTheDocument();
  });

  test('shows feedback diagnostics and retries failed GitHub delivery', async () => {
    const user = userEvent.setup();
    vi.mocked(listAdminFeedback).mockResolvedValue({
      page: 1,
      pageSize: 10,
      total: 1,
      reports: [
        {
          attemptCount: 2,
          category: 'bug',
          createdAt: '2026-07-16T10:00:00.000Z',
          description: 'La lezione si blocca dopo il salvataggio.',
          diagnostics: {
            consoleEntries: [
              { level: 'error', message: '[Nous] save failed', timestamp: '2026-07-16T10:00:00Z' },
            ],
            pageUrl: 'https://nous.test/course/123',
            productContext: {
              breadcrumbs: [
                {
                  operation: 'opened-section',
                  projectId: 'project-12345678',
                  sectionId: 'section-12345678',
                  surface: 'reader',
                  timestamp: '2026-07-16T10:00:00Z',
                },
              ],
              project: { id: 'project-12345678', revision: 7 },
              section: { id: 'section-12345678' },
              surface: 'reader',
              workflow: {
                operation: 'load-section',
                runId: 'workflow-12345678',
                status: 'failed',
              },
            },
            requestId: 'request-123',
          },
          githubLabels: [],
          hasScreenshot: false,
          id: 'feedback-1',
          reporterEmail: 'student@example.com',
          source: 'app',
          status: 'failed',
          updatedAt: '2026-07-16T10:05:00.000Z',
        },
      ],
    });
    render(<AdminPanel />);
    await screen.findByText('student@example.com');

    await user.click(screen.getByRole('button', { name: 'Segnalazioni' }));
    expect(
      (await screen.findAllByText('La lezione si blocca dopo il salvataggio.')).length
    ).toBeGreaterThan(0);
    expect(screen.getByText('request-123')).toBeInTheDocument();
    expect(screen.getByText('Contesto prodotto')).toBeInTheDocument();
    expect(screen.getAllByText(/project-12345678/).length).toBeGreaterThan(0);
    expect(screen.getByText(/project-12345678 · Revisione 7/)).toBeInTheDocument();
    expect(screen.getByText(/workflow-12345678/)).toHaveTextContent('Caricamento lezione');
    await user.click(screen.getByText(/Log della console/));
    expect(screen.getByText(/save failed/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Riprova pubblicazione' }));

    await waitFor(() => expect(retryAdminFeedback).toHaveBeenCalledWith('feedback-1'));
    expect(await screen.findByRole('status')).toHaveTextContent('Segnalazione rimessa in coda.');
  });

  test('shows a stable screenshot error instead of an endless placeholder', async () => {
    const user = userEvent.setup();
    vi.mocked(loadAdminFeedbackScreenshot).mockRejectedValue(new Error('private storage detail'));
    vi.mocked(listAdminFeedback).mockResolvedValue({
      page: 1,
      pageSize: 10,
      total: 1,
      reports: [
        {
          attemptCount: 0,
          category: 'bug',
          createdAt: '2026-07-16T10:00:00.000Z',
          description: 'La pagina si rompe.',
          diagnostics: {},
          githubLabels: [],
          hasScreenshot: true,
          id: 'feedback-with-screenshot',
          source: 'app',
          status: 'pending',
          updatedAt: '2026-07-16T10:00:00.000Z',
        },
      ],
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    render(<AdminPanel />);

    await user.click(await screen.findByRole('button', { name: 'Segnalazioni' }));

    expect(await screen.findByText('Screenshot non disponibile.')).toBeInTheDocument();
    expect(screen.queryByText('private storage detail')).toBeNull();
  });

  test('keeps the selected profile visible in the new-account picker and edits course, media, chat, and visual review nodes', async () => {
    const user = userEvent.setup();
    render(<AdminPanel />);

    const newAccountProfile = await screen.findByLabelText('Profilo modelli nuovo account');
    await user.selectOptions(newAccountProfile, codexProfileId);
    expect(newAccountProfile).toHaveValue(codexProfileId);

    await user.click(screen.getByRole('button', { name: 'Configurazione' }));
    const reviewCheckbox = await screen.findByRole('checkbox', {
      name: 'Revisione visiva artefatti',
    });
    await user.click(reviewCheckbox);
    expect(saveAdminModelProfiles).toHaveBeenCalled();

    await user.click(screen.getByRole('tab', { name: 'Corso' }));
    expect(
      await screen.findByRole('article', { name: 'Pianificazione corso' })
    ).toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'Progressi' })).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Chat & Valutazione' }));
    expect(await screen.findByRole('article', { name: 'Chat contestuale' })).toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'Valutazione' })).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Playback & Media' }));
    expect(await screen.findByRole('article', { name: 'Scelta studio' })).toBeInTheDocument();
    const voiceSelect = screen.getByLabelText('Modello Voce');
    await user.selectOptions(voiceSelect, 'Kore');
    expect(saveAdminModelProfiles).toHaveBeenLastCalledWith(
      expect.objectContaining({
        profiles: expect.arrayContaining([expect.objectContaining({ voice: 'Kore' })]),
      })
    );
  });
});
