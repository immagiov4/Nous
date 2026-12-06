import { PLAYBACK_DECISION_HEADER } from '@shared/playback/lessonPlaybackObservations';
import type { LessonScene } from '@shared/playback/lessonScene';
import { LessonSceneSchema, sceneGeometryStudioIds } from '@shared/playback/lessonSceneRegistry';
import request from 'supertest';
import { describe, expect, test, vi } from 'vitest';

import { createApp } from '../../../src/index.js';
import * as structuredGeneration from '../../../src/services/providers/structuredGeneration.js';
import { ttsClient } from '../../../src/services/speech/ttsClient.js';
import { createLessonPlaybackApi } from '../../../src/workflows/playback/lessonPlaybackApi.js';
import { buildLessonPlaybackCommitPatch } from '../../../src/workflows/playback/lessonPlaybackPersistence.js';
import { createProductionLessonPlaybackServices } from '../../../src/workflows/playback/lessonPlaybackProduction.js';
import { createProductionRegistry } from '../../../src/workflows/runtime/workflowRuntimeComposition.js';
import {
  createCourseBankConsumers,
  type ReadLessonBank,
} from '../../../src/workflows/visuals/courseVisualBank/consumers.js';
import type { CourseVisualBank } from '../../../src/workflows/visuals/courseVisualBank/contracts.js';
import {
  playbackProject,
  playbackSection,
  preparedPlayback,
} from '../../helpers/lessonPlayback.js';

const url = '/api/projects/project-1/sections/section-1/playback';
const registry = createProductionRegistry();

test('identifies a joined visual run from its saved input when audio is requested', async () => {
  const { app, section, createRun } = setup();
  createRun.mockImplementationOnce(async input => ({
    created: false,
    run: { ...input, input: { ...input.input, visualOnly: true }, status: 'queued' },
  }));
  const response = await request(app)
    .post(`${url}/blocks/0/prepare`)
    .send({ lessonKey: preparedPlayback(section).lessonKey, voice: 'Kore' });
  expect(response.status).toBe(202);
  expect(response.body).toMatchObject({ created: false, visualOnly: true });
  expect(createRun.mock.calls[0][0].input.visualOnly).toBeUndefined();
});

test.each([
  'quote',
  'missing',
] as const)('queues a %s visual independently of cached audio and reuses its saved replacement', async type => {
  const { app, section, createRun } = setup(true);
  const original = preparedPlayback(section);
  const scene: LessonScene = {
    type: 'steps',
    title: 'Accesso',
    body: '',
    quote: '',
    note: '',
    groups: [],
    items: [
      { label: 'DNS', detail: '', icon: '' },
      { label: 'Controller', detail: '', icon: '' },
    ],
  };
  section.playback = {
    ...original,
    blocks: original.blocks.map(block => ({
      ...block,
      prepared: {
        motion: [],
        ...(type === 'missing' ? {} : { scene: { ...scene, type, quote: block.speech } }),
      },
    })),
  };
  const requestVisual = () =>
    request(app)
      .post(`${url}/blocks/0/prepare`)
      .send({ lessonKey: original.lessonKey, voice: 'Kore', visualOnly: true });
  const queued = await requestVisual();
  expect(queued.status).toBe(202);
  expect(createRun.mock.calls[0][0].input).toMatchObject({
    visualOnly: true,
    blockId: '0',
    lessonKey: original.lessonKey,
  });
  section.playback = {
    ...original,
    blocks: original.blocks.map(block => ({ ...block, prepared: { scene, motion: [] } })),
  };
  const cached = await requestVisual();
  expect(cached.status).toBe(200);
  expect(cached.body.block.prepared.scene).toEqual(scene);
  expect(cached.body.block.audio).toEqual(original.blocks[0].audio);
  expect(createRun).toHaveBeenCalledTimes(1);
});
const setup = (ready = false, owner = 'local-user', readLessonBank?: ReadLessonBank) => {
  const section = playbackSection();
  if (ready) section.playback = preparedPlayback(section);
  const projectReader = {
    loadProjectWithRevision: vi.fn(async (userId: string) =>
      userId === owner
        ? { snapshot: playbackProject(section), revision: 1, incarnationId: 'incarnation-1' }
        : null
    ),
  };
  const createRun = vi.fn(async input => ({ created: true, run: { ...input, status: 'queued' } }));
  const observations = {
    recordDecision: vi.fn(async () => {}),
    recordStall: vi.fn(async () => {}),
  };
  const api = createLessonPlaybackApi({
    projectReader,
    readLessonBank,
    registry,
    store: { createRun },
    resolveTtsModel: async () => 'tts-model',
    observations,
  });
  return {
    app: createApp({ lessonPlaybackApi: api }),
    section,
    createRun,
    projectReader,
    observations,
  };
};

async function prepareBankVisual(
  services: ReturnType<typeof createProductionLessonPlaybackServices>,
  target: Parameters<typeof services.preparePlayback>[0]['input']
) {
  return services.preparePlayback(
    {
      input: target,
      services,
      config: { maxAttempts: 3, timeoutMs: 60000 },
      execution: { runId: 'run-1', nodeInstanceId: 'prepare-visual' },
      idempotencyKey: 'prepare-visual',
      retryFeedback: '',
      attemptNumber: 1,
      providerEffect: { run: ({ operation }) => operation() },
      signal: new AbortController().signal,
    },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    sceneGeometryStudioIds(LessonSceneSchema),
    undefined,
    undefined,
    undefined,
    undefined,
    'visual',
    true
  );
}

test.each([
  { studios: 'images', visualOnly: true, queuesRefresh: true },
  { studios: 'graph', visualOnly: true, queuesRefresh: false },
  { studios: '', visualOnly: false, queuesRefresh: false },
  { studios: 'images', visualOnly: true, queuesRefresh: true, completion: 'empty' },
  { studios: 'images', visualOnly: true, queuesRefresh: true, completion: 'unmatched' },
  { studios: 'images', visualOnly: true, queuesRefresh: true, completion: 'other-panel' },
  { studios: 'images', visualOnly: true, queuesRefresh: true, completion: 'unsigned-panel' },
  { studios: 'images', visualOnly: true, queuesRefresh: true, completion: 'saved-diagram' },
])('refreshes for ready bank panels only when image annotation is available (%j)', async ({
  studios,
  visualOnly,
  queuesRefresh,
  completion,
}) => {
  const asset = { id: 'c'.repeat(64), hash: 'd'.repeat(64), byteSize: 1, mediaType: 'image/png' };
  const output: CourseVisualBank = {
    courseId: 'project-1',
    planRevision: 1,
    atlasCleanup: [],
    entries: [
      {
        lessonId: 'section-1',
        briefId: 'first',
        targetLanguage: 'Italiano',
        route: 'generated',
        fallbackRoute: 'none',
        reason: 'One passage',
        subjectEn: 'An example',
        subjectTarget: 'Un esempio',
        promptEn: 'Show an example',
        gridLayout: '4x4',
        status: 'ready',
        approved: {
          asset,
          width: 640,
          height: 480,
          provenance: {
            kind: 'generated',
            provider: 'openai',
            model: 'sunburst',
            credit: 'AI illustration',
          },
        },
      },
    ],
  };
  const readActive = vi
    .fn<Parameters<typeof createCourseBankConsumers>[1]['readActive']>()
    .mockRejectedValueOnce(new Error('Asset store unavailable'))
    .mockResolvedValue({ bytes: new Uint8Array([0]), mediaType: 'image/png' });
  const lookup = vi
    .fn<Parameters<typeof createCourseBankConsumers>[0]['lookup']>()
    .mockResolvedValue({ status: 'completed', runId: 'bank', output });
  const bank = createCourseBankConsumers(
    {
      lookup,
      start: vi.fn(),
      read: vi.fn(),
    },
    { readActive },
    { loadProjectWithRevision: async () => null }
  );
  const { app, section, createRun, projectReader } = setup(true, 'local-user', bank.readLessonBank);
  section.content =
    'Prima frase.\n\n![An authored source image](https://example.invalid/source.png)\n\nSeconda frase.';
  section.contentBlocks = [{ type: 'markdown', markdown: section.content }];
  const original = preparedPlayback(section);
  const [first, ...otherBlocks] = original.blocks;
  const textOnlyRanges = [{ start: 0, end: first.speech.length }];
  section.playback = {
    ...original,
    blocks: [
      {
        ...first,
        prepared: { motion: [], textOnlyRanges, evaluatedBankSignature: '9'.repeat(64) },
      },
      ...otherBlocks,
    ],
  };
  const requestVisual = () =>
    request(app)
      .post(`${url}/blocks/${first.id}/prepare`)
      .send({ lessonKey: original.lessonKey, voice: 'Kore', visualOnly });
  const services = createProductionLessonPlaybackServices(
    { adoptNodeAssets: vi.fn(), stage: vi.fn() },
    projectReader,
    bank
  );
  const save = async (call: number) => {
    const result = await prepareBankVisual(services, createRun.mock.calls[call][0].input);
    const patch = buildLessonPlaybackCommitPatch(
      { snapshot: playbackProject(section), incarnationId: 'incarnation-1', revision: 1 },
      JSON.parse(JSON.stringify(result)),
      true
    );
    if (patch?.section?.playback) section.playback = patch.section.playback;
    if (patch?.section?.generatedVisuals) section.generatedVisuals = patch.section.generatedVisuals;
    return result.block.prepared;
  };
  const provider = vi
    .spyOn(structuredGeneration, 'generateStructuredOutput')
    .mockImplementation(async ({ output }) =>
      output.name === 'lesson_image_subject'
        ? {
            type: 'image-annotate',
            concept: { target: 'Esempio', en: 'Example' },
            targetWiki: 'it',
            query: 'example',
          }
        : {
            chosen: 1,
            annotation: {
              subjectFit: 'main-subject',
              title: 'Esempio',
              alt: 'Un esempio',
              beats: [
                { at: 'b1', anchorQuote: first.speech, region: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 } },
              ],
            },
          }
    );
  vi.stubEnv('LESSON_STUDIOS_ENABLED', studios);
  try {
    if (!queuesRefresh) {
      const cached = await requestVisual();
      expect(cached.status).toBe(200);
      expect(cached.body.block.prepared.textOnlyRanges).toEqual(textOnlyRanges);
      expect(cached.body.block.audio).toEqual(first.audio);
      expect(createRun).not.toHaveBeenCalled();
      return;
    }
    expect((await requestVisual()).status).toBe(202);
    expect(await save(0)).toMatchObject({ textOnlyRanges });
    expect(section.playback?.blocks[0].prepared?.evaluatedBankSignature).toBeUndefined();
    expect((await requestVisual()).status).toBe(202);
    await save(1);
    const cached = await requestVisual();
    expect(cached.status).toBe(200);
    expect(cached.body.block.prepared.scene.geometryStudio.asset).toEqual(asset);
    expect(readActive).toHaveBeenCalledTimes(2);

    if (completion) {
      const diagram: LessonScene = {
        type: 'checklist',
        title: 'Steps',
        body: '',
        quote: '',
        note: '',
        groups: [],
        items: [
          { label: 'First', detail: '', icon: '' },
          { label: 'Second', detail: '', icon: '' },
        ],
      };
      if (completion === 'saved-diagram' || completion === 'unsigned-panel') {
        const playback = section.playback;
        if (!playback) throw new Error('Expected the saved playback.');
        const [saved, ...others] = playback.blocks;
        const prepared =
          completion === 'saved-diagram'
            ? { ...saved.prepared, scene: diagram, motion: [] }
            : undefined;
        section.playback = { ...playback, blocks: [{ ...saved, prepared }, ...others] };
        if (completion === 'saved-diagram') section.generatedVisuals = [];
      }
      lookup.mockResolvedValue({ status: 'running', runId: 'new-bank', output: null });
      const whilePending = await requestVisual();
      if (completion === 'saved-diagram')
        expect(whilePending.body.block.prepared.scene).toEqual(diagram);
      else expect(whilePending.body.block.prepared.scene.geometryStudio.asset).toEqual(asset);

      const [oldEntry] = output.entries;
      if (oldEntry.status !== 'ready') throw new Error('Expected the saved panel.');
      const unrelated = {
        ...oldEntry,
        subjectEn: 'Unrelated subject',
        subjectTarget: 'Argomento diverso',
      };
      const entries: CourseVisualBank['entries'] = [];
      if (completion === 'unmatched') entries.push({ ...unrelated, status: 'dropped' });
      if (completion === 'other-panel') {
        entries.push({
          ...unrelated,
          approved: { ...oldEntry.approved, asset: { ...asset, id: 'a'.repeat(64) } },
        });
        vi.spyOn(bank, 'annotateBankPanel').mockResolvedValueOnce({ aligned: false });
        lookup.mockResolvedValue({
          status: 'running',
          runId: 'new-bank',
          output: { ...output, entries },
        });
        const recovering = await requestVisual();
        expect(recovering.status).toBe(200);
        expect(recovering.body.block.prepared.scene.geometryStudio.asset).toEqual(asset);
      }
      lookup.mockResolvedValue({
        status: 'completed',
        runId: 'new-bank',
        output: { ...output, planRevision: 2, entries },
      });
      const afterCompletion = await requestVisual();
      provider.mockResolvedValue({
        type: 'text',
        intent: 'Keep this narrated passage as text.',
        evidence: first.speech,
        criteria: [],
        relation: null,
        diagram: null,
        title: '',
        body: '',
        quote: '',
        note: '',
        groups: [],
        items: [],
      });
      if (completion === 'saved-diagram') {
        expect(afterCompletion.status).toBe(200);
        expect(afterCompletion.body.block.prepared.scene).toEqual(diagram);
        expect(afterCompletion.body.block.audio).toEqual(first.audio);
        expect(createRun).toHaveBeenCalledTimes(2);

        const playback = section.playback;
        if (!playback) throw new Error('Expected the saved playback.');
        const [saved, ...others] = playback.blocks;
        section.playback = { ...playback, blocks: [{ ...saved, prepared: undefined }, ...others] };
        expect((await requestVisual()).status).toBe(202);
        await save(2);
        section.imageRefs = [{ assetId: 'source-image', alt: 'An authored source image' }];
        expect((await requestVisual()).status).toBe(200);
        expect(createRun).toHaveBeenCalledTimes(3);
        return;
      }
      expect(afterCompletion.status).toBe(202);
      await save(2);
      expect(section.generatedVisuals).toEqual([]);
      const refreshed = await requestVisual();
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.block.prepared).not.toHaveProperty('scene');
      expect(refreshed.body.block.audio).toEqual(first.audio);
      expect(createRun).toHaveBeenCalledTimes(3);
      return;
    }

    section.imageRefs = [{ assetId: 'source-image', alt: 'An authored source image' }];
    const sourceRefresh = await requestVisual();
    expect(sourceRefresh.status).toBe(202);
    expect(sourceRefresh.body.visualOnly).toBe(true);
    expect((await save(2))?.scene).toBeUndefined();
    expect(section.generatedVisuals).toEqual([]);
    const afterSource = await request(app)
      .post(`${url}/blocks/${first.id}/prepare`)
      .send({ lessonKey: original.lessonKey, voice: 'Kore' });
    expect(afterSource.status).toBe(200);
    expect(first.visuals).not.toHaveLength(0);
    expect(afterSource.body.block.visuals).toEqual(first.visuals);
    expect(afterSource.body.block.prepared).not.toHaveProperty('scene');
    expect(readActive).toHaveBeenCalledTimes(2);
  } finally {
    provider.mockRestore();
    vi.unstubAllEnvs();
  }
});

test('refreshes an older text-only block when the bank calls for a simple diagram', async () => {
  const readLessonBank = vi.fn<ReadLessonBank>();
  const { app, section, createRun } = setup(true, 'local-user', readLessonBank);
  const original = preparedPlayback(section);
  const [first, ...others] = original.blocks;
  section.playback = {
    ...original,
    blocks: [
      {
        ...first,
        prepared: {
          motion: [],
          textOnlyRanges: [{ start: 0, end: first.speech.length }],
        },
      },
      ...others,
    ],
  };
  readLessonBank.mockResolvedValue({
    completed: true,
    entries: [
      {
        lessonId: 'section-1',
        briefId: 'diagram',
        targetLanguage: 'it',
        route: 'simple_diagram',
        fallbackRoute: 'none',
        reason: 'One structured relation',
        subjectEn: first.speech,
        promptEn: '',
        gridLayout: '4x4',
        status: 'dropped',
      },
    ],
  });
  const response = await request(app)
    .post(`${url}/blocks/${first.id}/prepare`)
    .send({ lessonKey: original.lessonKey, voice: 'Kore', visualOnly: true });
  expect(response.status).toBe(202);
  expect(createRun).toHaveBeenCalledOnce();
});

test.each([
  { visualOnly: true, localized: true, unrelatedPanel: false },
  { visualOnly: false, localized: false, unrelatedPanel: false },
  { visualOnly: true, localized: false, unrelatedPanel: true },
])('refreshes a cached visual after a scoped Luna drop (%j)', async ({
  visualOnly,
  localized,
  unrelatedPanel,
}) => {
  const readLessonBank = vi
    .fn<ReadLessonBank>()
    .mockResolvedValue({ entries: [], completed: false });
  const { app, section, createRun, projectReader } = setup(true, 'local-user', readLessonBank);
  section.content = "La condensazione dell'acqua.\n\nL'evaporazione del mare.";
  section.contentBlocks = [{ type: 'markdown', markdown: section.content }];
  const original = preparedPlayback(section);
  const [first, second] = original.blocks;
  const scene = {
    type: 'checklist' as const,
    title: 'Steps',
    body: '',
    quote: '',
    note: '',
    groups: [],
    items: [
      { label: 'First', detail: '', icon: '' },
      { label: 'Second', detail: '', icon: '' },
    ],
  };
  section.playback = {
    ...original,
    blocks: [
      { ...first, prepared: { motion: [], scene } },
      { ...second, prepared: { motion: [], scene } },
    ],
  };
  const requestVisual = (blockId: string) =>
    request(app)
      .post(`${url}/blocks/${blockId}/prepare`)
      .send({ lessonKey: original.lessonKey, voice: 'Kore', ...(visualOnly && { visualOnly }) });

  expect((await requestVisual(first.id)).status).toBe(200);
  expect(createRun).not.toHaveBeenCalled();
  readLessonBank.mockResolvedValue({
    completed: true,
    entries: [
      {
        lessonId: 'section-1',
        briefId: '["section-1",0]',
        targetLanguage: 'it',
        route: 'generated',
        fallbackRoute: 'none',
        reason: 'One passage',
        subjectEn: localized ? 'Water condensation' : first.speech,
        ...(localized && { subjectTarget: "condensazione dell'acqua" }),
        promptEn: 'Illustrate it',
        gridLayout: '4x4',
        status: 'dropped',
        luna: {
          verdict: 'drop',
          reason: 'Incorrect',
          reasonCode: 'accuracy',
          suggestedMedium: 'none',
          bleedDetected: false,
        },
      },
      ...(unrelatedPanel
        ? [
            {
              lessonId: 'section-1',
              briefId: '["section-1",1]',
              targetLanguage: 'it',
              route: 'generated',
              fallbackRoute: 'none',
              reason: 'Separate passage',
              subjectEn: second.speech,
              promptEn: 'Illustrate evaporation',
              gridLayout: '4x4',
              status: 'ready',
              approved: {
                asset: {
                  id: 'c'.repeat(64),
                  hash: 'd'.repeat(64),
                  byteSize: 10,
                  mediaType: 'image/webp',
                },
                width: 40,
                height: 40,
                provenance: {
                  kind: 'generated',
                  provider: 'openai',
                  model: 'sunburst',
                  credit: 'AI illustration',
                },
              },
            } as const,
          ]
        : []),
    ],
  });
  const pending = await requestVisual(first.id);
  expect(pending.status).toBe(202);
  expect(pending.body.visualOnly).toBe(true);
  expect(pending.body.recorded.block.audio).toEqual(first.audio);

  const stage = vi.fn();
  const services = createProductionLessonPlaybackServices(
    { adoptNodeAssets: vi.fn(), stage },
    projectReader,
    { readLessonBank, annotateBankPanel: vi.fn(async () => ({ aligned: false })) }
  );
  const target = createRun.mock.calls[0][0].input;
  const result = await prepareBankVisual(services, target);
  expect(result.block.prepared?.scene).toBeUndefined();
  expect(result.block.prepared?.textOnlyRanges).toEqual([{ start: 0, end: first.speech.length }]);
  expect(result.block.audio).toEqual(first.audio);
  expect(stage).not.toHaveBeenCalled();

  const patch = buildLessonPlaybackCommitPatch(
    { snapshot: playbackProject(section), incarnationId: 'incarnation-1', revision: 1 },
    result,
    true
  );
  expect(patch?.section?.playback).toBeDefined();
  section.playback = patch?.section?.playback;
  const refreshed = await requestVisual(first.id);
  expect(refreshed.status).toBe(200);
  expect(refreshed.body.block).toMatchObject({
    prepared: { textOnlyRanges: result.block.prepared?.textOnlyRanges },
    audio: first.audio,
  });
  expect(refreshed.body.block.prepared).not.toHaveProperty('scene');
  if (unrelatedPanel) {
    expect((await requestVisual(first.id)).status).toBe(200);
    expect(createRun).toHaveBeenCalledOnce();
    return;
  }
  const unrelated = await requestVisual(second.id);
  expect(unrelated.status).toBe(200);
  expect(unrelated.body.block.prepared.scene).toEqual(scene);
  expect(createRun).toHaveBeenCalledOnce();
});

const sessionId = '33b25fa6-1ba9-4f20-99f8-44c444c49fcd';
const decision = {
  sessionId,
  epoch: 2,
  blockIndex: 0,
  leadTimeMs: 12300,
  horizonSeconds: 60,
  concurrency: 3,
  queueWaitMs: 200,
};
const stall = {
  sessionId,
  epoch: 2,
  blockIndex: 0,
  boundaryAtMs: 1_790_000_000_000,
  readyAheadSeconds: 0,
};

test('correlates a preparation decision and early stall without putting diagnostics in workflow input', async () => {
  const { app, section, observations, createRun } = setup();
  const lessonKey = preparedPlayback(section).lessonKey;
  expect(
    (
      await request(app)
        .post(`${url}/stalls`)
        .send({ ...stall, lessonKey })
    ).status
  ).toBe(204);
  const preparation = await request(app)
    .post(`${url}/blocks/0/prepare`)
    .set(PLAYBACK_DECISION_HEADER, JSON.stringify(decision))
    .send({ lessonKey, voice: 'Kore' });
  expect(preparation.status).toBe(202);
  expect(observations.recordStall).toHaveBeenCalledWith({
    userId: 'local-user',
    projectId: 'project-1',
    sectionId: 'section-1',
    incarnationId: 'incarnation-1',
    blockId: '0',
    lessonKey,
    ...stall,
  });
  expect(observations.recordDecision).toHaveBeenCalledWith(
    expect.objectContaining({
      runId: preparation.body.runId,
      ...decision,
    })
  );
  expect(createRun.mock.calls[0][0].input).not.toHaveProperty('decision');
});

test('returns cached audio while its recording of the decision is still pending', async () => {
  const { app, section, observations } = setup(true);
  let finishRecording = () => {};
  observations.recordDecision.mockReturnValueOnce(
    new Promise<void>(resolve => {
      finishRecording = resolve;
    })
  );
  try {
    const response = await request(app)
      .post(`${url}/blocks/0/prepare`)
      .set(PLAYBACK_DECISION_HEADER, JSON.stringify(decision))
      .send({ lessonKey: preparedPlayback(section).lessonKey, voice: 'Kore' });
    expect(response.status).toBe(200);
    expect(observations.recordDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        ...decision,
        projectId: 'project-1',
        blockId: '0',
        runId: undefined,
      })
    );
  } finally {
    finishRecording();
  }
});

test('reports a decision write failure without disclosing database text or failing preparation', async () => {
  const { app, section, observations } = setup();
  observations.recordDecision.mockRejectedValueOnce(
    Object.assign(new Error('Private database parameters'), { code: 'ECONNRESET' })
  );
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const response = await request(app)
      .post(`${url}/blocks/0/prepare`)
      .set(PLAYBACK_DECISION_HEADER, JSON.stringify(decision))
      .send({ lessonKey: preparedPlayback(section).lessonKey, voice: 'Kore' });
    expect(response.status).toBe(202);
    expect(warning).toHaveBeenCalledWith('[lesson-playback] Decision could not be stored.', {
      runId: response.body.runId,
      diagnostic: { type: 'Error', code: 'ECONNRESET' },
    });
  } finally {
    warning.mockRestore();
  }
});

test('rejects stall payloads with content, changed lessons, or another owner', async () => {
  const { app, section, observations } = setup();
  const lessonKey = preparedPlayback(section).lessonKey;
  expect(
    (
      await request(app)
        .post(`${url}/stalls`)
        .send({ ...stall, lessonKey, text: 'private' })
    ).status
  ).toBe(400);
  expect(
    (
      await request(app)
        .post(`${url}/stalls`)
        .send({ ...stall, lessonKey: 'f'.repeat(64) })
    ).status
  ).toBe(409);
  const foreign = setup(false, 'another-user');
  expect(
    (
      await request(foreign.app)
        .post(`${url}/stalls`)
        .send({ ...stall, lessonKey })
    ).status
  ).toBe(404);
  expect(observations.recordStall).not.toHaveBeenCalled();
  expect(foreign.observations.recordStall).not.toHaveBeenCalled();
});

describe('lesson playback routes', () => {
  test('GET merges segmentation with saved blocks and never starts preparation', async () => {
    const { app, section, createRun } = setup(true);
    section.playback = {
      ...preparedPlayback(section),
      blocks: preparedPlayback(section).blocks.slice(0, 1),
    };
    const response = await request(app).get(url);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.body.blocks.map(block => block.speech)).toEqual([
      'Prima frase.',
      'Seconda frase.',
    ]);
    expect(response.body.blocks[0].audio).toHaveLength(1);
    expect(response.body.blocks[1].audio).toEqual([]);
    expect(createRun).not.toHaveBeenCalled();
  });
  test('returns 200 for the stored voice and model', async () => {
    const { app, section, createRun } = setup(true);
    const response = await request(app)
      .post(`${url}/blocks/0/prepare`)
      .send({ lessonKey: preparedPlayback(section).lessonKey, voice: 'Kore' });
    expect(response.status).toBe(200);
    expect(response.body.block.audio[0].voice).toBe('Kore');
    expect(response.body).toMatchObject({ voice: 'Kore', model: 'tts-model' });
    expect(createRun).not.toHaveBeenCalled();
  });
  test('returns the resolved voice and model when a stored profile is normalized', async () => {
    const voiceResolver = vi.spyOn(ttsClient, 'resolveVoice').mockReturnValue('Ara');
    try {
      const { app, section, createRun } = setup(true);
      const playback = preparedPlayback(section);
      section.playback = {
        ...playback,
        blocks: playback.blocks.map(block => ({
          ...block,
          audio: [...block.audio, { ...block.audio[0], voice: 'Ara' }],
        })),
      };
      const response = await request(app)
        .post(`${url}/blocks/0/prepare`)
        .send({ lessonKey: playback.lessonKey, voice: 'Kore' });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ voice: 'Ara', model: 'tts-model' });
      expect(voiceResolver).toHaveBeenCalledWith('tts-model', 'Kore');
      expect(createRun).not.toHaveBeenCalled();
    } finally {
      voiceResolver.mockRestore();
    }
  });
  test.each([
    false,
    true,
  ])('returns 202 for uncached audio (existing preparation: %s)', async ready => {
    const { app, section, createRun } = setup(ready);
    const response = await request(app)
      .post(`${url}/blocks/0/prepare`)
      .send({ lessonKey: preparedPlayback(section).lessonKey, voice: 'Zephyr' });
    expect(response.status).toBe(202);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.body).toEqual({
      blockId: '0',
      voice: 'Zephyr',
      runId: expect.any(String),
      created: true,
      audioCheckpoint: true,
    });
    expect(createRun).toHaveBeenCalledOnce();
  });
  test('rejects a stale lesson key before starting a run', async () => {
    const { app, createRun } = setup();
    const response = await request(app)
      .post(`${url}/blocks/0/prepare`)
      .send({ lessonKey: 'f'.repeat(64), voice: 'Kore' });
    expect(response.status).toBe(409);
    expect(createRun).not.toHaveBeenCalled();
  });
  test('voices share the initial narration key when only visuals have been saved', async () => {
    const { app, section, createRun } = setup();
    const visualOnly = preparedPlayback(section);
    section.playback = {
      ...visualOnly,
      blocks: visualOnly.blocks.map(block => ({ ...block, audio: [] })),
    };
    for (const voice of ['Kore', 'Zephyr']) {
      const response = await request(app)
        .post(`${url}/blocks/0/prepare`)
        .send({ lessonKey: visualOnly.lessonKey, voice });
      expect(response.status).toBe(202);
    }
    expect(createRun.mock.calls[0][0].dedupeKey).toEqual(createRun.mock.calls[1][0].dedupeKey);
  });
  test('returns 404 for another owner on both routes', async () => {
    const { app, section, createRun, projectReader } = setup(false, 'other-user');
    expect((await request(app).get(url)).status).toBe(404);
    expect(
      (
        await request(app)
          .post(`${url}/blocks/0/prepare`)
          .send({ lessonKey: preparedPlayback(section).lessonKey, voice: 'Kore' })
      ).status
    ).toBe(404);
    expect(projectReader.loadProjectWithRevision).toHaveBeenCalledWith('local-user', 'project-1');
    expect(createRun).not.toHaveBeenCalled();
  });
  test('rejects unknown blocks and malformed prepare requests', async () => {
    const { app, section, createRun } = setup();
    expect(
      (
        await request(app)
          .post(`${url}/blocks/missing/prepare`)
          .send({ lessonKey: preparedPlayback(section).lessonKey, voice: 'Kore' })
      ).status
    ).toBe(404);
    expect(
      (await request(app).post(`${url}/blocks/0/prepare`).send({ lessonKey: 'x', voice: '' }))
        .status
    ).toBe(400);
    expect(createRun).not.toHaveBeenCalled();
  });

  test('rejects arbitrary voice values before loading projects or starting workflows', async () => {
    const { app, section, createRun, projectReader } = setup();
    const response = await request(app)
      .post(`${url}/blocks/0/prepare`)
      .send({ lessonKey: preparedPlayback(section).lessonKey, voice: 'unconfigured-voice' });
    expect(response.status).toBe(400);
    expect(projectReader.loadProjectWithRevision).not.toHaveBeenCalled();
    expect(createRun).not.toHaveBeenCalled();
  });

  test('deduplicates each block and separates blocks and lesson revisions', async () => {
    const { app, section, createRun } = setup();
    const originalKey = preparedPlayback(section).lessonKey;
    const prepare = (lessonKey: string, block = '0', voice = 'Kore') =>
      request(app).post(`${url}/blocks/${block}/prepare`).send({ lessonKey, voice });
    await prepare(originalKey);
    await prepare(originalKey, '1', 'Zephyr');
    expect(createRun.mock.calls[0][0].dedupeKey).not.toBe(createRun.mock.calls[1][0].dedupeKey);
    section.lastGenerationRunId = 'generation-2';
    await prepare(preparedPlayback(section).lessonKey);
    expect(createRun.mock.calls[2][0].dedupeKey).not.toBe(createRun.mock.calls[0][0].dedupeKey);
  });
});

test('different playback blocks have independent durable preparation keys', async () => {
  const { app, createRun } = setup();
  const lessonKey = preparedPlayback().lessonKey;
  const first = await request(app)
    .post(`${url}/blocks/0/prepare`)
    .send({ lessonKey, voice: 'Kore' });
  const second = await request(app)
    .post(`${url}/blocks/1/prepare`)
    .send({ lessonKey, voice: 'Kore' });
  expect(first.status).toBe(202);
  expect(second.status).toBe(202);
  expect(createRun.mock.calls[0][0].dedupeKey).not.toBe(createRun.mock.calls[1][0].dedupeKey);
});

test('voices of one block share canonical narration before another recording starts', async () => {
  const { app, createRun } = setup();
  const lessonKey = preparedPlayback().lessonKey;
  await request(app).post(`${url}/blocks/0/prepare`).send({ lessonKey, voice: 'Kore' });
  await request(app).post(`${url}/blocks/0/prepare`).send({ lessonKey, voice: 'Zephyr' });
  expect(createRun.mock.calls[0][0].dedupeKey).toBe(createRun.mock.calls[1][0].dedupeKey);
});

test('keeps the visual preparation key when narration is saved', async () => {
  const { app, section, createRun } = setup();
  section.content = '1. First decision.\n2. Second decision.';
  section.contentBlocks = [{ type: 'markdown', markdown: section.content }];
  const recorded = preparedPlayback(section);
  section.playback = {
    ...recorded,
    blocks: recorded.blocks.map(block => ({ ...block, audio: [] })),
  };
  const prepareVisual = () =>
    request(app)
      .post(`${url}/blocks/0/prepare`)
      .send({ lessonKey: recorded.lessonKey, voice: 'Kore', visualOnly: true });
  expect((await prepareVisual()).status).toBe(202);
  section.playback = recorded;
  expect((await prepareVisual()).status).toBe(202);
  expect(createRun.mock.calls[0][0].dedupeKey).toBe(createRun.mock.calls[1][0].dedupeKey);
});

test('returns authoritative saved audio with a retriable visual-only list preparation', async () => {
  const { app, section, createRun } = setup();
  section.content = '1. First decision.\n2. Second decision.';
  section.contentBlocks = [{ type: 'markdown', markdown: section.content }];
  section.playback = preparedPlayback(section);
  const lessonKey = section.playback.lessonKey;
  const audio = await request(app)
    .post(`${url}/blocks/0/prepare`)
    .send({ lessonKey, voice: 'Kore' });
  expect(audio.status).toBe(200);
  expect(createRun).not.toHaveBeenCalled();
  const response = await request(app)
    .post(`${url}/blocks/0/prepare`)
    .send({ lessonKey, voice: 'Kore', visualOnly: true });
  expect(response.status).toBe(202);
  expect(response.body.recorded).toEqual({
    block: section.playback.blocks[0],
    voice: 'Kore',
    model: 'tts-model',
  });
  expect(createRun).toHaveBeenCalledOnce();
  await request(app)
    .post(`${url}/blocks/0/prepare`)
    .send({ lessonKey, voice: 'Kore', visualOnly: true });
  expect(createRun).toHaveBeenCalledTimes(2);
  const otherVoice = await request(app)
    .post(`${url}/blocks/0/prepare`)
    .send({ lessonKey, voice: 'Zephyr' });
  expect(otherVoice.body.recorded).toBeUndefined();
});
