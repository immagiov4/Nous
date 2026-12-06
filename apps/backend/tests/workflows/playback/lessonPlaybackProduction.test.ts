import { createHash } from 'node:crypto';
import {
  getPlaybackFormulaMarkdown,
  resolvePlaybackNarration,
} from '@shared/playback/lessonPlayback';
import { type LessonScene, STATIC_LESSON_SCENE_TYPES } from '@shared/playback/lessonScene';
import { beforeEach, expect, test, vi } from 'vitest';

const { prepare, prepareVisuals, structured } = vi.hoisted(() => ({
  structured: vi.fn(),
  prepare: vi.fn(),
  prepareVisuals: vi.fn(),
}));
vi.mock(
  '../../../src/services/lessonPlayback/prepareLessonPlaybackBlock.js',
  async importOriginal => ({
    ...(await importOriginal<
      typeof import('../../../src/services/lessonPlayback/prepareLessonPlaybackBlock.js')
    >()),
    prepareLessonPlaybackBlock: prepare,
    prepareLessonPlaybackVisuals: prepareVisuals,
  })
);
vi.mock('../../../src/config/modelConfig.js', async importOriginal => {
  const config = await importOriginal<typeof import('../../../src/config/modelConfig.js')>();
  return { ...config, getResolvedGlobalModelConfig: async () => config.getGlobalModelConfig() };
});

vi.mock('../../../src/services/providers/structuredGeneration.js', () => ({
  generateStructuredOutput: structured,
}));
vi.mock('../../../src/services/lessonScenes/lessonSceneIconChoice.js', () => ({
  chooseLessonSceneIcons: async ({ scene }: { scene: LessonScene }) => scene,
}));
vi.mock('../../../src/services/lessonPlayback/playbackMotion.js', () => ({
  MAX_PLAYBACK_PREPARATION_ATTEMPTS: 3,
  planPlaybackMotion: async () => [],
}));

import { modelTargetKey } from '../../../src/services/providers/modelProfileCatalog.js';
import { ttsClient } from '../../../src/services/speech/ttsClient.js';
import { createWorkflowSubstageDiagnostics } from '../../../src/workflows/diagnostics/workflowSubstageDiagnostics.js';
import { readPlaybackBankState } from '../../../src/workflows/playback/lessonPlaybackBankState.js';
import { createProductionLessonPlaybackServices } from '../../../src/workflows/playback/lessonPlaybackProduction.js';
import type { BankEntry } from '../../../src/workflows/visuals/courseVisualBank/contracts.js';
import { guidedPathScene } from '../../helpers/animatedLessonScenes';
import {
  playbackAsset,
  playbackProject,
  playbackResult,
  playbackSection,
  preparedPlayback,
} from '../../helpers/lessonPlayback.js';
import { imageAnnotateGold } from '../../services/lessonScenes/imageAnnotateGold';

beforeEach(() => vi.clearAllMocks());
const setup = (section = playbackSection()) => {
  section.playback = preparedPlayback(section);
  const assets = {
    stage: vi.fn(async () => playbackAsset),
    adoptNodeAssets: vi.fn(async () => []),
  };
  const snapshot = playbackProject(section);
  const services = createProductionLessonPlaybackServices(assets, {
    loadProjectWithRevision: async () => ({
      snapshot,
      incarnationId: 'incarnation-1',
      revision: 1,
    }),
  });
  return {
    section,
    snapshot,
    assets,
    services,
    context: {
      input: playbackResult(section).target,
      services,
      config: { maxAttempts: 3, timeoutMs: 60_000 },
      execution: { runId: 'run-1', nodeInstanceId: 'root/prepare-block' },
      idempotencyKey: 'preparation-1',
      attemptNumber: 1,
      retryFeedback: '',
      signal: new AbortController().signal,
      providerEffect: { run: async ({ operation }) => operation() },
    },
  };
};

function prepareVisualPhase(
  services: ReturnType<typeof setup>['services'],
  context: Parameters<ReturnType<typeof setup>['services']['preparePlayback']>[0],
  phase: 'visual' | 'visual-followup'
) {
  return services.preparePlayback(
    { ...context, input: { ...context.input, visualOnly: true } },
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
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    phase
  );
}

test.each([
  'succeeded',
  'failed',
  'interrupted',
] as const)('logs numeric memory samples around a %s preparation stage', async outcome => {
  const { assets, context, section, snapshot } = setup();
  const controller = new AbortController();
  const loadError = new Error('Fixture project load failure');
  const services = createProductionLessonPlaybackServices(assets, {
    loadProjectWithRevision: async () => {
      if (outcome === 'interrupted') controller.abort(loadError);
      if (outcome !== 'succeeded') throw loadError;
      return { snapshot, incarnationId: 'incarnation-1', revision: 1 };
    },
  });
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});

  try {
    const preparation = services.preparePlayback({ ...context, signal: controller.signal });
    if (outcome === 'succeeded') {
      await expect(preparation).resolves.toMatchObject({ target: playbackResult(section).target });
    } else {
      await expect(preparation).rejects.toBe(loadError);
    }
    expect(info).toHaveBeenCalledWith('[lesson-playback] Preparation stage', {
      ...context.execution,
      attemptNumber: 1,
      stage: 'load-project',
      startedAt: expect.any(Number),
      durationMs: expect.any(Number),
      outcome,
      rssBytesBefore: expect.any(Number),
      heapUsedBytesBefore: expect.any(Number),
      rssBytesAfter: expect.any(Number),
      heapUsedBytesAfter: expect.any(Number),
    });
  } finally {
    info.mockRestore();
  }
});

const plannedBankEntry = {
  briefId: '["lesson",0]',
  lessonId: 'lesson',
  route: 'generated',
  fallbackRoute: 'none',
  targetLanguage: 'it',
  reason: 'Planner decision',
  subjectEn: 'Example',
  promptEn: 'Show the example',
  gridLayout: '4x4',
} as const;

test.each([
  'none',
  'simple_diagram',
] as const)('uses the playback planner route %s without a Luna verdict', async route => {
  const { section, snapshot, context } = setup();
  const block = preparedPlayback(section).blocks[0];
  const { speech } = resolvePlaybackNarration(block);
  const state = await readPlaybackBankState({
    block,
    project: { snapshot, incarnationId: context.input.incarnationId, revision: 1 },
    input: context.input,
    sources: [],
    generatedVisuals: undefined,
    sourceImage: false,
    phase: 'visual',
    readLessonBank: async () => ({
      completed: true,
      entries: [{ ...plannedBankEntry, subjectEn: speech, route, status: 'dropped' }],
    }),
  });
  expect(state.bankFallbackForPassage?.(speech)).toBe(route);
  expect(state.refreshBankVisual).toBe(true);
});

test.each([
  '',
  'graph',
])('does not annotate an available bank panel with enabled studios %j', async studios => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', studios);
  try {
    const { assets, snapshot, context } = setup();
    const entry: BankEntry = {
      ...plannedBankEntry,
      status: 'ready',
      approved: {
        asset: playbackAsset,
        width: 384,
        height: 256,
        provenance: { kind: 'generated', provider: 'openai', model: 'sunburst' },
      },
    };
    const annotateBankPanel = vi.fn(async () => ({ aligned: true, scene: imageAnnotateGold }));
    const services = createProductionLessonPlaybackServices(
      assets,
      {
        loadProjectWithRevision: async () => ({
          snapshot,
          incarnationId: 'incarnation-1',
          revision: 1,
        }),
      },
      { readLessonBank: async () => ({ completed: true, entries: [entry] }), annotateBankPanel }
    );
    prepareVisuals.mockImplementationOnce(async input => {
      await input.resolveBankScene?.(input.block.speech);
      return { motion: [], textOnlyRanges: [{ start: 0, end: input.block.speech.length }] };
    });
    await services.preparePlayback(
      { ...context, input: { ...context.input, visualOnly: true } },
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
      ['image-annotate'],
      undefined,
      true,
      undefined,
      undefined,
      'visual',
      true
    );
    expect(annotateBankPanel).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

test('reuses a block completed between the API cache read and the run starting', async () => {
  const { assets, services, context } = setup();
  const result = await services.preparePlayback(context);
  expect(result.block.audio[0]?.asset).toEqual(playbackAsset);
  expect(result.assetOwner).toBeUndefined();
  expect(prepare).not.toHaveBeenCalled();
  expect(assets.stage).not.toHaveBeenCalled();
});

test('passes checkpointed audio to persist-block without staging it again', async () => {
  const { assets, context, section, services } = setup();
  const recording = {
    ...playbackResult(section).block.audio[0],
    voice: 'Puck',
    asset: { ...playbackAsset, id: 'b'.repeat(64) },
  };
  prepare.mockResolvedValueOnce({ prepared: { motion: [] }, audio: recording });
  const result = await services.preparePlayback({
    ...context,
    input: { ...context.input, voice: recording.voice },
  });
  expect(result).toMatchObject({
    assetOwner: context.execution.nodeInstanceId,
    block: { audio: [recording] },
  });
  expect(assets.stage).not.toHaveBeenCalled();
});

test('prepares audio for a composer image without taking ownership of that raster', async () => {
  const { section, assets, services, context } = setup();
  section.playback = undefined;
  const spec = imageAnnotateGold[0];
  const image = { id: 'c'.repeat(64), hash: 'd'.repeat(64), byteSize: 7, mediaType: 'image/png' };
  const scene: LessonScene = {
    type: 'geometry',
    title: spec.title,
    body: '',
    quote: '',
    note: '',
    items: [],
    groups: [],
    narration: 'Il viale prosegue. Le rette convergono. Le file si stringono.',
    autoplay: true,
    studioCues: [{ anchor: 'Il viale' }, { anchor: 'Le rette' }, { anchor: 'Le file' }],
    geometryStudio: { id: 'image-annotate', asset: image, spec },
  };
  const visualId = 'composer-image';
  section.contentBlocks = [
    { type: 'markdown', markdown: 'Prima frase. Seconda frase.' },
    { type: 'generated-visual', visualId },
  ];
  section.generatedVisuals = [
    {
      id: visualId,
      slotId: 'visual-1',
      createdAt: section.lastGenerationRunId,
      render: { kind: 'scene', scene },
    },
  ];
  const { asset: _asset, ...audio } = playbackResult(section).block.audio[0];
  prepare.mockResolvedValueOnce({
    prepared: { scene, motion: [] },
    audio: { ...audio, mediaType: 'audio/mpeg', bytes: new Uint8Array([1]) },
  });
  const input = playbackResult(section).target;
  const result = await services.preparePlayback({ ...context, input });
  expect(result.block.prepared?.scene).toEqual(scene);
  expect(result.imageAssetIds).toBeUndefined();
  expect(assets.stage).toHaveBeenCalledTimes(1);
});

test('keeps a cached section layout under the current contract and rejects it under a frozen one', async () => {
  const { section, assets, services, context } = setup();
  const playback = preparedPlayback(section);
  const scene: LessonScene = {
    type: 'concepts',
    conceptLayout: 'grid',
    title: 'Piano',
    body: '',
    quote: '',
    note: '',
    groups: [],
    items: [
      { label: 'Scopo', detail: '', icon: '' },
      { label: 'Risorse', detail: '', icon: '' },
    ],
  };
  section.playback = {
    ...playback,
    blocks: playback.blocks.map(block => ({
      ...block,
      prepared: {
        motion: [],
        sections: [{ range: { start: 0, end: block.speech.length }, scene }],
      },
    })),
  };
  await expect(services.preparePlayback(context)).resolves.toMatchObject({
    block: { prepared: { sections: [{ scene }] } },
  });
  await expect(
    services.preparePlayback(
      context,
      STATIC_LESSON_SCENE_TYPES,
      true,
      true,
      true,
      false,
      true,
      true,
      false
    )
  ).rejects.toMatchObject({ failure: { code: 'lesson_playback_scene_invalid' } });
  expect(prepare).not.toHaveBeenCalled();
  expect(assets.stage).not.toHaveBeenCalled();
});

test('prepares a real scene for cached audio without staging or synthesizing another recording', async () => {
  const { assets, services, context } = setup();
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
  prepareVisuals.mockResolvedValueOnce({ scene, motion: [] });
  const result = await services.preparePlayback({
    ...context,
    input: { ...context.input, visualOnly: true },
  });
  expect(result.block.prepared).toEqual({ scene, motion: [] });
  expect(result.block.audio).toEqual(preparedPlayback().blocks[0].audio);
  expect(result.assetOwner).toBeUndefined();
  expect(prepareVisuals).toHaveBeenCalledWith(
    expect.objectContaining({
      block: expect.objectContaining({ speech: 'Prima frase.', visuals: [] }),
    }),
    true
  );
  expect(prepare).not.toHaveBeenCalled();
  expect(assets.stage).not.toHaveBeenCalled();
});

test.each([
  false,
  true,
])('prepares an explicit visual with Mermaid and authored scene=%s', async hasScene => {
  const section = playbackSection();
  section.content = 'Prima frase.\n\n```mermaid\ngraph TD; A --> B\n```';
  section.contentBlocks = [{ type: 'markdown', markdown: section.content }];
  const scene = guidedPathScene;
  if (hasScene) {
    section.contentBlocks.push({ type: 'generated-visual', visualId: 'authored-scene' });
    section.generatedVisuals = [
      {
        id: 'authored-scene',
        slotId: 'visual-1',
        createdAt: section.lastGenerationRunId,
        render: { kind: 'scene', scene },
      },
    ];
  }
  const { context, services } = setup(section);
  prepareVisuals.mockImplementationOnce(async ({ block }) =>
    (
      hasScene
        ? block.visuals.some(visual => visual.kind === 'generated-visual')
        : block.visuals.length === 0
    )
      ? { scene, motion: [] }
      : { motion: [] }
  );
  await expect(prepareVisualPhase(services, context, 'visual')).resolves.toMatchObject({
    block: { prepared: { scene } },
  });
});

test.each([
  { voice: 'Kore', queuesVisual: true },
  { voice: 'Puck', queuesVisual: true },
  { voice: 'Zephyr', queuesVisual: false },
] as const)('starts automatic visuals for the requested saved voice ($voice)', async ({
  voice,
  queuesVisual,
}) => {
  const { section, context, services } = setup();
  const playback = preparedPlayback(section);
  section.playback = {
    ...playback,
    blocks: playback.blocks.map(block => ({
      ...block,
      audio: [...block.audio, { ...block.audio[0], voice: 'Puck' }],
    })),
  };
  const queueVisualPreparation = vi.fn(async () => {});
  await prepareVisualPhase(
    services,
    {
      ...context,
      input: { ...context.input, voice },
      services: { ...services, queueVisualPreparation },
    },
    'visual-followup'
  );
  expect(queueVisualPreparation).toHaveBeenCalledTimes(Number(queuesVisual));
});

test('returns an intentional all-text visual preparation and reuses the stored result', async () => {
  const { section, assets, services, context } = setup();
  const baseline = preparedPlayback(section);
  const prepared = {
    motion: [],
    textOnlyRanges: [{ start: 0, end: baseline.blocks[0].speech.length }],
  };
  const visualOnlyContext = { ...context, input: { ...context.input, visualOnly: true } };
  prepareVisuals.mockResolvedValueOnce(prepared);
  const result = await services.preparePlayback(visualOnlyContext);
  expect(result.block.prepared).toEqual(prepared);
  expect(result.block.audio).toEqual(baseline.blocks[0].audio);
  section.playback = { ...baseline, blocks: [result.block, ...baseline.blocks.slice(1)] };
  expect(await services.preparePlayback(visualOnlyContext)).toEqual(result);
  expect(prepareVisuals).toHaveBeenCalledOnce();
  expect(assets.stage).not.toHaveBeenCalled();
});

test.each([
  { supportsTextOnly: false, supportsConceptLayout: false },
  { supportsTextOnly: false, supportsConceptLayout: true },
  { supportsTextOnly: true, supportsConceptLayout: true },
])('resumes visual preparation with text=$supportsTextOnly and concepts=$supportsConceptLayout', async ({
  supportsTextOnly,
  supportsConceptLayout,
}) => {
  const { services, context, assets } = setup();
  const { prepareLessonPlaybackVisuals } = await vi.importActual<
    typeof import('../../../src/services/lessonPlayback/prepareLessonPlaybackBlock.js')
  >('../../../src/services/lessonPlayback/prepareLessonPlaybackBlock.js');
  prepareVisuals.mockImplementationOnce(prepareLessonPlaybackVisuals);
  const motionlessDraft = {
    intent: 'Compare the two source terms.',
    evidence: 'Prima frase.',
    title: 'Source terms',
    criteria: [],
    relation: null,
    diagram: null,
    body: '',
    quote: '',
    note: '',
    groups: [],
  };
  const iconQueries = { action: 'read', concept: 'sentence', object: 'document' };
  const items = ['Prima', 'frase'].map(label => ({
    label,
    detail: '',
    value: null,
    time: null,
    iconQueries,
  }));
  const supportedScene = supportsConceptLayout
    ? { type: 'concepts', conceptLayout: 'grid' }
    : { type: 'parts' };
  structured.mockImplementationOnce(async ({ output }) => {
    const offersText = output.schema.properties.type.enum.includes('text');
    return offersText
      ? { ...motionlessDraft, type: 'text', items: [] }
      : { ...motionlessDraft, ...supportedScene, items };
  });

  const result = await services.preparePlayback(
    { ...context, input: { ...context.input, visualOnly: true } },
    STATIC_LESSON_SCENE_TYPES,
    true,
    true,
    false,
    false,
    false,
    supportsTextOnly,
    supportsConceptLayout
  );
  expect(structured.mock.calls[0]?.[0].output.schema.properties.type.enum.includes('text')).toBe(
    supportsTextOnly
  );
  if (supportsTextOnly)
    expect(result.block.prepared?.textOnlyRanges).toEqual([
      { start: 0, end: result.block.speech.length },
    ]);
  else {
    expect(result.block.prepared?.textOnlyRanges).toBeUndefined();
    expect(result.block.prepared?.scene).toMatchObject({
      ...supportedScene,
      items: [{ label: 'Prima' }, { label: 'frase' }],
    });
  }
  expect(result.block.audio).toEqual(preparedPlayback().blocks[0].audio);
  expect(assets.stage).not.toHaveBeenCalled();
});

test('resumes an older formula passage using its authored Markdown and cached audio', async () => {
  const markdown = 'Use the rule $h=wx+b$ here.';
  const { section, assets, services, context } = setup({
    ...playbackSection(),
    content: markdown,
    contentBlocks: [{ type: 'markdown', markdown }],
  });
  const playback = preparedPlayback(section);
  section.playback = {
    ...playback,
    blocks: playback.blocks.map(({ prepared: _prepared, ...block }) => block),
  };
  const { prepareLessonPlaybackVisuals } = await vi.importActual<
    typeof import('../../../src/services/lessonPlayback/prepareLessonPlaybackBlock.js')
  >('../../../src/services/lessonPlayback/prepareLessonPlaybackBlock.js');
  prepareVisuals.mockImplementationOnce(prepareLessonPlaybackVisuals);
  structured.mockResolvedValueOnce({
    intent: 'Show the exact authored equation.',
    evidence: '$$\nh=wx+b\n$$',
    title: 'Equation',
    criteria: [],
    relation: null,
    diagram: null,
    body: '',
    quote: '',
    note: '',
    groups: [],
    items: [],
    type: 'text',
  });

  const result = await services.preparePlayback(
    { ...context, input: { ...context.input, visualOnly: true } },
    STATIC_LESSON_SCENE_TYPES,
    true,
    true,
    false,
    false,
    true,
    false
  );
  const request = structured.mock.calls[0]?.[0];
  expect(request.output.schema.properties.type.enum).toContain('text');
  expect(request.system).toContain('AUTHORED FORMULA');
  expect(result.block.prepared).toEqual({ motion: [] });
  expect(getPlaybackFormulaMarkdown(result.block, [{ type: 'markdown', markdown }])).toBe(
    '$$\nh=wx+b\n$$'
  );
  expect(result.block.audio).toEqual(playback.blocks[0].audio);
  expect(assets.stage).not.toHaveBeenCalled();
});

test('reuses the saved visuals for another voice and reports the resolved preparation targets', async () => {
  const { section, assets, services, context } = setup();
  const diagnostics = createWorkflowSubstageDiagnostics(context.signal);
  const liveModels = {
    playbackPreparation: { provider: 'codex', model: 'gpt-preparation', reasoningEffort: 'high' },
    scene: { provider: 'openrouter', model: 'openai/scene', reasoningEffort: 'medium' },
    sceneIcon: {
      provider: 'codex',
      model: 'gpt-icon',
      reasoningEffort: 'low',
      serviceTier: 'fast',
    },
    studioSelection: { provider: 'openrouter', model: 'openai/studio', reasoningEffort: 'low' },
    embedding: 'google/test-embedding',
  } as const;
  const scene: LessonScene = {
    type: 'parts',
    title: 'Componenti',
    body: '',
    note: '',
    quote: '',
    groups: [],
    items: [
      { label: 'Confini', detail: '', icon: '' },
      { label: 'Interazioni', detail: '', icon: '' },
    ],
  };
  const savedPrepared = {
    scene,
    motion: [{ effect: 'focus' as const, targets: ['item:0', 'item:1'], quote: 'Prima frase.' }],
  };
  const playback = preparedPlayback(section);
  section.playback = {
    ...playback,
    blocks: playback.blocks.map(block => ({ ...block, prepared: savedPrepared })),
  };
  prepare.mockResolvedValue({
    prepared: savedPrepared,
    audio: {
      bytes: new Uint8Array([1]),
      mediaType: 'audio/mpeg',
      voice: 'Puck',
      model: 'tts-model',
      durationSeconds: 1,
    },
  });
  const result = await services.preparePlayback({
    ...context,
    config: { ...context.config, liveModels },
    diagnostics,
    input: { ...context.input, voice: 'Puck' },
  });
  expect(prepare).toHaveBeenCalledWith(
    expect.objectContaining({
      block: expect.objectContaining({ prepared: section.playback?.blocks[0]?.prepared }),
      ttsModel: 'tts-model',
      voice: 'Puck',
      lesson: expect.objectContaining({ description: 'Descrizione' }),
    })
  );
  expect(assets.stage).toHaveBeenCalledWith(
    expect.objectContaining({
      runId: 'run-1',
      nodeInstanceId: 'root/prepare-block',
      mediaType: 'audio/mpeg',
    })
  );
  expect(result.block.audio).toHaveLength(1);
  expect(result.block.audio[0]?.voice).toBe('Puck');
  expect(result.block.prepared).toEqual(savedPrepared);
  const voiceId = createHash('sha256')
    .update(ttsClient.resolveVoice('tts-model', 'Puck'))
    .digest('hex');
  expect(diagnostics.playbackSnapshot()).toMatchObject({
    targets: {
      playbackPreparation: modelTargetKey('playbackPreparation', liveModels.playbackPreparation),
      scene: modelTargetKey('scene', liveModels.scene),
      sceneIcon: modelTargetKey('sceneIcon', liveModels.sceneIcon),
      studioSelection: modelTargetKey('studioSelection', liveModels.studioSelection),
      embedding: modelTargetKey('embedding', {
        provider: 'openrouter',
        model: liveModels.embedding,
      }),
      tts: modelTargetKey('tts', { provider: 'openrouter', model: 'tts-model', voiceId }),
    },
    ttsProviderCost: null,
  });
});

test.each([
  'incarnationId',
  'lessonKey',
] as const)('rejects changed %s before any provider or storage operation', async field => {
  const { services, context, assets } = setup();
  await expect(
    services.preparePlayback({ ...context, input: { ...context.input, [field]: 'stale' } })
  ).rejects.toThrow();
  expect(prepare).not.toHaveBeenCalled();
  expect(assets.stage).not.toHaveBeenCalled();
});

test.each([
  'ready',
  'new-voice',
])('rejects incompatible saved scenes on the %s path before provider or asset work', async state => {
  const { section, assets, services, context } = setup();
  const playback = preparedPlayback(section);
  section.playback = {
    ...playback,
    blocks: playback.blocks.map(block => ({
      ...block,
      prepared: { scene: guidedPathScene, motion: [] },
    })),
  };
  await expect(
    services.preparePlayback(
      {
        ...context,
        input: { ...context.input, ...(state === 'new-voice' ? { voice: 'Puck' } : {}) },
      },
      STATIC_LESSON_SCENE_TYPES
    )
  ).rejects.toMatchObject({
    failure: { code: 'lesson_playback_scene_invalid' },
  });
  expect(prepare).not.toHaveBeenCalled();
  expect(assets.stage).not.toHaveBeenCalled();
});

test('rejects legacy annotated input before resuming stored audio or scene provider effects', async () => {
  const markdown =
    'A system has <mark data-nous-annotation-id="note">boundaries</mark> and interactions.';
  const section = {
    ...playbackSection(),
    content: markdown,
    contentBlocks: [{ type: 'markdown' as const, markdown }],
  };
  const { assets, context } = setup();
  const services = createProductionLessonPlaybackServices(assets, {
    loadProjectWithRevision: async () => ({
      snapshot: playbackProject(section),
      incarnationId: 'incarnation-1',
      revision: 1,
    }),
  });
  const run = vi.fn().mockResolvedValue({
    scene: { type: 'quote', quote: 'old speech' },
    data: 'old audio',
  });
  await expect(
    services.preparePlayback({
      ...context,
      providerEffect: { run },
      input: {
        ...context.input,
        lessonKey: 'e8489e83fbb9ff282833c647795465b5ee95f5a75253ea899ae6d5667958652f',
      },
    })
  ).rejects.toMatchObject({ failure: { code: 'lesson_playback_stale' } });
  expect(run).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  expect(assets.stage).not.toHaveBeenCalled();
});

test('reuses prepared playback after source replacement even when old source chunk IDs disappeared', async () => {
  const { section, assets, services, context } = setup();
  Object.assign(section, { primaryChunkIds: ['missing-old-source:chunk-001'] });
  const result = await services.preparePlayback(context);
  expect(result.block.audio[0]?.asset).toEqual(playbackAsset);
  expect(prepare).not.toHaveBeenCalled();
  expect(assets.stage).not.toHaveBeenCalled();
});

test('reuses ready audio despite malformed optional evidence metadata', async () => {
  const { snapshot, services, context, assets } = setup();
  snapshot.researchDossiersBySectionId = {
    [context.input.sectionId]: { evidencePacketJson: '{invalid' },
  };
  const result = await services.preparePlayback(context);
  expect(result.block.audio[0]?.asset).toEqual(playbackAsset);
  expect(prepare).not.toHaveBeenCalled();
  expect(assets.stage).not.toHaveBeenCalled();
});

test('prepares another voice when optional evidence metadata cannot be read', async () => {
  const { snapshot, services, context } = setup();
  snapshot.researchDossiersBySectionId = {
    [context.input.sectionId]: { evidencePacketJson: '{invalid' },
  };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  prepare.mockResolvedValue({
    prepared: preparedPlayback(playbackSection()).blocks[0].prepared,
    audio: {
      bytes: new Uint8Array([1]),
      mediaType: 'audio/mpeg',
      voice: 'Puck',
      model: 'tts-model',
      durationSeconds: 1,
    },
  });
  try {
    await services.preparePlayback({ ...context, input: { ...context.input, voice: 'Puck' } });
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        lesson: expect.not.objectContaining({ sourceProvenance: expect.anything() }),
      })
    );
    expect(warn).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
  }
});

test('upgrades a historical list visual without synthesizing or staging its saved audio', async () => {
  const { section, assets, services, context } = setup();
  section.contentBlocks = [
    {
      type: 'markdown',
      markdown: '1. Scopo: fissare il risultato.\n2. Risorse: assegnare i mezzi.',
    },
  ];
  const playback = preparedPlayback(section);
  section.playback = playback;
  const scene: LessonScene = {
    type: 'parts',
    title: 'Piano',
    body: '',
    quote: '',
    note: '',
    groups: [],
    items: [
      { label: 'Scopo', detail: '', icon: '' },
      { label: 'Risorse', detail: '', icon: '' },
    ],
  };
  const prepared = {
    motion: [],
    scene,
    sections: [
      {
        range: { start: 0, end: playback.blocks[0].speech.length },
        items: [
          { start: 0, end: 28 },
          { start: 29, end: playback.blocks[0].speech.length },
        ],
        scene,
      },
    ],
  };
  prepareVisuals.mockResolvedValue(prepared);
  const result = await services.preparePlayback({
    ...context,
    input: { ...playbackResult(section).target, visualOnly: true },
  });
  expect(result.block.prepared?.sections?.[0].scene.items.map(item => item.label)).toEqual([
    'Scopo',
    'Risorse',
  ]);
  expect(result.block.audio).toEqual(playback.blocks[0].audio);
  expect(result.assetOwner).toBeUndefined();
  expect(prepare).not.toHaveBeenCalled();
  expect(assets.stage).not.toHaveBeenCalled();
});
