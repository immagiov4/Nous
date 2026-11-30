import { CoursePlanningPreferencesSchema } from '@shared/course/coursePlanningControls';
import { buildCoursePlanningInstructions } from '@shared/course/coursePlanningInstructions';
import { normalizeLessonInstructionPacks } from '@shared/lesson/lessonInstructionPacks';

import type { GlobalModelConfig } from '../../config/modelConfig.js';
import {
  readLessonAuthoringContext,
  readPreviousLessonTitles,
} from '../../projects/lessons/projectLesson.js';
import type { ProjectSnapshot, ProjectStore } from '../../projects/persistence/types.js';
import {
  buildArchiveSourceContext,
  buildMappedSourceContext,
  buildStoredDocumentSourceContext,
  LessonSourceUnavailableError,
  parseResearchSource,
  type ResearchSource,
  readAuthoritativePrimarySourceId,
  readExistingDossier,
  readProjectLanguage,
} from './lessonGenerationSources.js';
import type { LessonGenerationInput } from './lessonGenerationTypes.js';

export const buildLessonPedagogicalContext = (
  project: ProjectSnapshot,
  section: Record<string, unknown>
): string => {
  const { parent, researchLesson, syllabusItem } = readLessonAuthoringContext(
    project,
    String(section.id),
    section.parentId
  );
  const coursePreferences = CoursePlanningPreferencesSchema.parse(project.userProfile ?? {});
  return [
    buildCoursePlanningInstructions(
      coursePreferences,
      project.sourceKind === 'document' || project.sourceKind === 'codebase'
    ),
    typeof section.contextPrompt === 'string' && section.contextPrompt.trim()
      ? `SPECIFIC LESSON OBJECTIVE:\n${section.contextPrompt.trim()}`
      : '',
    parent
      ? `PARENT LESSON CONTEXT:\n${JSON.stringify({
          content: typeof parent.content === 'string' ? parent.content : '',
          description: typeof parent.description === 'string' ? parent.description : '',
          title: typeof parent.title === 'string' ? parent.title : '',
        })}`
      : '',
    project.userProfile ? `USER LEARNING PROFILE:\n${JSON.stringify(project.userProfile)}` : '',
    syllabusItem ? `SYLLABUS ENTRY:\n${JSON.stringify(syllabusItem)}` : '',
    researchLesson ? `LESSON RESEARCH PLAN:\n${JSON.stringify(researchLesson)}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
};

export const resolveLessonSourceMaterials = async ({
  project,
  projectId,
  section,
  sectionId,
  signal,
  store,
  userId,
  config,
}: {
  project: ProjectSnapshot;
  config?: GlobalModelConfig;
  projectId: string;
  section: Record<string, unknown>;
  sectionId: string;
  signal: AbortSignal;
  store: ProjectStore;
  userId: string;
}) => {
  const archiveContext = await buildArchiveSourceContext(store, userId, projectId, section);
  let sourceContext = archiveContext || buildMappedSourceContext(project, section);
  if (!sourceContext && project.sourceKind === 'document') {
    sourceContext = await buildStoredDocumentSourceContext({
      store,
      userId,
      projectId,
      section,
      signal,
      primarySourceId: readAuthoritativePrimarySourceId(project),
      config,
      source: project.source,
    });
    if (!sourceContext) throw new LessonSourceUnavailableError();
  }
  const existingDossier = readExistingDossier(project, sectionId);
  const existingSources = Array.isArray(existingDossier?.sources)
    ? existingDossier.sources.flatMap(source => {
        const parsed = parseResearchSource(source);
        return parsed ? [parsed] : [];
      })
    : [];
  return { existingDossier, existingSources, sourceContext };
};

export const buildLessonGenerationInput = ({
  config,
  coverageGaps,
  project,
  refreshResearch = false,
  researchSources,
  section,
  sectionId,
  signal,
  sourceContext,
}: {
  config: GlobalModelConfig;
  coverageGaps?: string[];
  project: ProjectSnapshot;
  refreshResearch?: boolean;
  researchSources: ResearchSource[];
  section: Record<string, unknown>;
  sectionId: string;
  signal: AbortSignal;
  sourceContext: string;
}) => {
  const sectionDescription = typeof section.description === 'string' ? section.description : '';
  const sectionTitle = typeof section.title === 'string' ? section.title : sectionId;
  const generationInput: LessonGenerationInput = {
    config,
    coverageGaps,
    description: sectionDescription,
    generationNotes:
      typeof project.learningPlan?.generationNotes === 'string'
        ? project.learningPlan.generationNotes
        : undefined,
    imageCandidates: [],
    instructionPacks: Array.isArray(section.instructionPacks)
      ? normalizeLessonInstructionPacks(section.instructionPacks)
      : [],
    language: readProjectLanguage(project),
    pedagogicalContext: buildLessonPedagogicalContext(project, section),
    previousLessonTitles: readPreviousLessonTitles(project),
    refreshResearch,
    researchContext: '',
    sectionTitle,
    signal,
    sourceContext,
    sources: researchSources,
  };
  return { generationInput, sectionDescription, sectionTitle };
};
