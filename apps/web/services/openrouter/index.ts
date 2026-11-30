export { getPdfTextSession, validatePdfTextSource } from './artifacts/pdfAssets.ts';
export {
  buildAssessmentDocumentContextFromSourceSet,
  buildAssessmentDocumentContextFromTextSource,
  buildAssessmentDocumentPrompt,
} from './course/assessment.ts';
export {
  generateDurableCourse,
  repairDurablePdfMapping,
  resumeActiveDurableCourse,
  resumeDurableCourse,
} from './course/courseGenerationClient.ts';
export {
  cancelCourseInterview,
  getActiveCourseInterview,
  resumeCourseInterview,
  sendCourseDiagnosticSubmission,
  sendCourseInterviewAnswer,
  sendCourseInterviewDecision,
  startCourseInterview,
} from './course/courseInterviewClient.ts';
export type {
  GenerationProgressSnapshot,
  GenerationStatusReporter,
} from './course/generationProgress.ts';
export { createGenerationProgressObserver } from './course/generationProgress.ts';
export { buildPdfTextIndex } from './documentIndex/index.ts';
export {
  generateApplicationExerciseBrief,
  getExercisePrerequisiteGaps,
} from './exercises/brief.ts';
export { generateApplicationExerciseFeedback } from './exercises/evaluation.ts';
export { generateApplicationExercisePlacements } from './exercises/placement.ts';
export type { DurableLessonRecovery } from './lesson/lessonGenerationClient.ts';
export {
  clearDurableLessonForceRegenerationIntent,
  clearDurableLessonRequestsForProject,
  generateDurableLesson,
  generateDurableSublesson,
  hasDurableLessonRequest,
  hasDurableSublessonRequest,
  isDurableSublessonRequestForSection,
  LessonGenerationBusyError,
  resolveDurableSublessonRequestForParent,
  resolveDurableSublessonRequestForSection,
  retainDurableLessonForceRegenerationIntent,
} from './lesson/lessonGenerationClient.ts';
export { checkTTSStatus, generateSpeech, getTTSModels, getTTSVoices } from './speech/tts.ts';
export {
  MODEL_ASSESSMENT,
  MODEL_CONTEXT,
  MODEL_FLASH,
  MODEL_REASONING,
  MODEL_RESEARCH_DOSSIER,
  MODEL_RESEARCH_PLANNER,
} from './transport/shared.ts';
