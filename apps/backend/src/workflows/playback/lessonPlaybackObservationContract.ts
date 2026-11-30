import type { PlaybackDecision, PlaybackStall } from '@shared/playback/lessonPlaybackObservations';

export const LESSON_PLAYBACK_WORKFLOW_ID = 'prepare-lesson-playback-block';

export interface PlaybackTarget {
  userId: string;
  projectId: string;
  sectionId: string;
}

type PlaybackBoundaryTarget = PlaybackTarget & {
  incarnationId: string;
  blockId: string;
  lessonKey: string;
};

export type PlaybackDecisionObservation = PlaybackDecision &
  PlaybackBoundaryTarget & { receivedAtMonotonicMs?: number };

export interface PlaybackObservationStore {
  recordDecision(input: PlaybackDecisionObservation & { runId?: string }): Promise<void>;
  recordStall(input: PlaybackStall & PlaybackBoundaryTarget): Promise<void>;
}
