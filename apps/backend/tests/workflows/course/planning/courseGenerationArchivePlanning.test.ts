import { SOURCE_ARCHIVE_LESSON_CONTEXT_MAX_BYTES } from '@shared/source/sourceArchiveSelectors';
import { describe, expect, test, vi } from 'vitest';
import { getGlobalModelConfig } from '../../../../src/config/modelConfig.js';

import { SourceArchiveAccess } from '../../../../src/projects/sources/sourceArchiveAccess.js';
import { createPreviousVerificationCriteriaCourseGenerationWorkflow } from '../../../../src/workflows/course/generation/courseGenerationWorkflow.js';
import {
  CoursePlanVerificationStateSchema,
  CourseResearchStateSchema,
  preControlsCourseGenerationStateSchemas,
  preDiagnosticCourseGenerationStateSchemas,
  preRoutingCourseGenerationStateSchemas,
  preVerificationCriteriaCourseGenerationStateSchemas,
  previousCourseGenerationStateSchemas,
  validateRefinedCoursePlan,
} from '../../../../src/workflows/course/generation/courseGenerationWorkflowContract.js';
import {
  createCourseArchivePlanningStages,
  type OpenedCourseArchive,
} from '../../../../src/workflows/course/planning/courseGenerationArchivePlanning.js';
import {
  preserveCoursePlanRefinementFeedback,
  resumeCoursePlanRefinementInput,
} from '../../../../src/workflows/course/planning/coursePlanRefinementFeedback.js';
import { createCoursePlanVerifier } from '../../../../src/workflows/course/planning/coursePlanVerification.js';
import {
  retryCorrective,
  WorkflowStepError,
} from '../../../../src/workflows/runtime/retryPolicy.js';
import type { WorkflowProviderEffectExecutor } from '../../../../src/workflows/shared/types.js';
import { indexWorkflowNodes } from '../../../../src/workflows/shared/workflowNodeIndex.js';

const immediateProviderEffect: WorkflowProviderEffectExecutor = {
  run: async ({ operation, outputSchema }) => outputSchema.parse(await operation()),
};

const researchState = CourseResearchStateSchema.parse({
  context: {
    assessmentSummary: 'USER: Voglio capire questa base di codice.',
    language: 'Italiano',
    profile: null,
    sourceNames: ['src.zip'],
    sources: [
      {
        hash: 'a'.repeat(64),
        id: 'source-archive',
        kind: 'archive',
        mimeType: 'application/zip',
        name: 'src.zip',
      },
    ],
    topic: 'Architettura del progetto',
  },
  projectRevision: 4,
  request: { mode: 'document', projectId: 'project-1', userId: 'user-1' },
  research: {
    web: { brief: 'Panoramica esterna.', sources: [] },
    youtube: { candidates: [], context: '', rationale: '', status: 'unavailable' },
  },
  stage: 'research',
  strategy: 'archive',
});

const rawArchivePlan = (path = 'src/index.ts') => ({
  lessonCountReason: 'Una lezione introduce il confine principale.',
  modules: [
    {
      description: 'Ingresso e dipendenze',
      lessons: [
        {
          description: 'Comprendere il punto di ingresso.',
          guidingQuestions: ['Come parte il sistema?'],
          instructionPacks: [],
          keyConcepts: ['bootstrap'],
          miniLab: null,
          prerequisites: [],
          simplificationRisks: [],
          sourceArchiveSelectors: [{ kind: 'file' as const, path }],
          sourceUrls: [],
          title: 'Il punto di ingresso',
          type: 'core' as const,
        },
      ],
      title: 'Fondamenti',
      type: 'core' as const,
    },
  ],
  summary: 'Percorso nella base di codice.',
  title: 'Architettura del progetto',
});

const createArchive = (byteSize = 32): OpenedCourseArchive => {
  const bytes = new TextEncoder().encode('export const start = () => undefined;');
  const entries = [
    { kind: 'directory' as const, path: 'src' },
    {
      byteSize,
      contentKind: 'text' as const,
      hash: 'b'.repeat(64),
      kind: 'file' as const,
      path: 'src/index.ts',
      preview: 'export const start = () => undefined;',
    },
  ];
  return {
    access: new SourceArchiveAccess({
      index: { entries },
      maxContextBytes: SOURCE_ARCHIVE_LESSON_CONTEXT_MAX_BYTES,
      readByteRange: async (_path, start, endExclusive) => bytes.slice(start, endExclusive),
      readBytes: async () => bytes,
    }),
    index: {
      entries,
      version: {
        representationHash: 'b'.repeat(64),
        sourceHash: 'a'.repeat(64),
        sourceId: 'source-archive',
      },
    },
  };
};

const stageContext = (input: typeof researchState) => ({
  attemptNumber: 1,
  config: { maxAttempts: 3, models: {} as never, timeoutMs: 1 },
  execution: { nodeInstanceId: 'draft-course-plan', runId: 'run-1' },
  idempotencyKey: 'draft-key',
  input,
  providerEffect: immediateProviderEffect,
  retryFeedback: '',
  signal: new AbortController().signal,
});

const verification = {
  refinementConditions: [],
  conditionAssessments: [],
  coverage: { feedback: 'Copertura adeguata.', status: 'pass' as const },
  duplication: { feedback: 'Nessuna duplicazione.', status: 'pass' as const },
  fragmentation: {
    canGroupCoherently: false,
    feedback: 'La struttura e coerente.',
    moduleIds: [],
  },
  granularity: { feedback: 'Granularita adeguata.', status: 'pass' as const },
  moduleCohesion: { feedback: 'Modulo coeso.', status: 'pass' as const },
  prerequisites: { feedback: 'Prerequisiti coerenti.', status: 'pass' as const },
  progression: { feedback: 'Progressione coerente.', status: 'pass' as const },
  proportionality: { feedback: 'Proporzioni adeguate.', status: 'pass' as const },
  summary: 'Il piano puo essere raffinato conservando i selettori.',
  verdict: 'pass' as const,
};

describe('course archive planning', () => {
  test.each([
    ['pre-criteria', preVerificationCriteriaCourseGenerationStateSchemas],
    ['pre-routing', preRoutingCourseGenerationStateSchemas],
    ['pre-diagnostic', preDiagnosticCourseGenerationStateSchemas],
    ['pre-controls', preControlsCourseGenerationStateSchemas],
    ['previous', previousCourseGenerationStateSchemas],
  ])('executes refinement of a %s persisted review without criteria arrays', async (_version, schemas) => {
    const reviewModel = vi.fn().mockResolvedValue(verification);
    const stages = createCourseArchivePlanningStages({
      generateObject: vi.fn().mockResolvedValue(rawArchivePlan()) as never,
      openArchive: async () => createArchive(),
      verifyRefinedPlan: createCoursePlanVerifier({
        generateObject: reviewModel as never,
        loadVerificationMaterial: async () => ({ sourceContext: '' }),
      }),
    });
    const context = stageContext(researchState);
    const draft = await stages.draftCoursePlan({ ...context, input: researchState });
    const input = schemas.CoursePlanVerificationStateSchema.parse({
      ...draft,
      stage: 'plan-verification',
      verification: {
        ...verification,
        verdict: 'refine',
        coverage: { status: 'needs-refinement', feedback: 'Restore the missing objective.' },
      },
    });
    expect(input.verification).not.toHaveProperty('refinementConditions');
    const definition = createPreviousVerificationCriteriaCourseGenerationWorkflow({
      maxAttempts: 3,
      models: getGlobalModelConfig(),
      timeoutMs: 1,
    });
    const refine = [...indexWorkflowNodes(definition).values()].find(
      entry => entry.node.id === 'refine-course-plan'
    )?.node;
    if (refine?.kind !== 'step') throw new Error('Missing historical refinement node.');
    const restored = refine.inputSchema.parse(input);
    const result = schemas.CourseRefinedPlanStateSchema.parse(
      refine.outputSchema.parse(
        await refine.run({
          ...context,
          config: definition.executionDefaults,
          input: restored,
          services: stages,
        })
      )
    );
    expect(result.refinedVerification.verdict).toBe('pass');
    expect(result.verification).toEqual(input.verification);
    expect(result.rawRefinedPlan).toEqual(rawArchivePlan());
    expect(reviewModel).toHaveBeenCalledOnce();
    const latest = {
      ...input,
      rawDraftPlan: { ...input.rawDraftPlan, summary: 'Latest rejected historical candidate.' },
    };
    const failure = await preserveCoursePlanRefinementFeedback(latest, async () => {
      throw retryCorrective({
        code: 'course_plan_verification_invalid',
        message: 'Invalid review.',
        feedback: 'Retry the review.',
      });
    }).catch(error => error);
    expect(failure).toBeInstanceOf(WorkflowStepError);
    const resumed = resumeCoursePlanRefinementInput(input, failure.failure.feedback);
    expect(resumed.rawDraftPlan.summary).toBe(latest.rawDraftPlan.summary);
    expect(resumed.verification).toEqual(latest.verification);
  });

  test('offers bounded archive tools and persists exact validated selectors', async () => {
    const archive = createArchive();
    const generateObject = vi.fn(async request => {
      await request.tools.get_source_tree.execute({});
      await request.tools.read_source_file.execute({ cursorBytes: 0, path: 'src/index.ts' });
      return rawArchivePlan();
    });
    const stages = createCourseArchivePlanningStages({
      generateObject: generateObject as never,
      now: () => '2026-07-30T12:00:00.000Z',
      openArchive: vi.fn(async () => archive),
      verifyRefinedPlan: vi.fn(async () => verification),
    });

    const result = await stages.draftCoursePlan(stageContext(researchState));

    expect(result.plan.modules[0]?.children[0]).toMatchObject({
      id: 'module-1-lesson-1',
      sourceArchiveSelectors: [{ kind: 'file', path: 'src/index.ts' }],
    });
    expect(generateObject).toHaveBeenCalledWith(
      expect.objectContaining({
        maxToolSteps: 12,
        tools: expect.objectContaining({
          get_source_tree: expect.any(Object),
          list_source_directory: expect.any(Object),
          read_source_file: expect.any(Object),
          search_source_text: expect.any(Object),
        }),
      })
    );
  });

  test('returns corrective feedback for a selector that exceeds the established lesson limit', async () => {
    const stages = createCourseArchivePlanningStages({
      generateObject: vi.fn(async () => rawArchivePlan()) as never,
      openArchive: vi.fn(async () => createArchive(SOURCE_ARCHIVE_LESSON_CONTEXT_MAX_BYTES + 1)),
      verifyRefinedPlan: vi.fn(async () => verification),
    });

    await expect(stages.draftCoursePlan(stageContext(researchState))).rejects.toThrowError(
      expect.objectContaining({
        failure: expect.objectContaining({
          code: 'course_archive_selector_invalid',
          kind: 'corrective',
        }),
      })
    );
  });

  test('carries closed conditions and archive selectors into the next refinement', async () => {
    const initialVerification = {
      ...verification,
      refinementConditions: [
        { dimension: 'granularity' as const, passCondition: 'Name one bootstrap responsibility.' },
        { dimension: 'prerequisites' as const, passCondition: 'Declare TypeScript knowledge.' },
      ],
      granularity: { status: 'needs-refinement' as const, feedback: 'Narrow the scope.' },
      prerequisites: { status: 'needs-refinement' as const, feedback: 'Declare entry knowledge.' },
      verdict: 'refine' as const,
    };
    const reviewModel = vi
      .fn()
      .mockResolvedValueOnce({
        ...verification,
        verdict: 'refine',
        conditionAssessments: [
          { dimension: 'granularity', met: false, evidence: 'Two responsibilities remain.' },
          { dimension: 'prerequisites', met: true, evidence: 'TypeScript is declared.' },
        ],
      })
      .mockResolvedValueOnce({
        ...verification,
        conditionAssessments: [
          { dimension: 'granularity', met: true, evidence: 'Bootstrap responsibility is named.' },
        ],
      });
    const stages = createCourseArchivePlanningStages({
      generateObject: vi.fn().mockResolvedValue(rawArchivePlan()) as never,
      openArchive: async () => createArchive(),
      verifyRefinedPlan: createCoursePlanVerifier({
        generateObject: reviewModel as never,
        loadVerificationMaterial: async () => ({ sourceContext: '' }),
      }),
    });
    const draft = await stages.draftCoursePlan(stageContext(researchState));
    const input = CoursePlanVerificationStateSchema.parse({
      ...draft,
      stage: 'plan-verification',
      verification: initialVerification,
    });
    const context = { ...stageContext(researchState), input };
    const failure = await stages.refineCoursePlan(context).catch(error => error);
    expect(failure).toBeInstanceOf(WorkflowStepError);
    const result = await stages.refineCoursePlan({
      ...context,
      attemptNumber: 2,
      retryFeedback: (failure as WorkflowStepError).failure.feedback ?? '',
      retryFeedbackSourceAttemptNumber: 1,
    });
    expect(result.refinedVerification.verdict).toBe('pass');
    expect(result.refinedVerification.prerequisites.status).toBe('pass');
    expect(result.rawRefinedPlan.modules[0].lessons[0].sourceArchiveSelectors).toEqual([
      { kind: 'file', path: 'src/index.ts' },
    ]);
  });

  test.each([
    'generation',
    'missing-assessment',
    'duplicate-assessment',
  ])('resumes the latest valid candidate after a %s contract failure', async failureStage => {
    const initialVerification = {
      ...verification,
      granularity: {
        status: 'needs-refinement' as const,
        feedback: 'Name one core responsibility.',
      },
      refinementConditions: [
        { dimension: 'granularity' as const, passCondition: 'Name one core responsibility.' },
      ],
      verdict: 'refine' as const,
    };
    const candidate = rawArchivePlan();
    candidate.summary = 'A refined candidate that preserves completed improvements.';
    candidate.modules[0].lessons[0].keyConcepts = ['One core responsibility'];
    const assessment = {
      dimension: 'granularity' as const,
      met: true,
      evidence: 'One core responsibility is named.',
    };
    const acceptedReview = { ...verification, conditionAssessments: [assessment] };
    const reviewModel = vi.fn();
    const generateObject = vi.fn().mockResolvedValue(candidate);
    if (failureStage === 'generation') {
      generateObject.mockRejectedValueOnce(
        retryCorrective({
          code: 'course_plan_generation_invalid',
          message: 'Invalid generated plan.',
          feedback: 'Repair the generated plan.',
        })
      );
    } else {
      reviewModel.mockResolvedValueOnce({
        ...verification,
        conditionAssessments: failureStage === 'missing-assessment' ? [] : [assessment, assessment],
      });
    }
    reviewModel.mockResolvedValue(acceptedReview);
    const stages = createCourseArchivePlanningStages({
      generateObject: generateObject as never,
      openArchive: async () => createArchive(),
      verifyRefinedPlan: createCoursePlanVerifier({
        generateObject: reviewModel as never,
        loadVerificationMaterial: async () => ({ sourceContext: '' }),
      }),
    });
    const draftStages = createCourseArchivePlanningStages({
      generateObject: vi.fn().mockResolvedValue(rawArchivePlan()) as never,
      openArchive: async () => createArchive(),
      verifyRefinedPlan: vi.fn().mockResolvedValue(verification),
    });
    const draft = await draftStages.draftCoursePlan(stageContext(researchState));
    const input = CoursePlanVerificationStateSchema.parse({
      ...draft,
      stage: 'plan-verification',
      verification: initialVerification,
    });
    const context = { ...stageContext(researchState), input };
    const failure = await stages.refineCoursePlan(context).catch(error => error);
    expect(failure).toBeInstanceOf(WorkflowStepError);
    expect(failure.failure.code).toBe(
      failureStage === 'generation'
        ? 'course_plan_generation_invalid'
        : 'course_plan_verification_invalid'
    );
    const snapshot = JSON.parse(failure.failure.feedback);
    const expectedCandidate = failureStage === 'generation' ? input.rawDraftPlan : candidate;
    expect(snapshot.rejectedCandidate.rawPlan).toEqual(expectedCandidate);
    expect(snapshot.verification).toEqual(initialVerification);
    const result = await stages.refineCoursePlan({
      ...context,
      attemptNumber: 2,
      retryFeedback: failure.failure.feedback,
      retryFeedbackSourceAttemptNumber: 1,
    });
    const nextPrompt = generateObject.mock.calls[1][0].prompt;
    const restoredCandidate = JSON.parse(nextPrompt.split('PLAN TO REFINE:\n')[1].split('\n')[0]);
    expect(restoredCandidate).toEqual(expectedCandidate);
    expect(result.rawRefinedPlan).toEqual(candidate);
    expect(result.refinedVerification.verdict).toBe('pass');
    expect(result.refinedVerification.prerequisites).toEqual(initialVerification.prerequisites);
  });

  test('refines the durable draft without invoking the draft stage again', async () => {
    const archive = createArchive();
    const generateObject = vi.fn(async () => rawArchivePlan());
    const requestedKeys: string[] = [];
    const providerEffect: WorkflowProviderEffectExecutor = {
      run: async ({ key, operation, outputSchema }) => {
        requestedKeys.push(key);
        return outputSchema.parse(await operation());
      },
    };
    const stages = createCourseArchivePlanningStages({
      generateObject: generateObject as never,
      openArchive: vi.fn(async () => archive),
      verifyRefinedPlan: vi.fn(async () => verification),
    });
    const draft = await stages.draftCoursePlan(stageContext(researchState));
    const verified = CoursePlanVerificationStateSchema.parse({
      ...draft,
      stage: 'plan-verification',
      verification,
    });

    const result = await stages.refineCoursePlan({
      ...stageContext(researchState),
      attemptNumber: 2,
      execution: { nodeInstanceId: 'refine-course-plan', runId: 'run-1' },
      idempotencyKey: 'refine-key',
      input: verified,
      providerEffect,
      retryFeedback: 'Correggi il piano rifiutato dal primo tentativo.',
      retryFeedbackSourceAttemptNumber: 1,
    });
    const finalPlan = validateRefinedCoursePlan(result);

    expect(result.refinedPlan.plan.modules[0]?.children[0]).toMatchObject({
      sourceArchiveSelectors: [{ kind: 'file', path: 'src/index.ts' }],
    });
    expect(result.rawRefinedPlan.modules[0]?.lessons[0]).toMatchObject({
      sourceArchiveSelectors: [{ kind: 'file', path: 'src/index.ts' }],
    });
    expect(finalPlan.plan.modules[0]?.children[0]).toMatchObject({
      sourceArchiveSelectors: [{ kind: 'file', path: 'src/index.ts' }],
    });
    expect(generateObject).toHaveBeenCalledTimes(2);
    expect(requestedKeys).toEqual([
      'generate-refined-plan:correction:1',
      'verify-refined-plan:criteria-v1:correction:1',
    ]);
  });
});
