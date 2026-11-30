import * as z from 'zod';
import { fetchWithSupabaseAuth } from '../auth/supabaseAuth.ts';
import { getBackendUrl } from '../openrouter/transport/config.ts';
import type { FeedbackDiagnosticsSnapshot } from './browserDiagnostics.ts';

export type FeedbackCategory = 'bug' | 'enhancement';

export interface FeedbackScreenshot {
  dataUrl: string;
}

export interface SubmitFeedbackInput {
  category: FeedbackCategory;
  description: string;
  diagnostics?: FeedbackDiagnosticsSnapshot;
  screenshot?: FeedbackScreenshot;
  title?: string;
}

const feedbackResponseSchema = z.object({
  success: z.literal(true),
  feedback: z.object({
    // Match PostgreSQL's canonical UUID output, including legacy variants.
    id: z.guid(),
    status: z.enum(['pending', 'submitted']),
  }),
});

export type SubmittedFeedback = z.infer<typeof feedbackResponseSchema>['feedback'];

type FeedbackFailure =
  | { category: 'request-rejected'; cause: 'authenticated-fetch-rejected'; httpStatus?: never }
  | { category: 'request-rejected'; cause: 'response-read-failed'; httpStatus: number }
  | { category: 'http'; httpStatus: number; cause?: never }
  | {
      category: 'invalid-response';
      httpStatus: number;
      cause: 'invalid-json' | 'unexpected-payload';
    };

export class FeedbackSubmissionError extends Error {
  readonly category: FeedbackFailure['category'];
  readonly httpStatus: FeedbackFailure['httpStatus'];
  override readonly cause: FeedbackFailure['cause'];

  constructor(failure: FeedbackFailure) {
    super('Invio della segnalazione non riuscito.');
    this.name = 'FeedbackSubmissionError';
    this.category = failure.category;
    this.httpStatus = failure.httpStatus;
    // The original rejection or parser error can contain private request or response data.
    this.cause = failure.cause;
  }
}

export const submitFeedback = async (input: SubmitFeedbackInput): Promise<SubmittedFeedback> => {
  let response: Response;
  try {
    response = await fetchWithSupabaseAuth(`${getBackendUrl()}/api/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  } catch {
    // The authenticated helper can also reject while refreshing the session.
    throw new FeedbackSubmissionError({
      category: 'request-rejected',
      cause: 'authenticated-fetch-rejected',
    });
  }

  const httpStatus = response.status;
  if (!response.ok) throw new FeedbackSubmissionError({ category: 'http', httpStatus });
  const body: unknown = await response.json().catch((error: unknown) => {
    throw new FeedbackSubmissionError(
      error instanceof SyntaxError
        ? { category: 'invalid-response', httpStatus, cause: 'invalid-json' }
        : { category: 'request-rejected', httpStatus, cause: 'response-read-failed' }
    );
  });
  const parsed = feedbackResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new FeedbackSubmissionError({
      category: 'invalid-response',
      httpStatus,
      cause: 'unexpected-payload',
    });
  }
  return parsed.data.feedback;
};
