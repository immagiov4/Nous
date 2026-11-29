// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  clearSupabaseSession,
  completeSupabasePasswordSetup,
  consumeSupabaseAuthCallbackFromUrl,
  fetchWithSupabaseAuth,
  getFrontendAuthMode,
  getSupabaseAuthHeaders,
  getValidSupabaseSession,
  loadSupabaseAccount,
  mergeSupabaseAuthHeaders,
  readSupabaseAuthCallbackFromUrl,
  readSupabaseSession,
  refreshSupabaseSession,
  requestSupabaseEmailChange,
  resolveBrowserReachableSupabaseUrl,
  SupabaseAccountSessionChangedError,
  saveSupabaseSession,
  scheduleSupabaseSessionRefresh,
  sendMagicLink,
  sendPasswordRecovery,
  signInWithPassword,
  signOutSupabase,
  subscribeToSupabaseSession,
  updateSupabasePassword,
} from '../../../services/auth/supabaseAuth.ts';
import { TransientRequestError } from '../../../services/core/errorMessage.ts';
import { createDeferred } from '../../helpers/deferred.ts';

const createAccessToken = ({
  passwordSetupRequired = false,
  sessionId,
  issuedAt,
  userId = 'user-123',
}: {
  passwordSetupRequired?: boolean;
  sessionId?: string;
  issuedAt?: number;
  userId?: string;
} = {}): string => {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll(/\+/g, '-').replaceAll(/\//g, '_').replaceAll(/=/g, '');
  return `${encode({ alg: 'none' })}.${encode({
    sub: userId,
    session_id: sessionId,
    iat: issuedAt,
    email: `${userId}@example.com`,
    app_metadata: {
      provider: 'email',
      providers: ['email'],
      ...(passwordSetupRequired ? { password_setup_required: true } : {}),
    },
  })}.signature`;
};

describe('Supabase auth session storage', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    globalThis.history.replaceState({}, '', '/');
    clearSupabaseSession();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('VITE_SUPABASE_URL', 'https://supabase.test');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key');
  });

  test('persists access tokens and exposes backend Authorization headers', () => {
    saveSupabaseSession({
      accessToken: 'access-token-123',
      user: {
        id: 'user-123',
        email: 'student@example.com',
      },
    });

    expect(readSupabaseSession()).toMatchObject({
      accessToken: 'access-token-123',
      user: {
        id: 'user-123',
      },
    });
    expect(getSupabaseAuthHeaders()).toEqual({
      Authorization: 'Bearer access-token-123',
    });
    expect(mergeSupabaseAuthHeaders({ 'X-Existing-Header': 'kept' })).toEqual({
      Authorization: 'Bearer access-token-123',
      'x-existing-header': 'kept',
    });
  });

  test('derives the pending setup marker from the access token on every read', () => {
    const accessToken = createAccessToken({ passwordSetupRequired: true, userId: 'pending-user' });
    saveSupabaseSession({
      accessToken,
      user: { id: 'pending-user', passwordSetupRequired: false },
    });

    expect(readSupabaseSession()?.user).toMatchObject({
      id: 'pending-user',
      passwordSetupRequired: true,
    });
  });

  test('loads only account data used by the product into the current session', async () => {
    saveSupabaseSession({ accessToken: 'access-token', user: { id: 'user-123' } });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        id: 'user-123',
        email: 'student@example.com',
        identities: [{ provider: 'email' }],
        user_metadata: {
          avatar_url: 'https://images.example/avatar.png',
          display_name: 'Ada',
        },
      }),
    });

    const account = await loadSupabaseAccount();

    expect(account).toEqual({
      email: 'student@example.com',
      id: 'user-123',
      providers: ['email'],
    });
    expect(readSupabaseSession()?.user).toEqual(account);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://supabase.test/auth/v1/user',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer access-token' }),
        method: 'GET',
      })
    );
  });

  test('uses an authenticated Supabase update for verified email changes', async () => {
    saveSupabaseSession({
      accessToken: 'access-token',
      user: { email: 'old@example.com', id: 'user-123', providers: ['email'] },
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        id: 'user-123',
        email: 'old@example.com',
        identities: [{ provider: 'email' }],
        user_metadata: { full_name: 'Ada' },
      }),
    });
    await requestSupabaseEmailChange('new@example.com');

    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({
      email: 'new@example.com',
    });
    expect(fetchMock.mock.calls.map(call => call[1]?.method)).toEqual(['PUT']);
    expect(readSupabaseSession()?.user).toMatchObject({ id: 'user-123', name: 'Ada' });
  });

  test.each([
    { method: 'GET', request: loadSupabaseAccount },
    { method: 'PUT', request: () => requestSupabaseEmailChange('updated@example.com') },
  ])('keeps a newer session when an older account $method body arrives', async ({
    method,
    request,
  }) => {
    saveSupabaseSession({ accessToken: 'old-token', user: { id: 'old-user' } });
    const body = createDeferred<{ id: string }>();
    const parsing = createDeferred<void>();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => {
        parsing.resolve();
        return body.promise;
      },
    });

    const account = request();
    await parsing.promise;
    const newerSession = { accessToken: 'new-token', user: { id: 'new-user' } };
    saveSupabaseSession(newerSession);
    body.resolve({ id: 'old-user' });

    await expect(account).rejects.toThrow('Account update failed.');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://supabase.test/auth/v1/user',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer old-token' }),
        method,
      })
    );
    expect(readSupabaseSession()).toEqual(newerSession);
  });

  test.each([
    true,
    false,
  ])('clears only the session that received the account 401 (switched: %s)', async switched => {
    saveSupabaseSession({ accessToken: 'old-token', user: { id: 'old-user' } });
    const response = createDeferred<Response>();
    const sent = createDeferred<void>();
    fetchMock.mockImplementationOnce(() => {
      sent.resolve();
      return response.promise;
    });

    const account = loadSupabaseAccount();
    await sent.promise;
    const newerSession = { accessToken: 'new-token', user: { id: 'new-user' } };
    if (switched) saveSupabaseSession(newerSession);
    response.resolve(new Response(null, { status: 401 }));

    await expect(account).rejects.toThrow('Account update failed.');
    expect(readSupabaseSession()).toEqual(switched ? newerSession : null);
  });

  test.each([
    true,
    false,
  ])('classifies stale account transport failure as session change (switched: %s)', async switched => {
    saveSupabaseSession({ accessToken: 'old-token', user: { id: 'old-user' } });
    const response = createDeferred<Response>();
    const sent = createDeferred<void>();
    fetchMock.mockImplementationOnce(() => {
      sent.resolve();
      return response.promise;
    });

    const account = loadSupabaseAccount();
    await sent.promise;
    const newerSession = { accessToken: 'new-token', user: { id: 'new-user' } };
    if (switched) saveSupabaseSession(newerSession);
    const transportError = new TypeError('network down');
    response.reject(transportError);

    if (switched) {
      await expect(account).rejects.toBeInstanceOf(SupabaseAccountSessionChangedError);
      expect(readSupabaseSession()).toEqual(newerSession);
    } else {
      await expect(account).rejects.toBe(transportError);
    }
  });

  test.each([
    204, 401, 500,
  ])('keeps a newer session when an older logout returns %s', async status => {
    saveSupabaseSession({ accessToken: 'old-token', user: { id: 'old-user' } });
    const response = createDeferred<Response>();
    fetchMock.mockReturnValueOnce(response.promise);

    const logout = signOutSupabase();
    const newerSession = { accessToken: 'new-token', user: { id: 'new-user' } };
    saveSupabaseSession(newerSession);
    response.resolve(new Response(null, { status }));

    await expect(logout).resolves.toBeUndefined();
    expect(readSupabaseSession()).toEqual(newerSession);
  });

  test.each([
    true,
    false,
  ])('ignores stale logout transport rejection while preserving active logout failure (switched: %s)', async switched => {
    const initialSession = { accessToken: 'old-token', user: { id: 'old-user' } };
    saveSupabaseSession(initialSession);
    const response = createDeferred<Response>();
    fetchMock.mockReturnValueOnce(response.promise);

    const logout = signOutSupabase();
    const newerSession = { accessToken: 'new-token', user: { id: 'new-user' } };
    if (switched) saveSupabaseSession(newerSession);
    const transportError = new TypeError('logout offline');
    response.reject(transportError);

    if (switched) {
      await expect(logout).resolves.toBeUndefined();
      expect(readSupabaseSession()).toEqual(newerSession);
    } else {
      await expect(logout).rejects.toBe(transportError);
      expect(readSupabaseSession()).toEqual(initialSession);
    }
  });

  test('signs out the active session even if its credentials rotate during logout', async () => {
    saveSupabaseSession({ accessToken: 'old-token', refreshToken: 'old-refresh-token' });
    const response = createDeferred<Response>();
    fetchMock
      .mockReturnValueOnce(response.promise)
      .mockResolvedValueOnce(
        Response.json({ access_token: 'rotated-token', refresh_token: 'rotated-refresh-token' })
      );

    const logout = signOutSupabase();
    await refreshSupabaseSession();
    expect(readSupabaseSession()?.accessToken).toBe('rotated-token');
    response.resolve(new Response(null, { status: 204 }));

    await logout;
    expect(readSupabaseSession()).toBeNull();
  });

  const originalSessionId = '7e041a53-6cc9-4553-9c1e-95c4108b2ab7';
  test.each([
    { sameSession: true, sessionId: originalSessionId },
    { sameSession: false, sessionId: '7bfda27a-9658-450c-8e10-8fca3e82a69d' },
  ])('signs out only its Supabase session after a storage update (same session: $sameSession)', async ({
    sameSession,
    sessionId,
  }) => {
    saveSupabaseSession({
      accessToken: createAccessToken({ sessionId: originalSessionId, issuedAt: 1 }),
    });
    const response = createDeferred<Response>();
    fetchMock.mockReturnValueOnce(response.promise);

    const logout = signOutSupabase();
    const accessToken = createAccessToken({ sessionId, issuedAt: 2 });
    globalThis.localStorage.setItem('nousSupabaseSession', JSON.stringify({ accessToken }));
    response.resolve(new Response(null, { status: 204 }));

    await logout;
    expect(readSupabaseSession()?.accessToken ?? null).toBe(sameSession ? null : accessToken);
  });

  test('sends an account update with current credentials when refresh finishes before dispatch', async () => {
    saveSupabaseSession({ accessToken: 'old-token', refreshToken: 'old-refresh-token' });
    const body = createDeferred<{ access_token: string }>();
    const parsing = createDeferred();
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: () => {
          parsing.resolve();
          return body.promise;
        },
      })
      .mockResolvedValueOnce(Response.json({ id: 'user-123' }));

    const refresh = refreshSupabaseSession();
    await parsing.promise;
    body.resolve({ access_token: 'rotated-token' });
    const update = requestSupabaseEmailChange('updated@example.com');

    await expect(update).resolves.toMatchObject({ id: 'user-123' });
    await refresh;
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://supabase.test/auth/v1/user',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer rotated-token' }),
        method: 'PUT',
      })
    );
  });

  test('does not dispatch an account update after its unrefreshable bearer expires', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    saveSupabaseSession({
      accessToken: 'expiring-token',
      expiresAt: Math.floor(start / 1000) + 60,
      user: { id: 'user-123' },
    });
    fetchMock.mockResolvedValueOnce(Response.json({ id: 'user-123' }));

    try {
      const update = requestSupabaseEmailChange('updated@example.com');
      clock.mockReturnValue(start + 31_000);

      await expect(update).rejects.toThrow();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(readSupabaseSession()).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  test('does not send a pending account update with a replacement session after refresh', async () => {
    saveSupabaseSession({
      accessToken: 'expired-token',
      expiresAt: Math.floor(Date.now() / 1000) - 60,
      refreshToken: 'old-refresh-token',
    });
    const refresh = createDeferred<Response>();
    fetchMock
      .mockReturnValueOnce(refresh.promise)
      .mockResolvedValueOnce(Response.json({ id: 'new-user' }));

    const update = requestSupabaseEmailChange('updated@example.com');
    const newerSession = { accessToken: 'new-token', user: { id: 'new-user' } };
    // A storage write from another tab does not run this module's session setter.
    globalThis.localStorage.setItem('nousSupabaseSession', JSON.stringify(newerSession));
    refresh.resolve(Response.json({ access_token: 'refreshed-old-token' }));

    await expect(update).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readSupabaseSession()).toEqual(newerSession);
  });

  test('revokes the current Supabase session before clearing local credentials', async () => {
    saveSupabaseSession({ accessToken: 'access-token', user: { id: 'user-123' } });
    fetchMock.mockResolvedValueOnce({ ok: true, status: 204 });

    await signOutSupabase();

    expect(fetchMock).toHaveBeenCalledWith(
      'https://supabase.test/auth/v1/logout?scope=local',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer access-token' }),
        method: 'POST',
      })
    );
    expect(readSupabaseSession()).toBeNull();
  });

  test('uses the device-visible host for a loopback Supabase URL', () => {
    expect(
      resolveBrowserReachableSupabaseUrl('http://127.0.0.1:54321', {
        hostname: '192.168.1.126',
      })
    ).toBe('http://192.168.1.126:54321');
    expect(
      resolveBrowserReachableSupabaseUrl('https://cloud.supabase.co', {
        hostname: '192.168.1.126',
      })
    ).toBe('https://cloud.supabase.co');
  });

  test('uses runtime deployment config for Supabase sign-in', async () => {
    vi.stubGlobal('__NOUS_RUNTIME_CONFIG__', {
      authMode: 'supabase',
      supabaseAnonKey: 'runtime-key',
      supabaseUrl: 'https://runtime.supabase.test',
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'runtime-access-token', user: { id: 'runtime-user' } }),
    });

    expect(getFrontendAuthMode()).toBe('supabase');
    await signInWithPassword({ email: 'student@example.com', password: 'password' });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://runtime.supabase.test/auth/v1/token?grant_type=password',
      expect.objectContaining({ headers: expect.objectContaining({ apikey: 'runtime-key' }) })
    );
  });

  test('password sign-in leaves the public landing for the app root', async () => {
    globalThis.history.replaceState({}, '', '/landing');
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: createAccessToken(), user: { id: 'user-123' } }),
    });

    await signInWithPassword({ email: 'student@example.com', password: 'password' });

    expect(globalThis.location.pathname).toBe('/');
  });

  test('falls back to memory when the runtime exposes incomplete localStorage', () => {
    vi.stubGlobal('localStorage', {});

    saveSupabaseSession({
      accessToken: 'memory-access-token',
      user: { id: 'memory-user' },
    });

    expect(readSupabaseSession()).toMatchObject({ accessToken: 'memory-access-token' });
    expect(getSupabaseAuthHeaders()).toEqual({ Authorization: 'Bearer memory-access-token' });
  });

  test('drops expired sessions without refresh credentials', async () => {
    saveSupabaseSession({
      accessToken: 'expired-token',
      expiresAt: Math.floor(Date.now() / 1000) - 60,
    });

    expect(await getValidSupabaseSession()).toBeNull();
    expect(readSupabaseSession()).toBeNull();
    expect(getSupabaseAuthHeaders()).toEqual({});
  });

  test('refreshes an expired session and persists rotated credentials', async () => {
    saveSupabaseSession({
      accessToken: 'expired-token',
      expiresAt: Math.floor(Date.now() / 1000) - 60,
      refreshToken: 'refresh-token-old',
      user: { id: 'user-123', email: 'student@example.com' },
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        access_token: 'access-token-new',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        refresh_token: 'refresh-token-new',
        user: { id: 'user-123', email: 'student@example.com' },
      }),
    });

    const session = await getValidSupabaseSession();

    expect(session).toMatchObject({
      accessToken: 'access-token-new',
      refreshToken: 'refresh-token-new',
    });
    expect(readSupabaseSession()).toMatchObject({
      accessToken: 'access-token-new',
      refreshToken: 'refresh-token-new',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://supabase.test/auth/v1/token?grant_type=refresh_token',
      expect.objectContaining({
        body: JSON.stringify({ refresh_token: 'refresh-token-old' }),
      })
    );
  });

  test('coalesces concurrent session refreshes into one request', async () => {
    saveSupabaseSession({
      accessToken: 'expired-token',
      expiresAt: Math.floor(Date.now() / 1000) - 60,
      refreshToken: 'refresh-token',
    });
    let releaseRefresh: ((response: unknown) => void) | undefined;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseRefresh = resolve;
        })
    );

    const sessionsPromise = Promise.all([
      getValidSupabaseSession(),
      getValidSupabaseSession(),
      getValidSupabaseSession(),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    releaseRefresh?.({
      ok: true,
      json: async () => ({
        access_token: 'access-token-new',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        refresh_token: 'refresh-token-new',
      }),
    });
    const sessions = await sessionsPromise;

    expect(sessions.map(session => session?.accessToken)).toEqual([
      'access-token-new',
      'access-token-new',
      'access-token-new',
    ]);
  });

  test('retries one unauthorized backend request after refreshing the session', async () => {
    saveSupabaseSession({
      accessToken: 'access-token-old',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      refreshToken: 'refresh-token-old',
    });
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          access_token: 'access-token-new',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_token: 'refresh-token-new',
        }),
      })
      .mockResolvedValueOnce({ ok: true, status: 200 });

    const response = await fetchWithSupabaseAuth('https://backend.test/api/projects');

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2]?.[1]?.headers).toMatchObject({
      Authorization: 'Bearer access-token-new',
    });
  });

  test('records the backend correlation code for a terminal request failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fetchMock.mockResolvedValueOnce({
      headers: new Headers({ 'x-request-id': '123e4567-e89b-12d3-a456-426614174000' }),
      ok: false,
      status: 503,
    });

    await fetchWithSupabaseAuth('https://backend.test/api/projects');

    expect(warn).toHaveBeenCalledWith(
      '[Nous][API] Codice assistenza: 123e4567-e89b-12d3-a456-426614174000'
    );
    warn.mockRestore();
  });

  test('does not record a backend correlation code for an expected response status', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fetchMock.mockResolvedValueOnce({
      headers: new Headers({ 'x-request-id': '123e4567-e89b-12d3-a456-426614174000' }),
      ok: false,
      status: 404,
    });

    await fetchWithSupabaseAuth(
      'https://backend.test/api/course-workflows/courses/project-1/active',
      {},
      { expectedStatuses: [404] }
    );

    expect(warn).not.toHaveBeenCalled();
  });

  test('does not retry again when the refreshed token also receives a 401', async () => {
    saveSupabaseSession({
      accessToken: 'access-token-old',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      refreshToken: 'refresh-token-old',
    });
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          access_token: 'access-token-new',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_token: 'refresh-token-new',
        }),
      })
      .mockResolvedValueOnce({ ok: false, status: 401 });

    const response = await fetchWithSupabaseAuth('https://backend.test/api/projects');

    expect(response.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(readSupabaseSession()).toBeNull();
  });

  test.each([
    'initial',
    'retry',
  ])('keeps a newer session after an older backend %s 401', async stage => {
    saveSupabaseSession({ accessToken: 'old-token', refreshToken: 'old-refresh-token' });
    const response = createDeferred<Response>();
    const sent = createDeferred<void>();
    if (stage === 'retry') {
      fetchMock
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(
          Response.json({ access_token: 'refreshed-old-token', refresh_token: 'rotated-token' })
        );
    }
    fetchMock.mockImplementationOnce(() => {
      sent.resolve();
      return response.promise;
    });

    const request = fetchWithSupabaseAuth('https://backend.test/api/projects');
    await sent.promise;
    const newerSession = { accessToken: 'new-token', user: { id: 'new-user' } };
    saveSupabaseSession(newerSession);
    response.resolve(new Response(null, { status: 401 }));

    await expect(request).resolves.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(stage === 'retry' ? 3 : 1);
    expect(readSupabaseSession()).toEqual(newerSession);
  });

  test.each([
    'initial request',
    '401 retry',
  ])('checks the dispatch guard after session refresh for a %s', async phase => {
    const retrying = phase === '401 retry';
    saveSupabaseSession({
      accessToken: 'old-token',
      refreshToken: 'refresh-token',
      expiresAt: Math.floor(Date.now() / 1000) + (retrying ? 90 : -60),
    });
    if (retrying) fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const refreshStarted = createDeferred<void>();
    const refresh = createDeferred<Response>();
    fetchMock.mockImplementationOnce(() => {
      refreshStarted.resolve();
      return refresh.promise;
    });
    const controller = new AbortController();
    const request = fetchWithSupabaseAuth(
      '/api/prepare',
      { method: 'POST' },
      {
        beforeSend: () => controller.signal.throwIfAborted(),
      }
    );
    const rejected = expect(request).rejects.toMatchObject({ name: 'AbortError' });
    await refreshStarted.promise;
    controller.abort();
    refresh.resolve(Response.json({ access_token: 'new-token' }));
    await rejected;

    const submissions = fetchMock.mock.calls.filter(([url]) => url === '/api/prepare');
    expect(submissions).toHaveLength(retrying ? 1 : 0);
  });

  test('refreshes rotated but expired credentials before retrying a delayed 401', async () => {
    saveSupabaseSession({ accessToken: 'old-token', refreshToken: 'old-refresh-token' });
    const response = createDeferred<Response>();
    const sent = createDeferred();
    fetchMock
      .mockImplementationOnce(() => {
        sent.resolve();
        return response.promise;
      })
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'expired-rotated-token',
          expires_at: Math.floor(Date.now() / 1000) - 60,
        })
      )
      .mockImplementationOnce((_input, init) => {
        if (init?.headers?.Authorization === 'Bearer expired-rotated-token') {
          return new Response(null, { status: 401 });
        }
        return Response.json({
          access_token: 'valid-rotated-token',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        });
      })
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const request = fetchWithSupabaseAuth('https://backend.test/api/projects');
    await sent.promise;
    await refreshSupabaseSession();
    response.resolve(new Response(null, { status: 401 }));

    await expect(request).resolves.toMatchObject({ status: 204 });
    expect(readSupabaseSession()?.accessToken).toBe('valid-rotated-token');
  });

  test('retries with the current credentials if another tab rotates them after refresh', async () => {
    const initialToken = createAccessToken({ sessionId: originalSessionId, issuedAt: 1 });
    const refreshedToken = createAccessToken({ sessionId: originalSessionId, issuedAt: 2 });
    const currentToken = createAccessToken({ sessionId: originalSessionId, issuedAt: 3 });
    saveSupabaseSession({ accessToken: initialToken, refreshToken: 'initial-refresh' });
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ access_token: refreshedToken }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const unsubscribe = subscribeToSupabaseSession(session => {
      if (session?.accessToken === refreshedToken) {
        globalThis.localStorage.setItem(
          'nousSupabaseSession',
          JSON.stringify({ accessToken: currentToken, refreshToken: 'current-refresh' })
        );
      }
    });

    try {
      const request = fetchWithSupabaseAuth('https://backend.test/api/projects');
      await expect(request).resolves.toMatchObject({ status: 204 });
      expect(fetchMock).toHaveBeenLastCalledWith(
        'https://backend.test/api/projects',
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: `Bearer ${currentToken}` }),
        })
      );
    } finally {
      unsubscribe();
    }
  });

  test('clears a rejected account bearer even if only the refresh token rotated', async () => {
    saveSupabaseSession({ accessToken: 'old-token', refreshToken: 'old-refresh-token' });
    const response = createDeferred<Response>();
    const sent = createDeferred();
    fetchMock
      .mockImplementationOnce(() => {
        sent.resolve();
        return response.promise;
      })
      .mockResolvedValueOnce(
        Response.json({ access_token: 'old-token', refresh_token: 'rotated-refresh-token' })
      );

    const account = loadSupabaseAccount();
    await sent.promise;
    await refreshSupabaseSession();
    response.resolve(new Response(null, { status: 401 }));

    await expect(account).rejects.toThrow('Account update failed.');
    expect(readSupabaseSession()).toBeNull();
  });

  test('clears an invalid refresh session instead of retrying indefinitely', async () => {
    saveSupabaseSession({
      accessToken: 'expired-token',
      expiresAt: Math.floor(Date.now() / 1000) - 60,
      refreshToken: 'invalid-refresh-token',
    });
    fetchMock.mockResolvedValueOnce({ ok: false, status: 400 });

    expect(await getValidSupabaseSession()).toBeNull();
    expect(readSupabaseSession()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('keeps refresh credentials after a temporary Supabase failure', async () => {
    saveSupabaseSession({
      accessToken: 'expired-token',
      expiresAt: Math.floor(Date.now() / 1000) - 60,
      refreshToken: 'refresh-token',
    });
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503 });

    const refresh = getValidSupabaseSession();
    await expect(refresh).rejects.toBeInstanceOf(TransientRequestError);
    await expect(refresh).rejects.toThrow(
      'Aggiornamento sessione temporaneamente non disponibile.'
    );
    expect(readSupabaseSession()?.refreshToken).toBe('refresh-token');
  });

  test('keeps refresh credentials when reading a successful refresh body is interrupted', async () => {
    saveSupabaseSession({
      accessToken: 'expired-token',
      expiresAt: Math.floor(Date.now() / 1000) - 60,
      refreshToken: 'refresh-token',
    });
    fetchMock.mockResolvedValueOnce({
      json: vi.fn().mockRejectedValue(new TypeError('response stream interrupted')),
      ok: true,
      status: 200,
    });

    await expect(getValidSupabaseSession()).rejects.toBeInstanceOf(TransientRequestError);
    expect(readSupabaseSession()?.refreshToken).toBe('refresh-token');
  });

  test('keeps refresh credentials when a successful refresh body contains malformed JSON', async () => {
    saveSupabaseSession({
      accessToken: 'expired-token',
      expiresAt: Math.floor(Date.now() / 1000) - 60,
      refreshToken: 'refresh-token',
    });
    fetchMock.mockResolvedValueOnce({
      json: vi.fn().mockRejectedValue(new SyntaxError('Unexpected end of JSON input')),
      ok: true,
      status: 200,
    });

    await expect(getValidSupabaseSession()).rejects.toBeInstanceOf(TransientRequestError);
    expect(readSupabaseSession()?.refreshToken).toBe('refresh-token');
  });

  test('keeps refresh credentials when a successful refresh body violates the session contract', async () => {
    saveSupabaseSession({
      accessToken: 'expired-token',
      expiresAt: Math.floor(Date.now() / 1000) - 60,
      refreshToken: 'refresh-token',
    });
    fetchMock.mockResolvedValueOnce({
      json: vi.fn().mockResolvedValue({ success: true }),
      ok: true,
      status: 200,
    });

    await expect(getValidSupabaseSession()).rejects.toBeInstanceOf(TransientRequestError);
    expect(readSupabaseSession()?.refreshToken).toBe('refresh-token');
  });

  test('does not restore a session when its in-flight refresh completes after sign out', async () => {
    saveSupabaseSession({
      accessToken: 'expired-token',
      expiresAt: Math.floor(Date.now() / 1000) - 60,
      refreshToken: 'refresh-token-old',
      user: { id: 'old-user' },
    });
    let finishRefresh: ((response: unknown) => void) | undefined;
    fetchMock
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finishRefresh = resolve;
          })
      )
      .mockResolvedValueOnce({ ok: true, status: 204 });

    const refresh = getValidSupabaseSession();
    await signOutSupabase();
    finishRefresh?.({
      json: async () => ({
        access_token: 'access-token-refreshed',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        refresh_token: 'refresh-token-refreshed',
        user: { id: 'old-user' },
      }),
      ok: true,
      status: 200,
    });

    await expect(refresh).resolves.toBeNull();
    expect(readSupabaseSession()).toBeNull();
  });

  test('does not overwrite a newer account when an older refresh completes', async () => {
    saveSupabaseSession({
      accessToken: 'expired-token',
      expiresAt: Math.floor(Date.now() / 1000) - 60,
      refreshToken: 'refresh-token-old',
      user: { id: 'old-user' },
    });
    let finishRefresh: ((response: unknown) => void) | undefined;
    fetchMock
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finishRefresh = resolve;
          })
      )
      .mockResolvedValueOnce({
        json: async () => ({
          access_token: createAccessToken({ userId: 'new-user' }),
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_token: 'refresh-token-new',
          user: { id: 'new-user' },
        }),
        ok: true,
        status: 200,
      });

    const refresh = getValidSupabaseSession();
    const newSession = await signInWithPassword({
      email: 'new-user@example.com',
      password: 'password',
    });
    finishRefresh?.({
      json: async () => ({
        access_token: 'access-token-refreshed-old-user',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        refresh_token: 'refresh-token-refreshed-old-user',
        user: { id: 'old-user' },
      }),
      ok: true,
      status: 200,
    });

    await expect(refresh).resolves.toMatchObject({ accessToken: newSession.accessToken });
    expect(readSupabaseSession()).toMatchObject({
      accessToken: newSession.accessToken,
      refreshToken: 'refresh-token-new',
      user: { id: 'new-user' },
    });
  });

  test('never writes session credentials to console logs', async () => {
    const warningSpy = vi.spyOn(console, 'warn');
    const errorSpy = vi.spyOn(console, 'error');
    saveSupabaseSession({
      accessToken: 'secret-access-token',
      expiresAt: Math.floor(Date.now() / 1000) - 60,
      refreshToken: 'secret-refresh-token',
    });
    fetchMock.mockResolvedValueOnce({ ok: false, status: 400 });

    await getValidSupabaseSession();

    const loggedOutput = JSON.stringify([...warningSpy.mock.calls, ...errorSpy.mock.calls]);
    expect(loggedOutput).not.toContain('secret-access-token');
    expect(loggedOutput).not.toContain('secret-refresh-token');
  });

  test('schedules proactive refresh before the access token expires', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-09T20:00:00.000Z'));
    const refresh = vi.fn();
    const cancel = scheduleSupabaseSessionRefresh(
      {
        accessToken: 'access-token',
        expiresAt: Math.floor(Date.now() / 1000) + 120,
        refreshToken: 'refresh-token',
      },
      refresh
    );

    vi.advanceTimersByTime(89_999);
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    cancel();
  });

  test('preserves an invite callback action and derives expiry before scrubbing the URL', () => {
    vi.setSystemTime(new Date('2026-07-16T18:00:00.000Z'));
    const inviteToken = createAccessToken({
      passwordSetupRequired: true,
      userId: 'invited-user',
    });
    globalThis.history.replaceState(
      {},
      '',
      `/landing#access_token=${inviteToken}&refresh_token=refresh-token&expires_in=3600&type=invite`
    );

    expect(readSupabaseAuthCallbackFromUrl()).toEqual({
      status: 'success',
      session: {
        accessToken: inviteToken,
        authAction: 'invite',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        refreshToken: 'refresh-token',
        user: {
          email: 'invited-user@example.com',
          id: 'invited-user',
          passwordSetupRequired: true,
          providers: ['email'],
        },
      },
    });
    expect(globalThis.location.hash).toContain('type=invite');
    expect(readSupabaseSession()).toBeNull();

    expect(consumeSupabaseAuthCallbackFromUrl().status).toBe('success');
    expect(globalThis.location.hash).toBe('');
    expect(globalThis.location.pathname).toBe('/');
    expect(readSupabaseSession()).toMatchObject({
      accessToken: inviteToken,
      authAction: 'invite',
      user: { passwordSetupRequired: true },
    });
  });

  test('scrubs a callback without moving a non-landing route', () => {
    const accessToken = createAccessToken();
    globalThis.history.replaceState({}, '', `/reader?course=one#access_token=${accessToken}`);

    expect(consumeSupabaseAuthCallbackFromUrl().status).toBe('success');

    expect(globalThis.location.pathname).toBe('/reader');
    expect(globalThis.location.search).toBe('?course=one');
    expect(globalThis.location.hash).toBe('');
  });

  test('an invalid callback clears a stored account instead of falling back to it', () => {
    saveSupabaseSession({ accessToken: 'old-account-token' });
    globalThis.history.replaceState(
      {},
      '',
      '/#error=access_denied&error_code=otp_expired&error_description=expired'
    );

    expect(readSupabaseAuthCallbackFromUrl()).toEqual({ status: 'error', session: null });
    expect(readSupabaseSession()?.accessToken).toBe('old-account-token');

    expect(consumeSupabaseAuthCallbackFromUrl()).toEqual({ status: 'error', session: null });
    expect(readSupabaseSession()).toBeNull();
    expect(globalThis.location.hash).toBe('');
  });

  test('keeps ordinary account password changes on the user-scoped endpoint', async () => {
    saveSupabaseSession({
      accessToken: 'recovery-token',
      authAction: 'recovery',
      user: { id: 'user-123', email: 'student@example.com' },
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        id: 'user-123',
        email: 'student@example.com',
        identities: [{ provider: 'email' }],
      }),
    });

    await updateSupabasePassword('new-password');

    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({
      password: 'new-password',
    });
    expect(readSupabaseSession()).toMatchObject({
      accessToken: 'recovery-token',
      user: { id: 'user-123' },
    });
    expect(readSupabaseSession()?.authAction).toBe('recovery');
  });

  test('completes recovery for a non-pending account through the user-scoped endpoint', async () => {
    const accessToken = createAccessToken({ userId: 'recovered-user' });
    saveSupabaseSession({ accessToken, authAction: 'recovery' });
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'recovered-user',
          email: 'recovered-user@example.com',
          app_metadata: { provider: 'email', providers: ['email'] },
        }),
        { status: 200 }
      )
    );

    await completeSupabasePasswordSetup('new-password');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://supabase.test/auth/v1/user',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ password: 'new-password' }),
      })
    );
    expect(readSupabaseSession()?.authAction).toBeUndefined();
  });

  test.each([
    200, 401,
  ])('keeps a newer session after an older recovery response returns %s', async status => {
    saveSupabaseSession({ accessToken: 'old-token', authAction: 'recovery' });
    const response = createDeferred<Response>();
    const sent = createDeferred<void>();
    fetchMock.mockImplementationOnce(() => {
      sent.resolve();
      return response.promise;
    });

    const recovery = completeSupabasePasswordSetup('new-password');
    await sent.promise;
    const newerSession = { accessToken: 'new-token', user: { id: 'new-user' } };
    saveSupabaseSession(newerSession);
    response.resolve(Response.json({ id: 'old-user' }, { status }));

    await expect(recovery).rejects.toMatchObject({ reason: 'retryable' });
    expect(readSupabaseSession()).toEqual(newerSession);
  });

  test.each([
    200, 401,
  ])('finishes an active recovery when the bearer expires before the %s response', async status => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    saveSupabaseSession({
      accessToken: createAccessToken(),
      expiresAt: Math.floor(start / 1000) + 60,
      authAction: 'recovery',
    });
    fetchMock.mockImplementationOnce(() => {
      clock.mockReturnValue(start + 31_000);
      return Response.json({ id: 'user-123' }, { status });
    });

    try {
      const update = completeSupabasePasswordSetup('new-password');
      if (status === 200) {
        await expect(update).resolves.toBeUndefined();
        const stored = globalThis.localStorage.getItem('nousSupabaseSession');
        expect(stored).not.toBeNull();
        expect(JSON.parse(stored ?? '{}')).not.toHaveProperty('authAction');
      } else {
        await expect(update).rejects.toMatchObject({ reason: 'expired' });
      }
      expect(readSupabaseSession()).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  test('keeps a newer session when an older password setup grant completes', async () => {
    saveSupabaseSession({
      accessToken: createAccessToken({ passwordSetupRequired: true }),
      authAction: 'invite',
    });
    const response = createDeferred<Response>();
    const sent = createDeferred<void>();
    fetchMock.mockResolvedValueOnce(Response.json({ success: true })).mockImplementationOnce(() => {
      sent.resolve();
      return response.promise;
    });

    const setup = completeSupabasePasswordSetup('new-password');
    await sent.promise;
    const newerSession = { accessToken: 'new-token', user: { id: 'new-user' } };
    saveSupabaseSession(newerSession);
    response.resolve(Response.json({ access_token: createAccessToken() }));

    await expect(setup).rejects.toMatchObject({ reason: 'retryable' });
    expect(readSupabaseSession()).toEqual(newerSession);
  });

  test.each([
    { code: 'weak_password', reason: 'weak-password' },
    { code: 'validation_failed', reason: 'retryable' },
  ] as const)('classifies recovery 422 code $code precisely', async ({ code, reason }) => {
    const accessToken = createAccessToken({ userId: 'recovered-user' });
    saveSupabaseSession({ accessToken, authAction: 'recovery' });
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error_code: code }), { status: 422 })
    );

    await expect(completeSupabasePasswordSetup('new-password')).rejects.toMatchObject({ reason });
    expect(readSupabaseSession()?.authAction).toBe('recovery');
  });

  test('clears the password gate only after atomic pending setup and a password grant', async () => {
    const pendingToken = createAccessToken({
      passwordSetupRequired: true,
      userId: 'invited-user',
    });
    const completedToken = createAccessToken({ userId: 'invited-user' });
    saveSupabaseSession({
      accessToken: pendingToken,
      authAction: 'invite',
      refreshToken: 'refresh-token',
    });
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: completedToken,
            refresh_token: 'rotated-refresh-token',
          }),
          { status: 200 }
        )
      );

    await completeSupabasePasswordSetup('new-password');

    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://localhost:3301/api/auth/password-setup');
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({
      password: 'new-password',
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'https://supabase.test/auth/v1/token?grant_type=password'
    );
    expect(JSON.parse(fetchMock.mock.calls[1]?.[1]?.body as string)).toEqual({
      email: 'invited-user@example.com',
      password: 'new-password',
    });
    expect(readSupabaseSession()).toMatchObject({
      accessToken: completedToken,
      user: { id: 'invited-user', passwordSetupRequired: false },
    });
    expect(readSupabaseSession()?.authAction).toBeUndefined();
  });

  test.each([
    'setup',
    'grant',
  ])('finishes an accepted invite when it expires during %s', async stage => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const pendingToken = createAccessToken({ passwordSetupRequired: true });
    const completedToken = createAccessToken();
    saveSupabaseSession({
      accessToken: pendingToken,
      authAction: 'invite',
      expiresAt: Math.floor(start / 1000) + 60,
    });
    const setupResponse = Response.json({ success: true });
    const grantResponse = Response.json({ access_token: completedToken });
    fetchMock
      .mockImplementationOnce(() => {
        if (stage === 'setup') clock.mockReturnValue(start + 31_000);
        return setupResponse;
      })
      .mockImplementationOnce(() => {
        if (stage === 'grant') clock.mockReturnValue(start + 31_000);
        return grantResponse;
      });

    try {
      await completeSupabasePasswordSetup('new-password');
      expect(readSupabaseSession()?.accessToken).toBe(completedToken);
    } finally {
      clock.mockRestore();
    }
  });

  test('a final setup 401 clears the session instead of retrying the same token', async () => {
    const firstToken = createAccessToken({ passwordSetupRequired: true });
    const refreshedToken = createAccessToken({ passwordSetupRequired: true });
    saveSupabaseSession({
      accessToken: firstToken,
      authAction: 'invite',
      refreshToken: 'refresh-token',
    });
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ access_token: refreshedToken, refresh_token: 'rotated-refresh-token' }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response('', { status: 401 }));

    await expect(completeSupabasePasswordSetup('new-password')).rejects.toMatchObject({
      reason: 'expired',
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(readSupabaseSession()).toBeNull();
  });

  test.each([
    { body: { code: 'weak_password' }, logsFailure: false, status: 422, reason: 'weak-password' },
    { body: { code: 'validation_failed' }, logsFailure: true, status: 422, reason: 'retryable' },
    { body: null, logsFailure: true, status: 503, reason: 'retryable' },
  ] as const)('preserves a pending gate after a $status setup response', async ({
    body,
    logsFailure,
    reason,
    status,
  }) => {
    const correlationId = '48eb116c-a283-440b-b875-a528e5e4f5f1';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const accessToken = createAccessToken({ passwordSetupRequired: true });
    saveSupabaseSession({ accessToken, authAction: 'invite' });
    fetchMock.mockResolvedValueOnce(
      new Response(body ? JSON.stringify(body) : '', {
        headers: { 'x-request-id': correlationId },
        status,
      })
    );

    await expect(completeSupabasePasswordSetup('new-password')).rejects.toMatchObject({ reason });

    expect(readSupabaseSession()).toMatchObject({
      accessToken,
      authAction: 'invite',
      user: { passwordSetupRequired: true },
    });
    const supportCode = `[Nous][API] Codice assistenza: ${correlationId}`;
    if (logsFailure) expect(warn).toHaveBeenCalledWith(supportCode);
    else expect(warn).not.toHaveBeenCalledWith(supportCode);
    warn.mockRestore();
  });

  test('sends password recovery to the native endpoint with a root redirect', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true });

    await sendPasswordRecovery(' student@example.com ');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://supabase.test/auth/v1/recover',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          email: 'student@example.com',
          redirect_to: `${globalThis.location.origin}/`,
        }),
      })
    );
  });

  test('normalizes only account-absence rejections for public email requests', async () => {
    const warningSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error_code: 'user_not_found', message: 'private detail' }), {
          status: 404,
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error_code: 'otp_disabled' }), { status: 422 })
      );

    await expect(sendPasswordRecovery('unknown@example.com')).resolves.toBeUndefined();
    await expect(sendMagicLink('unknown@example.com')).resolves.toBeUndefined();

    expect(warningSpy).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warningSpy.mock.calls)).not.toContain('private detail');
  });

  test('reports provider HTTP failures without exposing their raw message', async () => {
    const warningSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error_code: 'provider_failure', message: 'private detail' }), {
        status: 503,
      })
    );

    await expect(sendMagicLink('student@example.com')).rejects.toThrow(
      'Invio magic link non riuscito.'
    );
    expect(JSON.stringify(warningSpy.mock.calls)).not.toContain('private detail');
  });

  test('reports recovery rate limits as retryable failures', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error_code: 'over_request_rate_limit' }), { status: 429 })
    );

    await expect(sendPasswordRecovery('student@example.com')).rejects.toThrow(
      'Password recovery failed.'
    );
  });

  test('still reports network failures for public email requests', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));

    await expect(sendMagicLink('student@example.com')).rejects.toThrow('offline');
  });

  test('keeps public magic-link responses generic when Auth reports an unknown account', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 422,
      json: async () => ({ error_code: 'otp_disabled' }),
    });

    await expect(sendMagicLink(' unknown@example.com ')).resolves.toBeUndefined();
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({
      create_user: false,
      email: 'unknown@example.com',
      type: 'magiclink',
      redirect_to: `${globalThis.location.origin}/`,
    });
  });
});
