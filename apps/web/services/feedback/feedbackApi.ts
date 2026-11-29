import * as z from 'zod';
import { fetchWithSupabaseAuth } from '../auth/supabaseAuth.ts';
import { getBackendUrl } from '../openrouter/config.ts';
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
    id: z.string(),
    status: z.enum(['pending', 'submitted']),
  }),
});

export type SubmittedFeedback = z.infer<typeof feedbackResponseSchema>['feedback'];

type FeedbackFailure =
  | { category: 'network'; cause: 'request-rejected'; httpStatus?: never }
  | { category: 'http'; httpStatus: number; cause?: never }
  | {
      category: 'invalid-response';
      httpStatus: number;
      cause: 'json-read-failed' | 'unexpected-payload';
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
    throw new FeedbackSubmissionError({ category: 'network', cause: 'request-rejected' });
  }

  const httpStatus = response.status;
  if (!response.ok) throw new FeedbackSubmissionError({ category: 'http', httpStatus });
  const body: unknown = await response.json().catch(() => {
    throw new FeedbackSubmissionError({
      category: 'invalid-response',
      httpStatus,
      cause: 'json-read-failed',
    });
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
