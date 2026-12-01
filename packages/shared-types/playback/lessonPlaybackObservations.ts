import * as z from 'zod';

export const PLAYBACK_DECISION_HEADER = 'x-nous-playback-decision';
export const PLAYBACK_CANCELLATION_CAUSE_HEADER = 'x-nous-playback-cancellation-cause';
export const PLAYBACK_PREPARATION_CONCURRENCY = 3;
export const PLAYBACK_BUFFER_SECONDS = 60;

const playbackBoundary = {
  sessionId: z.uuid(),
  epoch: z.int().nonnegative(),
  blockIndex: z.int().nonnegative(),
};

export const PlaybackDecisionSchema = z.strictObject({
  ...playbackBoundary,
  leadTimeMs: z.number().nullable(),
  horizonSeconds: z.number().nonnegative(),
  concurrency: z.int().positive(),
  queueWaitMs: z.number().nonnegative(),
});

export const PlaybackStallSchema = z.strictObject({
  ...playbackBoundary,
  lessonKey: z.string().length(64),
  boundaryAtMs: z.int().nonnegative(),
  readyAheadSeconds: z.number().nonnegative(),
  blockedRunId: z.uuid().optional(),
  stage: z
    .enum([
      'queue',
      'previous-cancellation',
      'server',
      'download-decode',
      'visual-queue',
      'visuals',
    ])
    .optional(),
});

export type PlaybackDecision = z.infer<typeof PlaybackDecisionSchema>;
export type PlaybackStall = z.infer<typeof PlaybackStallSchema>;

export const PlaybackCancellationCauseSchema = z.enum([
  'audio-error',
  'close',
  'finished',
  'lesson-changed',
  'pause',
  'preparation-failed',
  'prewarm-failed',
  'replaced',
  'seek',
  'voice-changed',
]);
export type PlaybackCancellationCause = z.infer<typeof PlaybackCancellationCauseSchema>;
