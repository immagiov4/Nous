import { createHash } from 'node:crypto';
import { isRecord } from '../../utils/validation.js';
import { canonicalJson } from '../shared/schemaFingerprint.js';

export interface LessonVisualContext {
  readonly lessonMarkdown: string;
  readonly sectionDescription: string;
  readonly sectionTitle: string;
}

export const buildLessonVisualContextFingerprint = (context: LessonVisualContext): string =>
  createHash('sha256')
    .update(
      JSON.stringify([context.lessonMarkdown, context.sectionDescription, context.sectionTitle])
    )
    .digest('hex');

export const buildLessonVisualLayoutFingerprint = (blocks: readonly unknown[]): string =>
  createHash('sha256')
    .update(
      canonicalJson(
        blocks.map(block =>
          isRecord(block) && block.type === 'generated-visual' ? block.slotId : block
        )
      )
    )
    .digest('hex');
