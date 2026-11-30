import { describe, expect, test, vi } from 'vitest';
import { getGlobalModelConfig } from '../../../../src/config/modelConfig.js';
import { CodexAppServerError } from '../../../../src/services/providers/codexAppServer.js';
import type { YouTubeResearchOutcome } from '../../../../src/services/sources/youtubeResearch.js';
import {
  ApifyProviderError,
  ApifyYouTubeProvider,
} from '../../../../src/services/sources/youtubeResearch.js';
import { CourseModelProviderError } from '../../../../src/workflows/course/generation/courseGenerationModel.js';
import { createCourseResearchServices } from '../../../../src/workflows/course/generation/courseGenerationResearch.js';
import {
  type CourseGenerationWorkflowConfig,
  type CourseGenerationWorkflowServices,
  createCourseGenerationWorkflow,
} from '../../../../src/workflows/course/generation/courseGenerationWorkflow.js';
import type {
  CoursePreparationState,
  CourseResearchState,
  CourseWebResearch,
  CourseYoutubeQueryInput,
  CourseYoutubeResearch,
} from '../../../../src/workflows/course/generation/courseGenerationWorkflowContract.js';
import { retryCorrective } from '../../../../src/workflows/runtime/retryPolicy.js';
import type {
  FanOutDefinition,
  FanOutResult,
  StepDefinition,
  WorkflowNode,
} from '../../../../src/workflows/shared/types.js';
import { indexWorkflowNodes } from '../../../../src/workflows/shared/workflowNodeIndex.js';
import { checkpointCourseStage } from '../../shared/workflowStageTestHarness.js';

const config: CourseGenerationWorkflowConfig = {
  maxAttempts: 3,
  models: getGlobalModelConfig(),
  timeoutMs: 600_000,
};

const allSourcesRouting = {
  suppliedSourcesSufficient: false,
  rationale: 'Multiple sources help.',
  channels: [
    { type: 'web', selected: true, rationale: 'Current facts.' },
    { type: 'youtube', selected: true, rationale: 'Demonstrations.' },
  ],
};

const prepared: CoursePreparationState = {
  context: {
    assessmentSummary: 'USER: Voglio capire i sistemi distribuiti.',
    language: 'Italiano',
    profile: {
      context: 'Studente di informatica',
      experienceLevel: 'base',
      goals: 'Capire i fondamenti',
      language: 'Italiano',
      learningStyle: 'esempi',
      topic: 'Sistemi distribuiti',
    },
    sourceNames: [],
    sources: [],
    topic: 'Sistemi distribuiti',
  },
  projectRevision: 2,
  request: { mode: 'learn', projectId: 'project-1', userId: 'user-1' },
  stage: 'prepared',
  strategy: 'learn',
};

const stageContext = <Input>(input: Input, attemptNumber = 1) => ({
  attemptNumber,
  config,
  execution: { nodeInstanceId: 'research', runId: 'run-1' },
  idempotencyKey: 'research-key',
  input,
  retryFeedback: '',
  signal: new AbortController().signal,
});

const findNode = (id: string): WorkflowNode => {
  const definition = createCourseGenerationWorkflow(config);
  const node = [...indexWorkflowNodes(definition).values()].find(
    entry => entry.node.id === id
  )?.node;
  if (!node) throw new Error(`Missing test workflow node ${id}.`);
  return node;
};

const runStep = <Input, Output>(
  id: string,
  input: Input,
  services: CourseGenerationWorkflowServices,
  attemptNumber = 1
): Promise<Output> => {
  const node = findNode(id);
  if (node.kind !== 'step') throw new Error(`${id} is not a step.`);
  return (
    node as StepDefinition<
      Input,
      Output,
      CourseGenerationWorkflowConfig,
      CourseGenerationWorkflowServices
    >
  ).run({ ...stageContext(input, attemptNumber), services });
};

const fanIn = <ParentInput, ItemInput, ItemOutput, Output>(
  id: string,
  results: readonly FanOutResult<ItemInput, ItemOutput>[],
  parentInput: ParentInput
): Output => {
  const node = findNode(id);
  if (node.kind !== 'fanOut') throw new Error(`${id} is not a fan-out.`);
  return (
    node as FanOutDefinition<
      ParentInput,
      ItemInput,
      ItemOutput,
      Output,
      CourseGenerationWorkflowConfig,
      CourseGenerationWorkflowServices
    >
  ).fanIn(results, parentInput);
};

const workflowServices = (
  services: ReturnType<typeof createCourseResearchServices>
): CourseGenerationWorkflowServices => services as CourseGenerationWorkflowServices;

const youtubeOutcome = (title: string, url: string, text: string): YouTubeResearchOutcome => ({
  context: `RAW_QUERY_CONTEXT_${text}`,
  discoveredVideoCount: 1,
  rationale: 'Transcript disponibile.',
  videoCandidates: [
    {
      segments: [{ endSeconds: 20, startSeconds: 10, text }],
      title,
      url,
    },
  ],
});

type YoutubeCollection = {
  failures: Array<{ retryAfterMs?: number }>;
  outcomes: YouTubeResearchOutcome[];
  state: CoursePreparationState;
};

type ResearchBranchInput = {
  branch: 'web' | 'youtube';
  state: CoursePreparationState;
};

type ResearchBranchOutput =
  | { branch: 'web'; research: CourseWebResearch }
  | { branch: 'youtube'; research: CourseYoutubeResearch };

const collectYoutube = (
  results: readonly FanOutResult<CourseYoutubeQueryInput, YouTubeResearchOutcome>[]
): YoutubeCollection =>
  fanIn('research-course-youtube-queries', results, {
    queries: results.map(result => result.input.query),
    state: prepared,
  });

const finalizeYoutube = (
  collection: YoutubeCollection,
  services: CourseGenerationWorkflowServices
): Promise<ResearchBranchOutput> =>
  runStep('finalize-course-youtube-research', collection, services);

const finalizeResearch = (
  results: readonly FanOutResult<ResearchBranchInput, ResearchBranchOutput>[],
  state: CoursePreparationState & { routing: typeof allSourcesRouting }
): Promise<CourseResearchState> =>
  runStep(
    'finalize-selected-course-research',
    fanIn('gather-selected-course-research', results, state),
    {} as CourseGenerationWorkflowServices
  );

describe('course generation research', () => {
  test('supplies the persisted course profile and diagnostic context even without assessment messages', async () => {
    const generateObject = vi
      .fn()
      .mockResolvedValue({ ...allSourcesRouting, channels: [allSourcesRouting.channels[0]] });
    const services = createCourseResearchServices({
      availableChannels: ['web'],
      generateObject,
      readSourceMaterials: vi.fn().mockResolvedValue([]),
    });
    const input = {
      ...prepared,
      context: {
        ...prepared.context,
        assessmentSummary: '',
        diagnosticEvidence: 'Confirmed prerequisite gap',
      },
    };
    await services.planCourseResearchSources(stageContext(input));
    const contextJson = generateObject.mock.calls[0][0].prompt
      .split('\nLEARNING CONTEXT: ')[1]
      .split('\nASSESSED COVERAGE GAPS:')[0];
    expect(JSON.parse(contextJson)).toEqual({
      assessmentSummary: '',
      profile: input.context.profile,
      language: input.context.language,
      diagnosticEvidence: input.context.diagnosticEvidence,
    });
  });
  test('preserves corrective routing failures and supplies feedback to the next course decision', async () => {
    const generateObject = vi.fn().mockResolvedValue({
      ...allSourcesRouting,
      channels: [{ ...allSourcesRouting.channels[0], selected: false }],
    });
    const services = createCourseResearchServices({
      availableChannels: ['web'],
      generateObject,
      readSourceMaterials: vi.fn().mockResolvedValue([]),
    });
    const error = await runStep(
      'plan-course-research-sources',
      prepared,
      workflowServices(services)
    ).catch(error => error);
    expect(error.failure).toMatchObject({
      kind: 'corrective',
      code: 'research_source_routing_invalid',
      feedback: 'Insufficient supplied sources require a selected research capability.',
    });
    generateObject.mockResolvedValue({
      ...allSourcesRouting,
      channels: [allSourcesRouting.channels[0]],
    });
    await expect(
      services.planCourseResearchSources({
        ...stageContext(prepared, 2),
        retryFeedback: error.failure.feedback,
      })
    ).resolves.toMatchObject({ channels: [allSourcesRouting.channels[0]] });
    expect(generateObject.mock.calls[1][0].prompt.endsWith(error.failure.feedback)).toBe(true);
  });
  test('rejects unavailable capabilities in the production course planner', async () => {
    const generateObject = vi.fn().mockResolvedValue({
      ...allSourcesRouting,
      channels: [allSourcesRouting.channels[0]],
    });
    const services = createCourseResearchServices({
      availableChannels: ['web'],
      generateObject,
      readSourceMaterials: vi.fn().mockResolvedValue([]),
    });
    await expect(services.planCourseResearchSources(stageContext(prepared))).resolves.toMatchObject(
      { channels: [allSourcesRouting.channels[0]] }
    );
    generateObject.mockResolvedValue(allSourcesRouting);
    await expect(services.planCourseResearchSources(stageContext(prepared))).rejects.toThrow(
      'every available capability exactly once'
    );
  });

  test('rejects empty required YouTube evidence and permits empty optional or accompanying research', async () => {
    const routing = {
      ...allSourcesRouting,
      channels: allSourcesRouting.channels.map(channel => ({
        ...channel,
        selected: channel.type === 'youtube',
      })),
    };
    const emptyYoutube = {
      key: 'youtube',
      input: { branch: 'youtube', state: prepared },
      status: 'completed',
      output: {
        branch: 'youtube',
        research: { candidates: [], context: '', rationale: 'No results', status: 'completed' },
      },
    };
    await expect(
      finalizeResearch([emptyYoutube] as never, { ...prepared, routing })
    ).rejects.toThrow('Required YouTube research');
    await expect(
      finalizeResearch([emptyYoutube] as never, {
        ...prepared,
        routing: { ...routing, suppliedSourcesSufficient: true },
      })
    ).resolves.toMatchObject({ research: { youtube: { candidates: [] } } });
    await expect(
      finalizeResearch(
        [
          emptyYoutube,
          {
            key: 'web',
            input: { branch: 'web', state: prepared },
            status: 'completed',
            output: { branch: 'web', research: { brief: 'Current verified facts', sources: [] } },
          },
        ] as never,
        { ...prepared, routing: allSourcesRouting }
      )
    ).resolves.toMatchObject({ research: { web: { brief: 'Current verified facts' } } });
  });
  test.each([
    'empty',
    'web',
    'youtube',
  ] as const)('validates combined required evidence: %s', async evidence => {
    const results: FanOutResult<ResearchBranchInput, ResearchBranchOutput>[] = [
      {
        key: 'web',
        input: { branch: 'web', state: prepared },
        status: 'completed',
        output: {
          branch: 'web',
          research: { brief: evidence === 'web' ? 'Verified facts' : ' \n ', sources: [] },
        },
      },
      {
        key: 'youtube',
        input: { branch: 'youtube', state: prepared },
        status: 'completed',
        output: {
          branch: 'youtube',
          research: {
            candidates:
              evidence === 'youtube'
                ? [
                    {
                      title: 'Demonstration',
                      url: 'https://www.youtube.com/watch?v=video-1',
                      youtubeTranscript: {
                        segments: [
                          { startSeconds: 0, endSeconds: 5, text: 'Verified explanation' },
                        ],
                      },
                    },
                  ]
                : [],
            context: '',
            rationale: 'Collected results',
            status: 'completed',
          },
        },
      },
    ];
    const result = finalizeResearch(results, { ...prepared, routing: allSourcesRouting });
    if (evidence === 'empty') {
      await expect(result).rejects.toMatchObject({
        failure: { kind: 'permanent', code: 'research_evidence_missing' },
      });
    } else {
      await expect(result).resolves.toMatchObject({ stage: 'research' });
    }
  });
  test('propagates complete YouTube query failure without losing availability or corrective details', async () => {
    for (const failure of [
      {
        kind: 'operational' as const,
        code: 'course_research_failed',
        message: 'Unavailable',
        details: { providerUnavailable: true },
      },
      retryCorrective({ code: 'invalid', message: 'Invalid output', feedback: 'Correct output.' })
        .failure,
    ]) {
      await expect(
        finalizeYoutube(
          collectYoutube([
            {
              key: '0',
              input: { query: 'query', queryIndex: 0, language: 'en' },
              status: 'failed',
              failure,
            },
          ]),
          {} as CourseGenerationWorkflowServices
        )
      ).rejects.toMatchObject({ failure });
    }
  });
  test('marks a selected failed optional YouTube branch unavailable and preserves failure without sufficient sources', async () => {
    const results = [
      {
        key: 'youtube',
        input: { branch: 'youtube', state: prepared },
        status: 'failed',
        failure: {
          kind: 'operational',
          code: 'course_research_failed',
          message: 'Unavailable',
          details: { providerUnavailable: true },
        },
      },
    ];
    const routing = {
      ...allSourcesRouting,
      suppliedSourcesSufficient: true,
      channels: allSourcesRouting.channels.map(channel => ({
        ...channel,
        selected: channel.type === 'youtube',
      })),
    };
    const collected = await finalizeResearch(results as never, {
      ...prepared,
      routing,
    });
    expect(collected.research.youtube.status).toBe('unavailable');
    expect(collected.research.youtube.candidates).toEqual([]);
    await expect(
      finalizeResearch(results as never, {
        ...prepared,
        routing: { ...routing, suppliedSourcesSufficient: false },
      })
    ).rejects.toThrow('Unavailable');
  });

  test('preserves contract and configuration failures through optional course fan-in', async () => {
    for (const error of [
      new CourseModelProviderError(new CodexAppServerError('Invalid response', 'protocol')),
      new CourseModelProviderError(new CodexAppServerError('Missing login', 'not_authenticated')),
      retryCorrective({
        code: 'course_model_output_invalid',
        message: 'Invalid output',
        feedback: 'Correct the output.',
      }),
    ]) {
      const services = {
        researchCourseWeb: vi.fn().mockRejectedValue(error),
      } as unknown as CourseGenerationWorkflowServices;
      const failure = await runStep(
        'research-course-web',
        { branch: 'web', state: prepared },
        services
      ).catch(error => error);
      await expect(
        finalizeResearch(
          [
            {
              key: 'web',
              input: { branch: 'web', state: prepared },
              status: 'failed',
              failure: failure.failure,
            },
          ],
          { ...prepared, routing: { ...allSourcesRouting, suppliedSourcesSufficient: true } }
        )
      ).rejects.toMatchObject({ failure: failure.failure });
    }
  });

  test.each([
    ['allowance', 'youtube_provider_allowance_exhausted'],
    ['completed dataset', 'youtube_provider_deadline_exceeded'],
  ])('keeps %s unavailability terminal at the course search boundary', async (mode, code) => {
    const fetcher = vi.fn(async (url: string) =>
      url.includes('/items')
        ? new Response('{}', { status: 429, headers: { 'retry-after': '90' } })
        : Response.json({ data: { id: 'paid', status: 'SUCCEEDED', defaultDatasetId: 'dataset' } })
    );
    const provider = new ApifyYouTubeProvider('token', fetcher);
    const researchCourseYoutubeQuery = vi.fn(async () => {
      if (mode === 'allowance') throw new ApifyProviderError(code, 403);
      await provider.search('specific');
      throw new Error('Expected the dataset read to fail');
    });
    const services = { researchCourseYoutubeQuery } as unknown as CourseGenerationWorkflowServices;

    await expect(
      runStep('research-course-youtube-query', { query: 'specific', language: 'English' }, services)
    ).rejects.toMatchObject({
      failure: {
        kind: 'permanent',
        code,
        details: { providerUnavailable: true, diagnostic: { code } },
      },
    });
    expect(researchCourseYoutubeQuery).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(mode === 'allowance' ? 0 : 2);
  });

  test('retains provider unavailability through the course step boundary', async () => {
    const services = {
      researchCourseWeb: vi
        .fn()
        .mockRejectedValue(
          new CourseModelProviderError(new CodexAppServerError('Unavailable', 'process'))
        ),
    } as unknown as CourseGenerationWorkflowServices;
    const error = await runStep(
      'research-course-web',
      { branch: 'web', state: prepared },
      services
    ).catch(error => error);
    expect(error.failure.details.providerUnavailable).toBe(true);
  });

  test('keeps the web and YouTube provider calls atomic without changing their prompts', async () => {
    let webPrompt = '';
    const generateObject = vi.fn(async (input: { name: string; prompt: string }) => {
      if (input.name === 'course_youtube_queries') {
        return { queries: ['distributed systems fundamentals', 'distributed systems course'] };
      }
      webPrompt = input.prompt;
      return {
        brief: 'Brief fattuale.',
        sources: [
          {
            note: 'Definizioni autorevoli',
            title: 'Designing Data-Intensive Applications',
            url: 'https://example.com/ddia',
          },
        ],
      };
    });
    const researchYoutube = vi.fn(async (query: string) =>
      youtubeOutcome(
        'Distributed Systems',
        `https://www.youtube.com/watch?v=${encodeURIComponent(query)}`,
        'Messaggi e nodi.'
      )
    );
    const services = createCourseResearchServices({
      generateObject: generateObject as never,
      readSourceMaterials: vi.fn().mockResolvedValue([]),
      researchYoutube,
    });

    const web = await services.researchCourseWeb(stageContext(prepared));
    const plan = await services.planCourseYoutubeQueries(stageContext(prepared));
    const video = await services.researchCourseYoutubeQuery(
      stageContext({ language: 'Italiano', query: plan.queries[0] ?? '', queryIndex: 0 })
    );

    expect(web).toMatchObject({ brief: 'Brief fattuale.' });
    expect(plan.queries).toHaveLength(2);
    expect(video.videoCandidates[0]).toMatchObject({ title: 'Distributed Systems' });
    expect(webPrompt).toContain('Ricerca fonti autorevoli e recenti.');
    expect(researchYoutube).toHaveBeenCalledWith(
      'distributed systems fundamentals',
      'Italiano',
      expect.any(AbortSignal)
    );
  });

  test('bounds and stably orders source text sent to web research', async () => {
    let webPrompt = '';
    const services = createCourseResearchServices({
      generateObject: vi.fn(async (input: { prompt: string }) => {
        webPrompt = input.prompt;
        return { brief: 'Brief.', sources: [] };
      }) as never,
      readSourceMaterials: vi.fn().mockResolvedValue([
        {
          descriptor: {
            hash: 'a'.repeat(64),
            id: 'source-1',
            kind: 'text',
            mimeType: 'text/plain',
            name: 'z-source.txt',
          },
          text: `${'x'.repeat(8_000)}OMITTED_REGION${'x'.repeat(22_000)}SOURCE_TAIL`,
        },
        {
          descriptor: {
            hash: 'b'.repeat(64),
            id: 'source-2',
            kind: 'text',
            mimeType: 'text/plain',
            name: 'a-source.txt',
          },
          text: 'SECOND_SOURCE_VISIBLE',
        },
      ]),
    });

    await services.researchCourseWeb(
      stageContext({
        ...prepared,
        request: { ...prepared.request, mode: 'document' },
        strategy: 'single-source',
      })
    );

    expect(webPrompt).not.toContain('OMITTED_REGION');
    expect(webPrompt).toContain('SOURCE_TAIL');
    expect(webPrompt.length).toBeLessThan(30_000);
    expect(webPrompt).toContain('SECOND_SOURCE_VISIBLE');
    expect(webPrompt.indexOf('a-source.txt')).toBeLessThan(webPrompt.indexOf('z-source.txt'));
  });

  test('declares selected research branches and ordered collect-mode query work', () => {
    const gather = findNode('gather-selected-course-research');
    const queries = findNode('research-course-youtube-queries');
    if (gather.kind !== 'fanOut' || queries.kind !== 'fanOut') {
      throw new Error('Course research composition is incomplete.');
    }
    const gatherFanOut = gather as FanOutDefinition<CoursePreparationState, ResearchBranchInput>;
    const queryFanOut = queries as FanOutDefinition<
      { queries: string[]; state: CoursePreparationState },
      CourseYoutubeQueryInput
    >;
    const branches = gatherFanOut.inputs({ ...prepared, routing: allSourcesRouting } as never);
    const queryInputs = queryFanOut.inputs({
      queries: ['first query', 'second query'],
      state: prepared,
    });

    expect(gatherFanOut.failureMode).toBe('collect');
    expect(branches.map(input => gatherFanOut.keyBy(input))).toEqual(['web', 'youtube']);
    expect(queryFanOut.failureMode).toBe('collect');
    expect(queryInputs.map(input => queryFanOut.keyBy(input))).toEqual(['0', '1']);
  });

  test('deduplicates exact query values in stable order before fan-out', async () => {
    const generateObject = vi.fn().mockResolvedValue({
      queries: ['distributed systems', 'consensus tutorial', 'distributed systems'],
    });
    const services = createCourseResearchServices({
      generateObject,
      readSourceMaterials: vi.fn().mockResolvedValue([]),
      researchYoutube: vi.fn(),
    });
    const queries = findNode('research-course-youtube-queries');
    if (queries.kind !== 'fanOut') {
      throw new Error('Course YouTube query fan-out is missing.');
    }
    const queryFanOut = queries as FanOutDefinition<
      { queries: string[]; state: CoursePreparationState },
      CourseYoutubeQueryInput
    >;

    const plan = await services.planCourseYoutubeQueries(stageContext(prepared));
    const queryInputs = queryFanOut.inputs({ ...plan, state: prepared });

    expect(plan.queries).toEqual(['distributed systems', 'consensus tutorial']);
    expect(queryInputs.map(input => input.query)).toEqual([
      'distributed systems',
      'consensus tutorial',
    ]);
    expect(queryInputs).toHaveLength(2);
    expect(generateObject).toHaveBeenCalledTimes(1);
  });

  test('keeps successful YouTube evidence only when another query has an explicit provider outage', async () => {
    const successful = youtubeOutcome(
      'Successful video',
      'https://www.youtube.com/watch?v=success',
      'Risultato valido.'
    );
    const input = (query: string, queryIndex: number): CourseYoutubeQueryInput => ({
      language: 'Italiano',
      query,
      queryIndex,
    });
    const collection = collectYoutube([
      { input: input('successful query', 0), key: '0', output: successful, status: 'completed' },
      {
        failure: {
          code: 'course_research_failed',
          kind: 'operational',
          message: 'failed',
          details: { providerUnavailable: true },
        },
        input: input('failed query', 1),
        key: '1',
        status: 'failed',
      },
    ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await finalizeYoutube(collection, {} as CourseGenerationWorkflowServices);

    expect(result).toMatchObject({
      branch: 'youtube',
      research: { candidates: [{ title: 'Successful video' }], status: 'completed' },
    });
    expect(result.research.context).toContain('Risultato valido.');
    const researchState = await finalizeResearch(
      [
        {
          input: { branch: 'web', state: prepared },
          key: 'web',
          output: { branch: 'web', research: { brief: 'Brief.', sources: [] } },
          status: 'completed',
        },
        {
          input: { branch: 'youtube', state: prepared },
          key: 'youtube',
          output: result,
          status: 'completed',
        },
      ],
      { ...prepared, routing: allSourcesRouting } as never
    );
    expect(researchState).toMatchObject({
      research: { youtube: result.research },
      stage: 'research',
    });
    expect(warn).toHaveBeenCalledWith(
      '[Workflow] Course YouTube research unavailable.',
      expect.objectContaining({ failedQueryCount: 1 })
    );
    for (const failure of [
      retryCorrective({
        code: 'invalid_query',
        message: 'Invalid query',
        feedback: 'Correct query',
      }).failure,
      { kind: 'permanent' as const, code: 'configuration', message: 'Invalid configuration' },
      { kind: 'operational' as const, code: 'unknown', message: 'Unknown failure' },
    ]) {
      await expect(
        finalizeYoutube(
          collectYoutube([
            {
              input: input('successful query', 0),
              key: '0',
              output: successful,
              status: 'completed',
            },
            { input: input('failed query', 1), key: '1', status: 'failed', failure },
          ]),
          {} as CourseGenerationWorkflowServices
        )
      ).rejects.toMatchObject({ failure });
    }
    warn.mockRestore();
  });

  test('deduplicates query evidence under one aggregate transcript budget', async () => {
    const markers = ['FIRST_TRANSCRIPT', 'SECOND_TRANSCRIPT', 'THIRD_TRANSCRIPT'];
    const results = markers.map((marker, queryIndex) => {
      const input: CourseYoutubeQueryInput = {
        language: 'Italiano',
        query: `query ${queryIndex}`,
        queryIndex,
      };
      return {
        input,
        key: String(queryIndex),
        output: youtubeOutcome(
          `Video ${queryIndex + 1}`,
          `https://www.youtube.com/watch?v=video-${queryIndex + 1}`,
          `${marker}${'x'.repeat(120_000)}`
        ),
        status: 'completed' as const,
      };
    });

    const result = await finalizeYoutube(
      collectYoutube(results),
      {} as CourseGenerationWorkflowServices
    );

    expect(result.research.context).not.toContain('RAW_QUERY_CONTEXT_');
    expect(result.research.context).toContain('FIRST_TRANSCRIPT');
    expect(result.research.context).toContain('SECOND_TRANSCRIPT');
    expect(result.research.context).not.toContain('THIRD_TRANSCRIPT');
    expect(result.research.candidates).toHaveLength(2);
  });

  test('preserves Retry-After when every YouTube query is rate limited', async () => {
    const services = createCourseResearchServices({
      generateObject: vi.fn(),
      readSourceMaterials: vi.fn().mockResolvedValue([]),
      researchYoutube: vi.fn().mockRejectedValue({
        responseHeaders: { 'retry-after': '23' },
      }),
    });
    const input: CourseYoutubeQueryInput = {
      language: 'Italiano',
      query: 'first query',
      queryIndex: 0,
    };
    const queryFailure = await runStep<CourseYoutubeQueryInput, YouTubeResearchOutcome>(
      'research-course-youtube-query',
      input,
      workflowServices(services)
    ).catch(error => error);
    expect(queryFailure).toMatchObject({ failure: { retryAfterMs: 23_000 } });
    await expect(
      finalizeYoutube(
        collectYoutube([{ failure: queryFailure.failure, input, key: '0', status: 'failed' }]),
        workflowServices(services)
      )
    ).rejects.toMatchObject(
      expect.objectContaining({
        failure: expect.objectContaining({ code: 'course_research_failed', retryAfterMs: 23_000 }),
      })
    );
  });

  test.each([
    [
      'invalid structured output',
      retryCorrective({
        code: 'course_model_output_invalid',
        feedback: 'Return valid JSON matching the requested schema.',
        message: 'The course model returned invalid structured output.',
      }),
    ],
    ['provider failure', new CourseModelProviderError(new Error('provider unavailable'))],
  ])('uses the deterministic topic fallback after final %s', async (_name, failure) => {
    const fallbackState: CoursePreparationState = {
      ...prepared,
      context: { ...prepared.context, topic: `  ${'x'.repeat(120)}  ` },
    };
    const generateObject = vi.fn(async () => {
      throw failure;
    });
    const services = createCourseResearchServices({
      generateObject: generateObject as never,
      readSourceMaterials: vi.fn().mockResolvedValue([]),
      researchYoutube: vi.fn(),
    });

    await expect(
      runStep<ResearchBranchInput, { queries: string[]; state: CoursePreparationState }>(
        'plan-course-youtube-queries',
        { branch: 'youtube', state: fallbackState },
        workflowServices(services),
        config.maxAttempts - 1
      )
    ).rejects.toBeTruthy();

    const fallbackPlan = await runStep<
      ResearchBranchInput,
      { queries: string[]; state: CoursePreparationState }
    >(
      'plan-course-youtube-queries',
      { branch: 'youtube', state: fallbackState },
      workflowServices(services),
      config.maxAttempts
    );
    const plannerStep = findNode('plan-course-youtube-queries');

    expect(fallbackPlan).toEqual(
      expect.objectContaining({ queries: ['x'.repeat(100)], state: fallbackState })
    );
    expect(plannerStep.outputSchema.parse(fallbackPlan)).toEqual(fallbackPlan);
    expect(generateObject).toHaveBeenCalledTimes(2);
  });
});

test.each([
  429, 503,
])('checkpoints the final YouTube planning diagnostic for HTTP %s alongside the fallback', async status => {
  const services = createCourseResearchServices({
    generateObject: vi.fn().mockRejectedValue(
      new CourseModelProviderError(
        Object.assign(new Error('private prompt password=hidden'), {
          statusCode: status,
          responseBody: 'private provider content',
        })
      )
    ),
    readSourceMaterials: vi.fn(),
  });
  const { output, providerOutput } = await checkpointCourseStage(
    'plan-course-youtube-queries',
    { branch: 'youtube', state: prepared },
    config,
    services
  );
  expect(output).toMatchObject({
    queries: [prepared.context.topic],
    planningDiagnostic: { type: 'CourseModelProviderError', cause: { type: 'Error', status } },
  });
  expect(providerOutput).toEqual(output);
  expect(JSON.stringify(output)).not.toContain('private prompt');
  expect(JSON.stringify(output)).not.toContain('hidden');
  expect(JSON.stringify(output)).not.toContain('private provider content');
});
