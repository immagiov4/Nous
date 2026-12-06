import { createHash } from 'node:crypto';
import { findResearchLesson } from '../../../projects/lessons/projectLesson.js';
import type { ProjectSnapshotWithRevision } from '../../../projects/persistence/types.js';
import { readProjectLanguage } from '../../../services/lesson-generation/lessonGenerationSources.js';
import type { BankStartInput } from './contracts.js';

const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

export function projectVisualBankInput(
  { snapshot: project, incarnationId }: ProjectSnapshotWithRevision,
  userId: string
): BankStartInput {
  const sections = [
    ...(project.learningPlan?.modules ?? []).flatMap(module => module.children ?? []),
    ...(project.learningPlan?.sections ?? []),
  ];
  const lessons = new Map<string, BankStartInput['lessons'][number]>();
  for (const section of sections) {
    if (
      !section.id ||
      section.kind === 'exercise' ||
      section.kind === 'module' ||
      lessons.has(section.id)
    )
      continue;
    const plan = findResearchLesson(project, section.id) ?? section;
    lessons.set(section.id, {
      lessonId: section.id,
      description: [section.title, plan.description]
        .filter(part => typeof part === 'string')
        .join('\n'),
      keyConcepts: strings(plan.keyConcepts),
      guidingQuestions: strings(plan.guidingQuestions),
      sourceUrls: strings(plan.sourceUrls),
      hasSourceImage: Array.isArray(section.imageRefs) && section.imageRefs.length > 0,
    });
  }
  const targetLanguage = readProjectLanguage(project);
  // Project revisions also change on navigation and lesson saves. Hash only the immutable plan inputs.
  const plan = [...lessons.values()];
  const digest = createHash('sha256')
    .update(
      JSON.stringify([targetLanguage, plan.map(({ hasSourceImage: _image, ...brief }) => brief)])
    )
    .digest();
  return {
    courseId: project.id,
    incarnationId,
    projectId: project.id,
    userId,
    targetLanguage,
    planRevision: digest.readUIntBE(0, 6),
    lessons: plan,
  };
}
