import request from 'supertest';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { createApp } from '../../../src/index.js';

const ORIGINAL_ENV = { ...process.env };

describe('protected backend API routes', () => {
  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      AUTH_MODE: 'supabase',
      SUPABASE_JWT_SECRET: 'test-secret',
    };
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  test('rejects unauthenticated access to project, AI, PDF, TTS, STT, image, and workflow APIs', async () => {
    const app = createApp();
    const protectedRequests = [
      request(app).get('/api/projects/projects'),
      request(app).get('/api/projects/covers/regenerate'),
      request(app).get('/api/projects/covers/regenerate/status'),
      request(app).post('/api/chat/context').send({}),
      request(app).post('/api/openrouter/chat/completions').send({ messages: [] }),
      request(app).post('/api/pdf/extract-text').send({ fileData: '' }),
      request(app).post('/api/youtube/research-context').send({ query: 'Kotlin' }),
      request(app).post('/api/youtube/admin/research-lab').send({ query: 'Kotlin' }),
      request(app).get('/api/youtube/config'),
      request(app).post('/api/tts').send({ text: 'ciao' }),
      request(app).post('/api/stt').send({ data: 'YXVkaW8=', format: 'webm' }),
      request(app).post('/api/images/generate').send({ prompt: 'Una cellula vegetale' }),
      request(app).post('/api/feedback').send({ category: 'bug', description: 'Test' }),
      request(app).post('/api/lesson-workflows/lessons').send({}),
      request(app).post('/api/course-interviews').send({}),
      request(app).get('/api/workflows/runs/9de19290-0dab-470d-a554-9a214073283e'),
    ];

    const responses = await Promise.all(protectedRequests);

    expect(responses.map(response => response.status)).toEqual([
      401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 401,
    ]);
    for (const response of responses) {
      expect(response.body).toEqual({
        success: false,
        error: 'Accesso richiesto.',
      });
    }
  });

  test('rejects raw STT uploads before the size-limited parser runs', async () => {
    const response = await request(createApp())
      .post('/api/stt?format=webm')
      .type('application/octet-stream')
      .send(Buffer.alloc(12 * 1024 * 1024 + 1));
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ success: false, error: 'Accesso richiesto.' });
  });

  test('keeps health/status public for deployment probes', async () => {
    const app = createApp();

    const healthResponse = await request(app).get('/health');
    const statusResponse = await request(app).get('/api/status');

    expect(healthResponse.status).toBe(200);
    expect(statusResponse.status).toBe(200);
  });

  test.each([
    '/api/chat/context',
    '/api/openrouter/chat/completions',
    '/api/pdf/extract-text',
    '/api/projects/projects',
    '/api/auth/password-setup',
    '/api/stt',
    '/api/feedback',
  ])('authenticates %s before handing an invalid body to the parser', async path => {
    const response = await request(createApp()).post(path).type('json').send('{');
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ success: false, error: 'Accesso richiesto.' });
  });
});
