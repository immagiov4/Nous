import request from 'supertest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  getGlobalModelConfig,
  resetModelConfigForTesting,
} from '../../../src/config/modelConfig.js';
import { createApp } from '../../../src/index.js';
import { createSupabaseTestToken } from '../../helpers/auth.js';

const ORIGINAL_ENV = { ...process.env };

const authHeader = (token: string) => `Bearer ${token}`;

describe('/api/admin', () => {
  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      AUTH_MODE: 'supabase',
      OPENROUTER_API_KEY: 'test-openrouter-key',
      SUPABASE_JWT_SECRET: 'test-secret',
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    };
    resetModelConfigForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    process.env = { ...ORIGINAL_ENV };
    resetModelConfigForTesting();
  });

  test('rejects non-admin users before reading global model configuration', async () => {
    const app = createApp();
    const userToken = createSupabaseTestToken({ role: 'user' });

    const response = await request(app)
      .get('/api/admin/model-config')
      .set('Authorization', authHeader(userToken));

    expect(response.status).toBe(403);
    expect(response.body).toEqual({
      success: false,
      error: 'Solo un amministratore puo eseguire questa operazione.',
    });
  });

  test('rejects mismatched model targets before writing a named profile', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const fetchMock = vi.fn(
      async (input: string | URL | Request, _init?: RequestInit) =>
        new Response(
          JSON.stringify(String(input).includes('/auth/v1/') ? { users: [] } : [{ id: 'global' }])
        )
    );
    vi.stubGlobal('fetch', fetchMock);
    const settings = await request(app)
      .get('/api/admin/model-profiles')
      .set('Authorization', authHeader(adminToken));
    expect(settings.status).toBe(200);
    const { profiles, defaultProfileId, updatedAt } = settings.body;
    profiles[0].lesson.reviewLesson = {
      model: 'openai/gpt-5.6-luna',
      provider: 'codex',
      reasoningEffort: 'none',
    };
    const rejected = await request(app)
      .patch('/api/admin/model-profiles')
      .set('Authorization', authHeader(adminToken))
      .send({ profiles, defaultProfileId, updatedAt });
    expect(rejected.status).toBe(400);
    expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'PATCH')).toBe(true);
  });

  test('lets admins update and read the global model configuration', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    let storedConfig: Record<string, unknown> = { id: 'global' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/images/models')) {
          return new Response(
            JSON.stringify({
              data: [{ id: 'google/gemini-3.1-flash-lite-image' }],
            }),
            { status: 200 }
          );
        }

        if (init?.method === 'POST') {
          storedConfig = JSON.parse(String(init.body));
        }
        return new Response(JSON.stringify([storedConfig]), { status: 200 });
      })
    );

    const patchResponse = await request(app)
      .patch('/api/admin/model-config')
      .set('Authorization', authHeader(adminToken))
      .send({
        lessonModel: 'openai/gpt-5.4-mini',
        lessonReasoningEffort: 'high',
        playbackPreparationModel: 'openrouter/playback',
        codexPlaybackPreparationModel: 'codex-playback',
        playbackPreparationReasoningEffort: 'medium',
        contextModel: 'google/gemini-3.1-flash-lite',
        contextReasoningEffort: 'none',
        imageModel: 'google/gemini-3.1-flash-lite-image',
      });

    expect(patchResponse.status).toBe(200);
    expect(patchResponse.body.config).toMatchObject({
      lessonModel: 'openai/gpt-5.4-mini',
      lessonReasoningEffort: 'high',
      playbackPreparationModel: 'openrouter/playback',
      codexPlaybackPreparationModel: 'codex-playback',
      playbackPreparationReasoningEffort: 'medium',
      contextModel: 'google/gemini-3.1-flash-lite',
      contextReasoningEffort: 'none',
      imageModel: 'google/gemini-3.1-flash-lite-image',
    });

    expect(storedConfig).toMatchObject({
      playback_preparation_model: 'openrouter/playback',
      codex_playback_preparation_model: 'codex-playback',
      playback_preparation_reasoning_effort: 'medium',
    });
    resetModelConfigForTesting();
    const readResponse = await request(app)
      .get('/api/admin/model-config')
      .set('Authorization', authHeader(adminToken));

    expect(readResponse.status).toBe(200);
    expect(readResponse.body.config).toMatchObject({
      lessonModel: 'openai/gpt-5.4-mini',
      lessonReasoningEffort: 'high',
      playbackPreparationModel: 'openrouter/playback',
      codexPlaybackPreparationModel: 'codex-playback',
      playbackPreparationReasoningEffort: 'medium',
      contextModel: 'google/gemini-3.1-flash-lite',
      contextReasoningEffort: 'none',
      imageModel: 'google/gemini-3.1-flash-lite-image',
    });
  });

  test('persists a migrated named profile and assigns it without leaving legacy metadata', async () => {
    const app = createApp();
    const auth = authHeader(createSupabaseTestToken({ role: 'admin' }));
    const originalRevision = '2026-11-24T09:12:31.123456+00:00';
    let stored = { id: 'global', updated_at: originalRevision };
    let assigned: unknown;
    const mock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (init?.method === 'PUT') {
        assigned = JSON.parse(String(init.body));
        return Response.json({ id: 'user-1' });
      }
      if (url.pathname.includes('/auth/v1/')) return Response.json({ users: [] });
      if (init?.method === 'PATCH') {
        expect(url.searchParams.get('updated_at')).toBe(`eq.${stored.updated_at}`);
        const next = JSON.parse(String(init.body));
        stored = { ...stored, ...next };
      }
      return Response.json([stored]);
    });
    vi.stubGlobal('fetch', mock);
    const original = await request(app).get('/api/admin/model-profiles').set('Authorization', auth);
    expect(original.body.updatedAt).toBe(originalRevision);
    const profileId = 'a710beb5-5112-490b-8810-401cf3dbe9a2';
    const saved = await request(app)
      .patch('/api/admin/model-profiles')
      .set('Authorization', auth)
      .send({
        profiles: [
          ...original.body.profiles,
          { ...original.body.profiles[0], id: profileId, name: 'Family' },
        ],
        defaultProfileId: original.body.defaultProfileId,
        updatedAt: original.body.updatedAt,
      });
    expect(saved.status).toBe(200);
    resetModelConfigForTesting();
    const assignment = await request(app)
      .patch('/api/admin/users/user-1')
      .set('Authorization', auth)
      .send({ modelProfileId: profileId });
    expect(assignment.status).toBe(200);
    expect(assigned).toEqual({
      app_metadata: { modelProfileId: profileId, ai_provider: null, ai_provider_overrides: null },
    });
  });

  test('rejects a configured model that is absent from the image catalog', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: [{ id: 'google/image-capable' }] }), { status: 200 })
    );
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .patch('/api/admin/model-config')
      .set('Authorization', authHeader(adminToken))
      .send({ imageModel: 'google/text-only' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe(
      'Il modello selezionato non supporta la generazione immagini.'
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('persists global model configuration when Postgres storage is active', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify([
            {
              id: 'global',
            },
          ]),
          { status: 200 }
        )
    );
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .patch('/api/admin/model-config')
      .set('Authorization', authHeader(adminToken))
      .send({
        artifactInteractiveModel: 'server/interactive-model',
        artifactInteractiveReasoningEffort: 'none',
        contextModel: 'server/context-model',
        contextReasoningEffort: 'low',
      });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/rest/v1/model_config?on_conflict=id',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          apikey: 'service-role-key',
          Authorization: 'Bearer service-role-key',
          Prefer: 'resolution=merge-duplicates,return=representation',
        }),
        body: expect.stringContaining('"id":"global"'),
      })
    );
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: expect.stringContaining('"artifact_interactive_model":"server/interactive-model"'),
      })
    );
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: expect.stringContaining('"artifact_interactive_reasoning_effort":"none"'),
      })
    );
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: expect.stringContaining('"context_model":"server/context-model"'),
      })
    );
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: expect.stringContaining('"context_reasoning_effort":"low"'),
      })
    );
  });

  test('preserves persisted review rounds when patching another setting after restart', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify([{ id: 'global', artifact_visual_review_max_rounds: 2 }]), {
          status: 200,
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .patch('/api/admin/model-config')
      .set('Authorization', authHeader(adminToken))
      .send({ contextModel: 'server/context-after-restart' });

    expect(response.status).toBe(200);
    expect(response.body.config).toMatchObject({
      artifactVisualReviewMaxRounds: 2,
      contextModel: 'server/context-after-restart',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/rest/v1/model_config?on_conflict=id',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"artifact_visual_review_max_rounds":2'),
      })
    );
  });

  test('does not activate a model configuration that Postgres rejected', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const previousContextModel = getGlobalModelConfig().contextModel;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) =>
        init?.method === 'POST'
          ? new Response('missing column', { status: 400 })
          : new Response(JSON.stringify([{ id: 'global' }]), { status: 200 })
      )
    );

    const response = await request(app)
      .patch('/api/admin/model-config')
      .set('Authorization', authHeader(adminToken))
      .send({ contextModel: 'server/rejected-model' });

    expect(response.status).toBe(400);
    expect(getGlobalModelConfig().contextModel).toBe(previousContextModel);
  });

  test('replaces an unavailable persisted TTS model with a working default', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify([
              {
                id: 'global',
                tts_model: 'openai/gpt-4o-mini-tts',
                tts_voice: 'coral',
              },
            ]),
            { status: 200 }
          )
      )
    );

    const response = await request(app)
      .get('/api/admin/model-config')
      .set('Authorization', authHeader(adminToken));

    expect(response.status).toBe(200);
    expect(response.body.config).toMatchObject({
      ttsModel: 'google/gemini-3.8-flash-lite-tts',
      ttsVoice: 'Zephyr',
    });
  });

  test('creates Supabase users through the service-role Admin API only for admins', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: 'new-user-id',
            email: 'student@example.com',
          }),
          { status: 200 }
        )
    );
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .post('/api/admin/users')
      .set('Authorization', authHeader(adminToken))
      .send({
        aiProvider: 'codex',
        aiProviderOverrides: { context: 'openrouter' },
        email: 'student@example.com',
        password: 'correct horse battery staple',
        role: 'user',
      });

    expect(response.status).toBe(201);
    expect(response.body.user).toMatchObject({
      id: 'new-user-id',
      email: 'student@example.com',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/auth/v1/admin/users',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          apikey: 'service-role-key',
          Authorization: 'Bearer service-role-key',
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          email: 'student@example.com',
          password: 'correct horse battery staple',
          email_confirm: true,
          app_metadata: {
            ai_provider: 'codex',
            ai_provider_overrides: { context: 'openrouter' },
            role: 'user',
          },
        }),
      })
    );
  });

  test('lists Supabase users through the service-role Admin API', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ users: [{ id: 'user-1', email: 'a@example.com' }] }), {
          status: 200,
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .get('/api/admin/users?page=2&pageSize=2')
      .set('Authorization', authHeader(adminToken));

    expect(response.status).toBe(200);
    expect(response.body.users).toEqual([{ id: 'user-1', email: 'a@example.com' }]);
    expect(response.body).toMatchObject({ hasMore: false, page: 2, pageSize: 2 });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/auth/v1/admin/users?page=2&per_page=2',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          apikey: 'service-role-key',
          Authorization: 'Bearer service-role-key',
        }),
      })
    );
  });

  test('sends an access-only link when the admin email already belongs to an Auth user', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ users: [{ id: 'user-1', email: 'student@example.com' }] }), {
          status: 200,
        })
      )
      .mockResolvedValueOnce(new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .post('/api/admin/users/access-email')
      .set('Authorization', authHeader(adminToken))
      .send({ email: 'STUDENT@example.com' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, delivery: 'access' });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://example.supabase.co/auth/v1/admin/users?page=1&per_page=1000',
      expect.objectContaining({ method: 'GET' })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://example.supabase.co/auth/v1/otp',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          create_user: false,
          email: 'student@example.com',
          type: 'magiclink',
        }),
      })
    );
  });

  test('sends recovery when an existing invited account still requires setup', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            users: [
              {
                id: 'pending-user',
                email: 'pending@example.com',
                app_metadata: { password_setup_required: true },
              },
            ],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .post('/api/admin/users/access-email')
      .set('Authorization', authHeader(adminToken))
      .send({ email: 'pending@example.com' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, delivery: 'setup' });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://example.supabase.co/auth/v1/recover',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ email: 'pending@example.com' }),
      })
    );
  });

  test('creates an invited Auth user when the admin email is new', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ users: [] }), {
          status: 200,
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'invited-user', email: 'new@example.com' }), {
          status: 200,
        })
      )
      .mockResolvedValueOnce(new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .post('/api/admin/users/access-email')
      .set('Authorization', authHeader(adminToken))
      .send({ email: 'new@example.com' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, delivery: 'invitation' });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://example.supabase.co/auth/v1/admin/users',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          email: 'new@example.com',
          email_confirm: true,
          app_metadata: { password_setup_required: true },
        }),
      })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      'https://example.supabase.co/auth/v1/otp',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          create_user: false,
          email: 'new@example.com',
          type: 'magiclink',
        }),
      })
    );
  });

  test('rolls back a pre-marked user when its setup email cannot be sent', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ users: [] }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'unmarked-user', email: 'new@example.com' }), {
          status: 200,
        })
      )
      .mockResolvedValueOnce(new Response('delivery failure', { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .post('/api/admin/users/access-email')
      .set('Authorization', authHeader(adminToken))
      .send({ email: 'new@example.com' });

    expect(response.status).toBe(502);
    expect(fetchMock).toHaveBeenNthCalledWith(
      4,
      'https://example.supabase.co/auth/v1/admin/users/unmarked-user',
      expect.objectContaining({ method: 'DELETE' })
    );
  });

  test('sends a magic link for a Supabase user id without exposing service credentials', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'user-1', email: 'student@example.com' }), {
          status: 200,
        })
      )
      .mockResolvedValueOnce(new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .post('/api/admin/users/user-1/magic-link')
      .set('Authorization', authHeader(adminToken));

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      delivery: 'access',
      success: true,
      sent: true,
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://example.supabase.co/auth/v1/admin/users/user-1',
      expect.objectContaining({ method: 'GET' })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://example.supabase.co/auth/v1/otp',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          create_user: false,
          email: 'student@example.com',
          type: 'magiclink',
        }),
      })
    );
  });

  test('logs magic-link delivery failures without exposing provider details to the admin', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'user-1', email: 'student@example.com' }), {
          status: 200,
        })
      )
      .mockResolvedValueOnce(new Response('provider-secret-diagnostic', { status: 503 }));
    const consoleErrorMock = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .post('/api/admin/users/user-1/magic-link')
      .set('Authorization', authHeader(adminToken));

    expect(response.status).toBe(502);
    expect(response.body).toEqual({
      success: false,
      error: 'Invio del link di accesso non riuscito.',
    });
    expect(JSON.stringify(response.body)).not.toContain('provider-secret-diagnostic');
    expect(consoleErrorMock).toHaveBeenCalledWith(
      '[Nous][Admin] Failed to send a Supabase magic link.',
      expect.any(Error)
    );
  });

  test('updates Supabase role, provider, and disabled state through merged metadata', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: 'user-1', email: 'student@example.com' }), {
          status: 200,
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .patch('/api/admin/users/user-1')
      .set('Authorization', authHeader(adminToken))
      .send({
        aiProvider: 'codex',
        disabled: true,
        role: 'admin',
      });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/auth/v1/admin/users/user-1',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          app_metadata: {
            ai_provider: 'codex',
            role: 'admin',
          },
          ban_duration: '876000h',
        }),
      })
    );
  });

  test('lets admins set a user password directly', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: 'user-1', email: 'student@example.com' }), {
          status: 200,
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .patch('/api/admin/users/user-1')
      .set('Authorization', authHeader(adminToken))
      .send({
        password: 'nuova-password',
      });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/auth/v1/admin/users/user-1',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          app_metadata: {
            password_setup_required: null,
          },
          password: 'nuova-password',
        }),
      })
    );
  });

  test('clears a user provider so the global default applies', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: 'user-1', email: 'student@example.com' }), {
          status: 200,
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .patch('/api/admin/users/user-1')
      .set('Authorization', authHeader(adminToken))
      .send({ aiProvider: null });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/auth/v1/admin/users/user-1',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          app_metadata: {
            ai_provider: null,
          },
        }),
      })
    );
  });

  test('stores per-function provider overrides in user app metadata', async () => {
    const app = createApp();
    const adminToken = createSupabaseTestToken({ role: 'admin' });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: 'user-1', email: 'student@example.com' }), {
          status: 200,
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .patch('/api/admin/users/user-1')
      .set('Authorization', authHeader(adminToken))
      .send({
        aiProviderOverrides: {
          artifact: 'openrouter',
          lesson: 'codex',
          unknown: 'codex',
        },
      });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/auth/v1/admin/users/user-1',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          app_metadata: {
            ai_provider_overrides: {
              artifact: 'openrouter',
              lesson: 'codex',
            },
          },
        }),
      })
    );
  });
});
