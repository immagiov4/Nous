import { inspect } from 'node:util';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { SubmitFeedbackInput } from '../../../services/feedback/feedbackApi.ts';

const fetchWithSupabaseAuthMock = vi.hoisted(() => vi.fn());

vi.mock('../../../services/auth/supabaseAuth.ts', () => ({
  fetchWithSupabaseAuth: fetchWithSupabaseAuthMock,
}));
vi.mock('../../../services/openrouter/transport/config.ts', () => ({
  getBackendUrl: () => 'https://api.nous.test',
}));

const { FeedbackSubmissionError, submitFeedback } = await import(
  '../../../services/feedback/feedbackApi.ts'
);

const feedbackId = 'cc49c9bd-c90e-449a-b12d-7117d7f16d49';
const privateInput = {
  category: 'bug',
  description: 'Synthetic private feedback text.',
  screenshot: { dataUrl: 'data:image/png;base64,c2NyZWVuc2hvdA==' },
} satisfies SubmitFeedbackInput;
const privateValues = [
  privateInput.description,
  privateInput.screenshot.dataUrl,
  'synthetic-raw-response-body',
  'synthetic-access-token',
  'https://private.nous.test/current-page',
];

async function expectSafeFailure(expected: Record<string, unknown>) {
  const submission = submitFeedback(privateInput);
  await expect(submission).rejects.toBeInstanceOf(FeedbackSubmissionError);
  await expect(submission).rejects.toMatchObject({
    message: 'Invio della segnalazione non riuscito.',
    ...expected,
  });
  const failure = inspect(await submission.catch((error: unknown) => error), { showHidden: true });
  for (const privateValue of privateValues) {
    expect(failure).not.toContain(privateValue);
  }
}

describe('feedback API', () => {
  beforeEach(() => {
    fetchWithSupabaseAuthMock.mockReset();
  });

  test('sends the authenticated feedback contract and returns its persisted state', async () => {
    fetchWithSupabaseAuthMock.mockResolvedValue(
      new Response(
        JSON.stringify({ success: true, feedback: { id: feedbackId, status: 'submitted' } }),
        { status: 200 }
      )
    );

    await expect(
      submitFeedback({
        category: 'bug',
        description: 'Il pulsante non risponde.',
        diagnostics: { consoleEntries: [], pageUrl: 'https://nous.test/library' },
      })
    ).resolves.toEqual({ id: feedbackId, status: 'submitted' });

    expect(fetchWithSupabaseAuthMock).toHaveBeenCalledWith('https://api.nous.test/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category: 'bug',
        description: 'Il pulsante non risponde.',
        diagnostics: { consoleEntries: [], pageUrl: 'https://nous.test/library' },
      }),
    });
  });

  test('preserves a PostgreSQL feedback UUID with a legacy variant', async () => {
    const id = 'cc49c9bd-c90e-449a-c12d-7117d7f16d49';
    fetchWithSupabaseAuthMock.mockResolvedValue(
      Response.json({ success: true, feedback: { id, status: 'pending' } })
    );

    await expect(submitFeedback(privateInput)).resolves.toEqual({ id, status: 'pending' });
  });

  test('distinguishes a rejected request without retaining its original error', async () => {
    const rejection = new TypeError(privateValues.join(' '));
    rejection.name = 'synthetic-access-token';
    fetchWithSupabaseAuthMock.mockRejectedValue(rejection);

    await expectSafeFailure({
      category: 'request-rejected',
      httpStatus: undefined,
      cause: 'authenticated-fetch-rejected',
    });
  });

  test.each([429, 503])('retains HTTP %i without reading the response body', async status => {
    const response = new Response(privateValues.join(' '), { status });
    fetchWithSupabaseAuthMock.mockResolvedValue(response);

    await expectSafeFailure({ category: 'http', httpStatus: status });
    expect(response.bodyUsed).toBe(false);
  });

  test('distinguishes invalid JSON from a failed HTTP response', async () => {
    fetchWithSupabaseAuthMock.mockResolvedValue(
      new Response(privateValues.join(' '), { status: 200 })
    );

    await expectSafeFailure({
      category: 'invalid-response',
      httpStatus: 200,
      cause: 'invalid-json',
    });
  });

  test('distinguishes an interrupted response body from invalid JSON', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.error(new TypeError(privateValues.join(' ')));
      },
    });
    fetchWithSupabaseAuthMock.mockResolvedValue(new Response(stream, { status: 200 }));

    await expectSafeFailure({
      category: 'request-rejected',
      httpStatus: 200,
      cause: 'response-read-failed',
    });
  });

  test('rejects valid JSON with a malformed feedback result', async () => {
    fetchWithSupabaseAuthMock.mockResolvedValue(
      Response.json({ success: true, feedback: { id: feedbackId } })
    );

    await expectSafeFailure({
      category: 'invalid-response',
      httpStatus: 200,
      cause: 'unexpected-payload',
    });
  });

  test.each([
    { id: '', status: 200 },
    { id: 'synthetic-raw-response-body', status: 201 },
  ])('rejects an invalid feedback ID in an HTTP $status response', async ({ id, status }) => {
    fetchWithSupabaseAuthMock.mockResolvedValue(
      Response.json({ success: true, feedback: { id, status: 'pending' } }, { status })
    );

    await expectSafeFailure({
      category: 'invalid-response',
      httpStatus: status,
      cause: 'unexpected-payload',
    });
  });
});
