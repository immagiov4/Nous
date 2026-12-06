import type { ImageProvenance } from '@shared/lesson/imageProvenance';
import type {
  LessonPlaybackBlock,
  PlaybackMotionEvent,
  PlaybackVisual,
} from '@shared/playback/lessonPlayback';
import { resolvePlaybackNarration, segmentLessonPlayback } from '@shared/playback/lessonPlayback';
import {
  HistoricalLessonSceneSchemas,
  type LessonScene,
  STATIC_LESSON_SCENE_TYPES,
} from '@shared/playback/lessonScene';
import { playbackMode, studioCueOffset } from '@shared/playback/lessonSceneAnimation';
import type { ProjectLessonVisual } from '@shared/project/projectAsset';
import { collectProjectAssetReferences } from '@shared/project/projectBackupAssets';
import { beforeEach, expect, test, vi } from 'vitest';
import { fromJSONSchema } from 'zod';
import { discreteMathCases } from '../../helpers/discreteMath';

vi.mock('../../../src/services/speech/speechPreparationCache.js', () => ({
  speechPreparationCache: {
    resolve: async (
      _owner: string,
      _key: string,
      _parse: unknown,
      prepare: () => Promise<unknown>
    ) => prepare(),
  },
}));

const { audio, sceneGeneration, motion, structured } = vi.hoisted(() => ({
  structured: vi.fn(),
  audio: vi.fn(),
  sceneGeneration: vi.fn(),
  motion: vi.fn(),
}));
vi.mock('../../../src/services/providers/structuredGeneration.js', () => ({
  generateStructuredOutput: structured,
}));
vi.mock('../../../src/services/lessonPlayback/playbackAudio.js', async importOriginal => ({
  ...(await importOriginal<
    typeof import('../../../src/services/lessonPlayback/playbackAudio.js')
  >()),
  preparePlaybackAudio: audio,
}));
vi.mock('../../../src/services/lessonScenes/lessonSceneGeneration.js', () => ({
  generateLessonScene: sceneGeneration,
}));
vi.mock('../../../src/services/lessonPlayback/playbackMotion.js', () => ({
  MAX_PLAYBACK_PREPARATION_ATTEMPTS: 3,
  planPlaybackMotion: motion,
}));

import { getGlobalModelConfig } from '../../../src/config/modelConfig.js';
import {
  prepareLessonPlaybackBlock,
  prepareLessonPlaybackVisuals,
  usesAttachedPlaybackVisual,
} from '../../../src/services/lessonPlayback/prepareLessonPlaybackBlock.js';
import { annotateCourseBankPanel } from '../../../src/services/lessonScenes/lessonImageAnnotation.js';
import { MAX_TTS_TEXT_CHARS } from '../../../src/services/speech/ttsClient.js';
import { createWorkflowSubstageDiagnostics } from '../../../src/workflows/diagnostics/workflowSubstageDiagnostics.js';
import { toStepFailure } from '../../../src/workflows/runtime/retryPolicy.js';
import type { WorkflowProviderEffectExecutor } from '../../../src/workflows/shared/types.js';
import { guidedPathScene, proportionalScene } from '../../helpers/animatedLessonScenes';

const scene: LessonScene = {
  type: 'parts',
  title: 'Parti',
  body: '',
  note: '',
  quote: '',
  groups: [],
  items: [
    { label: 'Confini', detail: '', icon: '' },
    { label: 'Interazioni', detail: '', icon: '' },
  ],
};
const preparedAudio = {
  bytes: new Uint8Array([1]),
  durationSeconds: 1,
  mediaType: 'audio/mpeg',
  model: 'tts-model',
  voice: 'Kore',
};
const events: readonly PlaybackMotionEvent[] = [
  { effect: 'focus', targets: ['item:0', 'item:1'], quote: 'Confini e interazioni.' },
];
const block = (visuals: readonly PlaybackVisual[] = []): LessonPlaybackBlock => ({
  id: '0',
  heading: 'Componenti',
  speech: 'Confini e interazioni.',
  spans: [],
  visuals,
  audio: [],
});
const storedScene: ProjectLessonVisual = {
  id: 'visual-1',
  slotId: 'slot-1',
  createdAt: '2026-10-10T00:00:00Z',
  render: { kind: 'scene', scene },
};
const input = (
  visuals: readonly PlaybackVisual[] = [],
  generatedVisuals: readonly ProjectLessonVisual[] = []
) => ({
  userId: 'speech-test-user',
  block: block(visuals),
  lesson: { title: 'Architettura', description: 'Sistemi', generatedVisuals },
  voice: 'Kore',
  config: getGlobalModelConfig(),
  signal: new AbortController().signal,
});

beforeEach(() => {
  vi.resetAllMocks();
  audio.mockResolvedValue(preparedAudio);
  sceneGeneration.mockResolvedValue({ kind: 'scene', scene });
  motion.mockResolvedValue(events);
});

test('omits a voluntary-grasp beat assigned to the reflex phrase', async () => {
  const request = input();
  const narration =
    'Il riflesso palmare risponde al contatto con la mano. Le dita possono chiudersi quando qualcosa tocca il palmo.';
  const region = { x: 0.1, y: 0.2, w: 0.35, h: 0.4 };
  structured.mockResolvedValueOnce({
    chosen: 1,
    annotation: {
      subjectFit: 'main-subject',
      title: 'Riflesso palmare',
      alt: 'Due esempi di prensione',
      beats: [
        {
          at: 'b1',
          anchorQuote: 'chiudersi',
          label: 'Chiudersi',
          region: { ...region, x: 0.55 },
        },
        { at: 'b1', anchorQuote: 'riflesso palmare', label: 'Riflesso palmare', region },
      ],
    },
  });
  const result = await annotateCourseBankPanel({
    approved: {
      asset: { id: 'a'.repeat(64), hash: 'b'.repeat(64), byteSize: 12, mediaType: 'image/png' },
      width: 640,
      height: 480,
      provenance: { kind: 'generated', provider: 'openai', model: 'sunburst' },
    },
    raster: { bytes: new Uint8Array([0]), mediaType: 'image/png' },
    narration,
    language: 'it',
    target: 'Prensione',
    decisionId: 'reflex-beat',
    model: { model: 'luna', provider: 'openrouter', reasoningEffort: 'low' },
    signal: request.signal,
  });

  expect(result.scene).toMatchObject({
    studioCues: [{ anchor: 'riflesso palmare' }],
    geometryStudio: { spec: { beats: [{ label: 'Riflesso palmare' }] } },
  });
});

test.each([
  {
    narration: 'This valve controls the pressure. The valve now opens for the flow.',
    at: 'b2',
    anchor: 'valve',
  },
  {
    narration:
      'Count aloud one and two and three and four and five and six and seven. Now pick the highest number.',
    at: 'b1',
    anchor: 'seven',
  },
])('anchors the highlight in the numbered English phrase ($anchor)', async ({
  narration,
  at,
  anchor,
}) => {
  structured.mockResolvedValueOnce({
    chosen: 1,
    annotation: {
      subjectFit: 'main-subject',
      title: 'The valve',
      alt: 'A valve opens',
      beats: [
        {
          at,
          anchorQuote: anchor,
          label: anchor,
          region: { x: 0.1, y: 0.2, w: 0.35, h: 0.4 },
        },
      ],
    },
  });
  const result = await annotateCourseBankPanel({
    approved: {
      asset: { id: 'a'.repeat(64), hash: 'b'.repeat(64), byteSize: 12, mediaType: 'image/png' },
      width: 640,
      height: 480,
      provenance: { kind: 'generated', provider: 'openai', model: 'sunburst' },
    },
    raster: { bytes: new Uint8Array([0]), mediaType: 'image/png' },
    narration,
    language: 'en',
    target: 'Valve',
    decisionId: 'repeated-valve',
    model: { model: 'luna', provider: 'openrouter', reasoningEffort: 'low' },
    signal: input().signal,
    supportsStaticImageAnnotations: false,
  });
  const cue = result.scene?.studioCues[0];
  expect(cue).toBeDefined();
  if (!cue) throw new Error('Expected the valve highlight');
  expect(studioCueOffset(narration, cue)).toBe(narration.lastIndexOf(anchor));
  expect(result.scene?.geometryStudio.spec.beats).toEqual([
    expect.objectContaining({ at, label: anchor }),
  ]);
});

test.each([
  'none',
  'simple_diagram',
] as const)('honors a passage fallback to %s before asking the bank for a panel', async medium => {
  const request = input();
  const resolveBankScene = vi.fn(async () => scene);
  const result = await prepareLessonPlaybackVisuals(
    { ...request, bankFallbackForPassage: () => medium, resolveBankScene },
    true
  );
  expect(resolveBankScene).not.toHaveBeenCalled();
  if (medium === 'none') {
    expect(result?.scene).toBeUndefined();
    expect(result?.textOnlyRanges).toEqual([{ start: 0, end: request.block.speech.length }]);
    expect(sceneGeneration).not.toHaveBeenCalled();
  } else {
    expect(result?.scene).toEqual(scene);
    expect(sceneGeneration).toHaveBeenCalled();
  }
});

test('prepares an approved self-evident panel as a static playback scene', async () => {
  const request = input();
  const asset = { id: 'a'.repeat(64), hash: 'b'.repeat(64), byteSize: 12, mediaType: 'image/png' };
  structured.mockImplementationOnce(async ({ output }) =>
    fromJSONSchema(output.schema).parse({
      chosen: 1,
      annotation: {
        subjectFit: 'main-subject',
        title: 'Sfera e ombra',
        alt: 'Una sfera proietta un’ombra',
        beats: [],
      },
    })
  );
  const prepared = await prepareLessonPlaybackVisuals(
    {
      ...request,
      resolveBankScene: async narration =>
        (
          await annotateCourseBankPanel({
            approved: {
              asset,
              width: 640,
              height: 480,
              provenance: { kind: 'generated', provider: 'openai', model: 'sunburst' },
            },
            raster: { bytes: new Uint8Array([0]), mediaType: 'image/png' },
            narration,
            language: 'it',
            target: 'Sfera e ombra',
            decisionId: 'approved-static',
            model: { model: 'luna', provider: 'openrouter', reasoningEffort: 'low' },
            signal: request.signal,
          })
        ).scene,
    },
    true
  );
  expect(prepared?.scene).toMatchObject({
    type: 'geometry',
    studioCues: [],
    geometryStudio: { id: 'image-annotate', asset, spec: { beats: [] } },
  });
  expect(sceneGeneration).not.toHaveBeenCalled();
});

test.each([
  { kind: 'generated', provider: 'openai', model: 'sunburst', credit: 'AI illustration' },
  {
    kind: 'commons',
    title: 'Threads',
    author: 'A. Artist',
    license: 'CC BY 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    source: 'https://commons.wikimedia.org/wiki/File:Threads.png',
  },
] satisfies ImageProvenance[])('highlights a ready $kind bank panel and exports the reader and Studio asset once', async provenance => {
  const request = input();
  const asset = { id: 'a'.repeat(64), hash: 'b'.repeat(64), byteSize: 12, mediaType: 'image/png' };
  const raster: ProjectLessonVisual = {
    ...storedScene,
    render: { kind: 'image', asset, provenance },
  };
  structured.mockResolvedValueOnce({
    chosen: 1,
    annotation: {
      subjectFit: 'main-subject',
      title: 'Confini',
      alt: 'Confini e interazioni',
      beats: [
        {
          at: 'b1',
          anchorQuote: 'Confini e interazioni.',
          region: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 },
        },
      ],
    },
  });
  const result = await prepareLessonPlaybackVisuals(
    {
      ...request,
      resolveBankScene: async narration =>
        (
          await annotateCourseBankPanel({
            approved: { asset, width: 640, height: 480, provenance },
            raster: { bytes: new Uint8Array([0]), mediaType: 'image/png' },
            narration,
            language: 'it',
            target: 'Confini e interazioni',
            decisionId: 'approved-1',
            model: { model: 'luna', provider: 'openrouter', reasoningEffort: 'low' },
            signal: request.signal,
          })
        ).scene,
    },
    true
  );
  expect(result?.scene).toMatchObject({
    type: 'geometry',
    studioCues: [{ anchor: 'Confini e interazioni.' }],
    geometryStudio: {
      id: 'image-annotate',
      asset,
      spec: {
        image: provenance,
        beats: [{ at: 'b1', region: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 } }],
      },
    },
  });
  expect(sceneGeneration).not.toHaveBeenCalled();
  const exportedAssets = (generatedVisuals: ProjectLessonVisual[]) =>
    collectProjectAssetReferences({
      learningPlan: {
        sections: [
          {
            kind: 'lesson',
            id: 'lesson',
            generatedVisuals,
            playback: {
              version: 1,
              lessonKey: 'a'.repeat(64),
              blocks: [{ ...request.block, prepared: result }],
            },
          },
        ],
      },
    });
  expect(exportedAssets([])).toEqual([asset]);
  expect(exportedAssets([raster])).toEqual([asset]);
});

test('rebuilding playback retains text after a Luna rejection', async () => {
  const request = input([{ kind: 'scene', scene }]);
  const result = await prepareLessonPlaybackVisuals(
    {
      ...request,
      block: { ...request.block, prepared: { scene, motion: events } },
      bankFallbackForPassage: () => 'none',
    },
    true
  );
  expect(result?.scene).toBeUndefined();
  expect(result?.textOnlyRanges).toEqual([{ start: 0, end: request.block.speech.length }]);
  expect(sceneGeneration).not.toHaveBeenCalled();
});

test.each([
  { type: 'concepts', conceptLayout: 'grid', supportsConceptLayout: true },
  { type: 'parts', supportsConceptLayout: false },
] as const)('replaces an earlier summary with a complete $type scene while reusing its recording', async ({
  supportsConceptLayout,
  ...layout
}) => {
  const sources = [
    {
      type: 'markdown' as const,
      markdown:
        'Prima il riepilogo.\n1. Scopo: fissare il risultato.\n2. Risorse: assegnare i mezzi.\n3. Tempi: concordare le date.\n4. Rischi: valutare gli ostacoli.\n5. Verifica: controllare il risultato.',
    },
  ];
  const list = segmentLessonPlayback(sources)[1];
  const listScene = {
    ...scene,
    ...layout,
    items: ['Scopo', 'Risorse', 'Tempi', 'Rischi', 'Verifica'].map(label => ({
      label,
      detail: '',
      icon: '',
    })),
  };
  sceneGeneration.mockResolvedValue({ kind: 'scene', scene: listScene });
  const recording = {
    ...preparedAudio,
    asset: { id: 'a'.repeat(64), hash: 'b'.repeat(64), mediaType: 'audio/mpeg', byteSize: 1 },
  };
  const prepared = await prepareLessonPlaybackVisuals({
    ...input(),
    supportsConceptLayout,
    lesson: { title: 'Piano', sources },
    block: {
      ...list,
      visuals: [{ kind: 'scene', scene }],
      prepared: { scene, motion: [] },
      audio: [recording],
    },
  });
  expect(prepared.sections?.[0].scene).toMatchObject(layout);
  expect(sceneGeneration.mock.calls[0][0].allowedSceneTypes).toEqual([layout.type]);
  expect(prepared.sections?.[0].scene.items.map(item => item.label)).toEqual([
    'Scopo',
    'Risorse',
    'Tempi',
    'Rischi',
    'Verifica',
  ]);
  expect(
    prepared.sections?.[0].items?.map(range => list.speech.slice(range.start, range.end))
  ).toEqual([
    'Scopo: fissare il risultato.',
    'Risorse: assegnare i mezzi.',
    'Tempi: concordare le date.',
    'Rischi: valutare gli ostacoli.',
    'Verifica: controllare il risultato.',
  ]);
  expect(audio).not.toHaveBeenCalled();
});

test('rejects a replacement visual that omits an authored list item', async () => {
  const sources = [{ type: 'markdown' as const, markdown: '- Scopo.\n- Risorse.\n- Verifica.' }];
  await expect(
    prepareLessonPlaybackVisuals({
      ...input(),
      block: segmentLessonPlayback(sources)[0],
      lesson: { title: 'Piano', sources },
    })
  ).rejects.toThrow('The list visual did not cover every authored item.');
  expect(audio).not.toHaveBeenCalled();
});

test('prepares one recording and retains a list between two text-only passages', async () => {
  const speech =
    'The jar holds 3 litres.\n\n- First check.\n- Second check.\n\nThe tank holds 5 litres.';
  const range = { start: 0, end: speech.length };
  const request = input();
  const providerEffect: WorkflowProviderEffectExecutor = {
    run: async ({ outputSchema, operation }) =>
      outputSchema.parse(JSON.parse(JSON.stringify(await operation()))),
  };
  const target = {
    ...request,
    providerEffect,
    lesson: { ...request.lesson, sources: [{ type: 'markdown' as const, markdown: speech }] },
    block: {
      ...request.block,
      speech,
      spans: [{ speech: range, source: range, sourceBlockIndex: 0 }],
    },
  };
  const list = { ...scene, type: 'concepts' as const, conceptLayout: 'grid' as const };
  sceneGeneration
    .mockResolvedValueOnce({ kind: 'text' })
    .mockResolvedValueOnce({ kind: 'scene', scene: list })
    .mockResolvedValueOnce({ kind: 'text' });
  const { prepared } = await prepareLessonPlaybackBlock(target);
  expect(prepared).toMatchObject({
    scene: list,
    sections: [{ scene: list }],
    textOnlyRanges: [
      { start: 0, end: speech.indexOf('- First') },
      { start: speech.indexOf('\n\nThe tank'), end: speech.length },
    ],
  });
  expect(prepared.sections?.[0].items?.map(item => speech.slice(item.start, item.end))).toEqual([
    '- First check.',
    '- Second check.',
  ]);
  expect(audio).toHaveBeenCalledWith(expect.objectContaining({ text: speech }));
  expect(sceneGeneration.mock.calls.map(([request]) => request.allowTextFallback)).toEqual([
    true,
    false,
    true,
  ]);
  expect(
    await prepareLessonPlaybackVisuals({ ...target, block: { ...target.block, prepared } })
  ).toEqual(prepared);
  expect(sceneGeneration).toHaveBeenCalledTimes(3);
});

test.each([
  'invalid',
  'incomplete',
  'without-diagnostic',
])('retains the last rejected section diagnostic after %s outcomes', async outcome => {
  const sources = [{ type: 'markdown' as const, markdown: '- First.\n- Second.\n- Third.' }];
  const diagnostic = {
    type: 'Error',
    originalMessage: JSON.stringify({
      outputPath: 'direct',
      stage: 'domain',
      supportComparison: { outcome: 'absent', evidenceChars: 7 },
    }),
  };
  const invalid = {
    kind: 'invalid',
    problems: ['evidence must be an exact quotation from the lesson.'],
    diagnostic,
  };
  sceneGeneration.mockResolvedValue(
    outcome === 'incomplete'
      ? { kind: 'scene', scene }
      : outcome === 'without-diagnostic'
        ? { ...invalid, diagnostic: undefined }
        : invalid
  );
  sceneGeneration.mockResolvedValueOnce(invalid);
  const error = await prepareLessonPlaybackVisuals({
    ...input(),
    block: segmentLessonPlayback(sources)[0],
    lesson: { title: 'Plan', sources },
  }).catch(error => error);
  expect(error.message).toBe('The list visual did not cover every authored item.');
  const failure = toStepFailure(error);
  expect(failure.kind).toBe('operational');
  expect(failure.details?.diagnostic).toMatchObject({
    cause: { originalMessage: JSON.stringify(diagnostic) },
  });
  expect(sceneGeneration).toHaveBeenCalledTimes(3);
});

test('retains the existing visual for an individually recorded list item', async () => {
  const sources = [
    {
      type: 'markdown' as const,
      markdown: '1. Prima.\n\n2. Seconda.',
    },
  ];
  const current = segmentLessonPlayback(sources)[1];
  sceneGeneration.mockResolvedValue({ kind: 'text' });
  const prepared = await prepareLessonPlaybackVisuals({
    ...input(),
    block: { ...current, prepared: { scene, motion: [] } },
    lesson: { title: 'Piano', sources },
  });
  expect(prepared).toEqual({ scene, motion: [] });
  expect(sceneGeneration).not.toHaveBeenCalled();
  expect(audio).not.toHaveBeenCalled();
});

test('keeps an isolated measurement in speech and reuses the text-only preparation', async () => {
  const request = input();
  const speech = 'The jar contains 3 litres of water.';
  const target = { ...request, block: { ...request.block, speech } };
  sceneGeneration.mockImplementation(async ({ allowTextFallback }) =>
    allowTextFallback ? { kind: 'text' } : { kind: 'scene', scene }
  );

  const prepared = await prepareLessonPlaybackVisuals(target);
  expect(prepared).toEqual({
    scene: undefined,
    motion: [],
    textOnlyRanges: [{ start: 0, end: speech.length }],
  });
  expect(motion).not.toHaveBeenCalled();
  expect(
    await prepareLessonPlaybackVisuals({ ...target, block: { ...target.block, prepared } })
  ).toEqual(prepared);
  expect(sceneGeneration).toHaveBeenCalledTimes(1);
});

test.each([
  { type: 'number', values: [3], unit: 'litres' },
  { type: 'radar', values: [3, 5, 4], max: 5, unit: 'points' },
] as const)('reuses a stored $type scene with every value and its unit', async historical => {
  const { values, ...fields } = historical;
  const frozen = HistoricalLessonSceneSchemas.find(schema =>
    schema.shape.type.options.includes(historical.type)
  );
  if (!frozen) throw new Error('Expected a frozen contract for the stored scene');
  const saved = frozen.parse({
    ...scene,
    ...fields,
    items: values.map((value, index) => ({
      label: `Measure ${index + 1}`,
      value,
      detail: '',
      icon: '',
    })),
  });
  const request = input();
  const prepared = { scene: saved, motion: [] };
  expect(
    await prepareLessonPlaybackBlock({
      ...request,
      block: { ...request.block, prepared },
      allowedSceneTypes: frozen.shape.type.options,
    })
  ).toEqual({ prepared, audio: preparedAudio });
  expect(sceneGeneration).not.toHaveBeenCalled();
});

test.each([
  'quote',
] as const)('replaces a stored %s through visual preparation without synthesizing audio', async type => {
  const request = input([
    { kind: 'scene', scene: { ...scene, type, quote: 'Confini e interazioni.' } },
  ]);
  request.block = {
    ...request.block,
    prepared: { scene: { ...scene, type, quote: request.block.speech }, motion: [] },
  };
  const prepared = await prepareLessonPlaybackVisuals(request);
  expect(prepared).toEqual({ scene, motion: events });
  expect(sceneGeneration).toHaveBeenCalledWith(
    expect.objectContaining({
      lessonMarkdown: 'Confini e interazioni.',
      narration: 'Confini e interazioni.',
      allowTextFallback: true,
    })
  );
  expect(audio).not.toHaveBeenCalled();
});

test('prepares a real scene when a stored visual reference is missing', async () => {
  const result = await prepareLessonPlaybackBlock(
    input([{ kind: 'generated-visual', visualId: 'missing' }])
  );
  expect(result).toEqual({ prepared: { scene, motion: events }, audio: preparedAudio });
  expect(sceneGeneration).toHaveBeenCalledWith(
    expect.objectContaining({ lessonMarkdown: 'Confini e interazioni.', allowTextFallback: true })
  );
});

test('uses the introduced flow from its authored section without borrowing the next topic', async () => {
  const intro = 'Per accedere al servizio, il client segue questo percorso:';
  const context = `## Accesso al servizio\n\n${intro}\n\n1. Individuare il server.\n2. Contattare il server.\n3. Verificare la richiesta.`;
  const sources = [
    {
      type: 'markdown' as const,
      markdown: `${context}\n\n## Stampa\n\nInviare il documento alla stampante.`,
    },
  ];
  const raw = segmentLessonPlayback(sources).find(block => block.speech.endsWith(intro));
  if (!raw) throw new Error('Expected the introductory passage.');
  const result = await prepareLessonPlaybackBlock({
    ...input(),
    block: raw,
    lesson: { title: 'Other metadata', sources },
  });
  expect(result.prepared.scene).toEqual(scene);
  expect(sceneGeneration.mock.calls[0][0]).toMatchObject({
    lessonMarkdown: `${raw.speech}\n\nAUTHORING CONTEXT:\n${context}`,
    narration: raw.speech,
    sectionTitle: '',
    sectionDescription: '',
  });
});

test('prepares a scene and audio when additional authoring context exceeds the existing visual excerpt limit', async () => {
  const { MAX_VISUAL_LESSON_CHARS } = await import('@shared/lesson/lessonGenerationPolicy');
  const sources = [
    {
      type: 'markdown' as const,
      markdown: `Introduction.\n\n${'x'.repeat(MAX_VISUAL_LESSON_CHARS)}`,
    },
  ];
  const raw = segmentLessonPlayback(sources)[0];
  const result = await prepareLessonPlaybackBlock({
    ...input(),
    block: raw,
    lesson: { title: 'Tema', sources },
  });
  expect(result.audio).toEqual(preparedAudio);
  expect(result.prepared).toEqual({ scene, motion: events });
  expect(sceneGeneration).toHaveBeenCalledWith(
    expect.objectContaining({
      lessonMarkdown: expect.stringMatching(/^Introduction\./u),
      narration: raw.speech,
    })
  );
});

test('reports ready audio while the visual branch is still drawing', async () => {
  const request = input();
  const diagnostics = createWorkflowSubstageDiagnostics(request.signal);
  const icons = Promise.withResolvers<void>();
  sceneGeneration.mockImplementationOnce(async () => {
    await icons.promise;
    return { kind: 'scene', scene };
  });
  const preparation = prepareLessonPlaybackBlock({ ...request, diagnostics });
  try {
    await vi.waitFor(() =>
      expect(diagnostics.snapshot()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'playback-audio', outcome: 'succeeded' }),
          expect.objectContaining({ name: 'playback-visuals', outcome: 'running' }),
        ])
      )
    );
  } finally {
    icons.resolve();
    await preparation;
  }
  expect(diagnostics.snapshot()).toContainEqual(
    expect.objectContaining({ name: 'playback-visuals', outcome: 'succeeded' })
  );
});

test('plans the same scene motion while its icon selection is still pending', async () => {
  let finishIcons!: () => void;
  const icons = new Promise<void>(resolve => {
    finishIcons = resolve;
  });
  sceneGeneration.mockImplementationOnce(async request => {
    request.onValidatedScene?.(scene);
    await icons;
    return { kind: 'scene', scene };
  });
  let completed = false;
  const preparation = prepareLessonPlaybackBlock(input()).then(result => {
    completed = true;
    return result;
  });
  try {
    await vi.waitFor(() => expect(motion).toHaveBeenCalledOnce());
    expect(motion.mock.calls[0][0].scene).toEqual(scene);
    expect(completed).toBe(false);
  } finally {
    finishIcons();
  }
  expect((await preparation).prepared).toEqual({ scene, motion: events });
});

test('keeps the committed source visual without reusing discarded scene motion after icon failure', async () => {
  const recorded = new Map<string, unknown>();
  const providerEffect: WorkflowProviderEffectExecutor = {
    run: async ({ key, operation, outputSchema }) => {
      if (!recorded.has(key)) recorded.set(key, await operation());
      return outputSchema.parse(recorded.get(key));
    },
  };
  sceneGeneration.mockImplementationOnce(async request => {
    request.onValidatedScene?.(scene);
    await vi.waitFor(() => expect(motion).toHaveBeenCalledOnce());
    throw new Error('Icons unavailable');
  });
  const request = { ...input(), providerEffect };
  const expected = { motion: [] };
  await expect(prepareLessonPlaybackBlock(request)).resolves.toMatchObject({ prepared: expected });
  await expect(prepareLessonPlaybackBlock(request)).resolves.toMatchObject({ prepared: expected });
  expect(sceneGeneration).toHaveBeenCalledOnce();
  expect(motion).toHaveBeenCalledOnce();
});

test('uses the committed scene motion when a competing attempt wins the scene checkpoint', async () => {
  const committedScene = { ...scene, title: 'Componenti', items: [...scene.items].reverse() };
  const committedEvents = [
    { effect: 'reveal' as const, targets: ['item:1'], quote: 'interazioni.' },
  ];
  sceneGeneration.mockImplementationOnce(async request => {
    request.onValidatedScene?.(scene);
    return { kind: 'scene', scene };
  });
  motion.mockResolvedValueOnce(events).mockResolvedValueOnce(committedEvents);
  const providerEffect: WorkflowProviderEffectExecutor = {
    run: async ({ key, operation, outputSchema }) => {
      const result = await operation();
      return outputSchema.parse(key === 'scene' ? { scene: committedScene } : result);
    },
  };
  const result = await prepareLessonPlaybackBlock({ ...input(), providerEffect });
  expect(result.prepared).toEqual({ scene: committedScene, motion: committedEvents });
  expect(motion.mock.calls.map(([request]) => request.scene)).toEqual([scene, committedScene]);
});

test.each([
  proportionalScene,
  guidedPathScene,
])('prepares $type without planning motion events', async animated => {
  const request = input([{ kind: 'scene', scene: animated }]);
  expect(await prepareLessonPlaybackBlock(request)).toEqual({
    prepared: { scene: animated, motion: [] },
    audio: preparedAudio,
  });
  expect(motion).not.toHaveBeenCalled();
  const stored = { ...storedScene, render: { kind: 'scene' as const, scene: animated } };
  const recorded = new Map<string, unknown>();
  const providerEffect: WorkflowProviderEffectExecutor = {
    run: async ({ key, operation, outputSchema }) => {
      if (!recorded.has(key)) recorded.set(key, await operation());
      return outputSchema.parse(recorded.get(key));
    },
  };
  expect(
    await prepareLessonPlaybackBlock({
      ...input([{ kind: 'generated-visual', visualId: stored.id }], [stored]),
      providerEffect,
    })
  ).toMatchObject({ prepared: { scene: animated, motion: [] } });
  sceneGeneration.mockResolvedValueOnce({ kind: 'scene', scene: animated });
  expect(await prepareLessonPlaybackBlock(input())).toMatchObject({
    prepared: { scene: animated, motion: [] },
  });
  expect(motion).not.toHaveBeenCalled();
});

test('resumes recorded scene and motion after an audio failure without repeating their providers', async () => {
  const recorded = new Map<string, unknown>();
  const providerEffect: WorkflowProviderEffectExecutor = {
    run: async ({ key, operation, outputSchema }) => {
      if (!recorded.has(key)) recorded.set(key, await operation());
      return outputSchema.parse(recorded.get(key));
    },
  };
  audio.mockRejectedValueOnce(new Error('Audio unavailable'));
  const request = { ...input(), providerEffect, ttsModel: 'tts-model' };
  await expect(prepareLessonPlaybackBlock(request)).rejects.toThrow('Audio unavailable');
  const result = await prepareLessonPlaybackBlock(request);
  expect(result.prepared).toEqual({ scene, motion: events });
  expect(result.audio).toMatchObject({ bytes: Buffer.from([1]) });
  expect(sceneGeneration).toHaveBeenCalledOnce();
  expect(motion).toHaveBeenCalledOnce();
  expect(audio).toHaveBeenCalledTimes(2);
  await prepareLessonPlaybackBlock(request);
  expect(audio).toHaveBeenCalledTimes(2);
});

test.each([false, true])('prepares and replays durable audio (legacy: %s)', async legacy => {
  const { bytes, mediaType, ...metadata } = preparedAudio;
  const asset = {
    id: 'a'.repeat(64),
    hash: 'b'.repeat(64),
    byteSize: bytes.byteLength,
    mediaType,
  };
  const stageAudio = vi.fn(async () => asset);
  const recorded = new Map<string, unknown>();
  if (legacy) recorded.set('audio', { ...metadata, mediaType, data: 'AQ==' });
  const providerEffect: WorkflowProviderEffectExecutor = {
    run: async ({ key, operation, outputSchema }) => {
      if (!recorded.has(key)) recorded.set(key, JSON.parse(JSON.stringify(await operation())));
      return outputSchema.parse(recorded.get(key));
    },
  };
  const request = { ...input(), providerEffect, stageAudio };
  const expectedAudio = legacy
    ? { ...preparedAudio, bytes: Buffer.from(bytes) }
    : { ...metadata, asset };
  const first = await prepareLessonPlaybackBlock(request, true);
  const replay = await prepareLessonPlaybackBlock(request, true);
  expect(first.audio).toEqual(expectedAudio);
  expect(replay.audio).toEqual(expectedAudio);
  expect(audio).toHaveBeenCalledTimes(legacy ? 0 : 1);
  expect(stageAudio).toHaveBeenCalledTimes(legacy ? 0 : 1);
  if (!legacy) {
    expect(stageAudio).toHaveBeenCalledWith({ bytes, mediaType });
    expect(recorded.get('audio')).toEqual({ ...metadata, asset });
  }
});

test('waits for audio still in flight when scene failure uses a source visual', async () => {
  let finishAudio!: (value: typeof preparedAudio) => void;
  audio.mockReturnValue(
    new Promise(resolve => {
      finishAudio = resolve;
    })
  );
  sceneGeneration.mockRejectedValue(new Error('Scene unavailable'));
  let settled = false;
  const preparation = prepareLessonPlaybackBlock(input()).finally(() => {
    settled = true;
  });
  await vi.waitFor(() => expect(sceneGeneration).toHaveBeenCalled());
  await Promise.resolve();
  expect(settled).toBe(false);
  finishAudio(preparedAudio);
  await expect(preparation).resolves.toMatchObject({
    prepared: { motion: [] },
    audio: preparedAudio,
  });
});

test('keeps a paid scene when motion fails before it can be recorded', async () => {
  const recorded = new Map<string, unknown>();
  const providerEffect: WorkflowProviderEffectExecutor = {
    run: async ({ key, operation, outputSchema }) => {
      if (!recorded.has(key)) recorded.set(key, await operation());
      return outputSchema.parse(recorded.get(key));
    },
  };
  motion.mockRejectedValueOnce(new Error('Motion unavailable'));
  const request = { ...input(), providerEffect };
  await expect(prepareLessonPlaybackBlock(request)).rejects.toThrow('Motion unavailable');
  await expect(prepareLessonPlaybackBlock(request)).resolves.toMatchObject({ prepared: { scene } });
  expect(sceneGeneration).toHaveBeenCalledOnce();
  expect(motion).toHaveBeenCalledTimes(2);
});

test('grounds generated visuals in block speech without lesson-wide metadata', async () => {
  const request = input();
  const snapshot = structuredClone(request.block);
  expect(await prepareLessonPlaybackBlock(request)).toEqual({
    prepared: { scene, motion: events },
    audio: preparedAudio,
  });
  expect(sceneGeneration).toHaveBeenCalledTimes(1);
  const sceneRequest = sceneGeneration.mock.calls[0][0];
  expect(sceneRequest).toMatchObject({
    lessonMarkdown: request.block.speech,
    sectionTitle: '',
    sectionDescription: '',
    signal: request.signal,
  });
  expect(sceneRequest.plan).toBeUndefined();
  expect(motion).toHaveBeenCalledWith({
    scene,
    speech: request.block.speech,
    config: request.config,
    signal: request.signal,
  });
  expect(audio).toHaveBeenCalledWith({
    text: request.block.speech,
    voice: request.voice,
    signal: request.signal,
  });
  expect(request.block).toEqual(snapshot);
});

test.each([
  { visuals: [{ kind: 'scene', scene }], stored: [] },
  { visuals: [{ kind: 'generated-visual', visualId: storedScene.id }], stored: [storedScene] },
  {
    visuals: [
      { kind: 'markdown', markdown: '| A | B |' },
      { kind: 'scene', scene },
    ],
    stored: [],
  },
] satisfies {
  visuals: PlaybackVisual[];
  stored: ProjectLessonVisual[];
}[])('reuses an existing scene with its own motion', async ({ visuals, stored }) => {
  const result = await prepareLessonPlaybackBlock(input(visuals, stored));
  expect(result).toEqual({ prepared: { scene, motion: events }, audio: preparedAudio });
  expect(sceneGeneration).not.toHaveBeenCalled();
  expect(motion).toHaveBeenCalledTimes(1);
  expect(audio).toHaveBeenCalledTimes(1);
});

test.each([
  { adjacent: [], name: 'on its own' },
  { adjacent: [{ kind: 'scene', scene }], name: 'beside a second scene' },
] satisfies {
  adjacent: PlaybackVisual[];
  name: string;
}[])('plays a saved generated annotation $name', async ({ adjacent }) => {
  const illustration: ProjectLessonVisual = {
    ...storedScene,
    render: {
      kind: 'scene',
      scene: {
        ...scene,
        type: 'geometry',
        items: [],
        autoplay: true,
        narration: 'Confini e interazioni.',
        studioCues: [{ anchor: 'Confini' }],
        geometryStudio: {
          id: 'image-annotate',
          asset: { id: 'a'.repeat(64), hash: 'b'.repeat(64), byteSize: 12, mediaType: 'image/png' },
          spec: {
            title: 'Confini',
            alt: 'Illustrazione dei confini',
            beats: [{ at: 'b1' }],
            image: {
              kind: 'generated',
              provider: 'openrouter',
              model: 'example/image-model',
              width: 640,
              height: 480,
            },
          },
        },
      },
    },
  };
  const reference = { kind: 'generated-visual' as const, visualId: illustration.id };
  const request = input([reference, ...adjacent], [illustration]);

  expect(usesAttachedPlaybackVisual(request)).toBe(true);
  expect(await prepareLessonPlaybackBlock(request)).toEqual({
    prepared: { motion: [] },
    audio: preparedAudio,
  });
  expect(request.block.visuals).toEqual([reference, ...adjacent]);
  expect(sceneGeneration).not.toHaveBeenCalled();
  expect(motion).not.toHaveBeenCalled();
});

test.each([
  { visuals: [{ kind: 'markdown', markdown: '| A | B |' }], stored: [] },
  {
    visuals: [{ kind: 'generated-visual', visualId: 'visual-1' }],
    stored: [{ ...storedScene, render: { kind: 'svg', code: '<svg />' } }],
  },
] satisfies {
  visuals: PlaybackVisual[];
  stored: ProjectLessonVisual[];
}[])('prepares audio without motion for visuals without scene data', async ({
  visuals,
  stored,
}) => {
  expect(await prepareLessonPlaybackBlock(input(visuals, stored))).toEqual({
    prepared: { motion: [] },
    audio: preparedAudio,
  });
  expect(sceneGeneration).not.toHaveBeenCalled();
  expect(motion).not.toHaveBeenCalled();
  expect(audio).toHaveBeenCalledTimes(1);
});

test('feeds scene validation problems into the corrective attempt', async () => {
  sceneGeneration.mockResolvedValueOnce({
    kind: 'invalid',
    problems: ['Evidence must match the source.'],
  });
  await expect(prepareLessonPlaybackBlock(input())).resolves.toMatchObject({ prepared: { scene } });
  expect(sceneGeneration).toHaveBeenCalledTimes(2);
  expect(sceneGeneration.mock.calls[1][0].retryFeedback).toBe('Evidence must match the source.');
});

test('reuses prepared visuals and motion when preparing another voice', async () => {
  const request = input();
  const prepared = { scene, motion: events };
  const result = await prepareLessonPlaybackBlock({
    ...request,
    block: { ...request.block, prepared },
    voice: 'Puck',
  });
  expect(result.prepared).toBe(prepared);
  expect(sceneGeneration).not.toHaveBeenCalled();
  expect(motion).not.toHaveBeenCalled();
  expect(audio).toHaveBeenCalledWith({
    text: request.block.speech,
    voice: 'Puck',
    signal: request.signal,
  });
});

test('uses a source visual after three invalid attempts or an immediate operational failure', async () => {
  sceneGeneration.mockResolvedValue({ kind: 'invalid', problems: ['Invalid quotation.'] });
  const failure = await prepareLessonPlaybackBlock(input()).catch(error => toStepFailure(error));
  expect(failure).toMatchObject({
    prepared: { motion: [] },
  });
  expect(sceneGeneration).toHaveBeenCalledTimes(3);
  sceneGeneration.mockReset().mockRejectedValue(new Error('Provider unavailable'));
  await expect(prepareLessonPlaybackBlock(input())).resolves.toMatchObject({
    prepared: { motion: [] },
  });
  expect(sceneGeneration).toHaveBeenCalledTimes(1);
});

test.each([
  'new',
  'existing-scene',
  'prepared',
])('rejects oversized %s speech before any provider work', async state => {
  const request = input();
  const run = vi.fn();
  await expect(
    prepareLessonPlaybackBlock({
      ...request,
      providerEffect: { run },
      block: {
        ...request.block,
        speech: 'a'.repeat(MAX_TTS_TEXT_CHARS + 1),
        visuals: state === 'existing-scene' ? [{ kind: 'scene', scene }] : [],
        ...(state === 'prepared' ? { prepared: { scene, motion: events } } : {}),
      },
    })
  ).rejects.toMatchObject({
    failure: { kind: 'permanent', code: 'lesson_playback_text_too_long' },
  });
  expect(run).not.toHaveBeenCalled();
  expect(sceneGeneration).not.toHaveBeenCalled();
  expect(motion).not.toHaveBeenCalled();
  expect(audio).not.toHaveBeenCalled();
});

test('accepts speech at the existing TTS request limit', async () => {
  const request = input();
  await expect(
    prepareLessonPlaybackBlock({
      ...request,
      block: { ...request.block, speech: 'a'.repeat(MAX_TTS_TEXT_CHARS) },
    })
  ).resolves.toMatchObject({ prepared: { scene }, audio: preparedAudio });
  expect(sceneGeneration).toHaveBeenCalledOnce();
  expect(audio).toHaveBeenCalledOnce();
});

test('shows several scenes of one block without motion', async () => {
  await expect(
    prepareLessonPlaybackBlock(
      input(
        [
          { kind: 'scene', scene },
          { kind: 'generated-visual', visualId: storedScene.id },
        ],
        [storedScene]
      )
    )
  ).resolves.toEqual({ prepared: { motion: [] }, audio: preparedAudio });
  expect(motion).not.toHaveBeenCalled();
});

test('propagates cancellation before preparation', async () => {
  await expect(
    prepareLessonPlaybackBlock({ ...input(), signal: AbortSignal.abort() })
  ).rejects.toThrow();
  expect(sceneGeneration).not.toHaveBeenCalled();
  expect(audio).not.toHaveBeenCalled();
});

test.each([
  'inline',
  'stored',
  'prepared',
  'multiple',
])('rejects %s animated scenes in a resumed static contract before provider work', async location => {
  const stored = { ...storedScene, render: { kind: 'scene' as const, scene: guidedPathScene } };
  const inlineVisuals: PlaybackVisual[] = [
    { kind: 'scene', scene: guidedPathScene },
    ...(location === 'multiple' ? [{ kind: 'scene' as const, scene }] : []),
  ];
  const visuals: PlaybackVisual[] =
    location === 'stored' ? [{ kind: 'generated-visual', visualId: stored.id }] : inlineVisuals;
  const request = input(location === 'prepared' ? [] : visuals, [stored]);
  const run = vi.fn();
  await expect(
    prepareLessonPlaybackBlock({
      ...request,
      allowedSceneTypes: STATIC_LESSON_SCENE_TYPES,
      providerEffect: { run },
      block: {
        ...request.block,
        ...(location === 'prepared' ? { prepared: { scene: guidedPathScene, motion: [] } } : {}),
      },
    })
  ).rejects.toMatchObject({ failure: { code: 'lesson_playback_scene_invalid' } });
  expect(run).not.toHaveBeenCalled();
  expect(audio).not.toHaveBeenCalled();
  expect(sceneGeneration).not.toHaveBeenCalled();
  expect(motion).not.toHaveBeenCalled();
});

test('keeps source visuals and bounded diagnostics after scene validation failure', async () => {
  const diagnostic = { type: 'Error', originalMessage: 'Malformed scene.' };
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  sceneGeneration.mockResolvedValue({
    kind: 'invalid',
    problems: ['The connection "PRIVATE_MODEL_LABEL" needs source evidence.'],
    diagnostic,
  });
  await expect(prepareLessonPlaybackBlock(input())).resolves.toMatchObject({
    prepared: { motion: [] },
  });
  expect(sceneGeneration).toHaveBeenCalledTimes(3);
  expect(warning).toHaveBeenCalledWith(expect.any(String), {
    diagnostic,
  });
  expect(JSON.stringify(warning.mock.calls)).not.toContain('PRIVATE_MODEL_LABEL');
});

test('records a safe reason when generated scenes omit authored mathematics', async () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const sources = [
    { type: 'markdown' as const, markdown: '$$x+y$$\n\nThe sum combines the inputs.' },
  ];
  const mathBlock = segmentLessonPlayback(sources).at(-1);
  if (!mathBlock) throw new Error('Expected a formula passage.');
  structured.mockResolvedValue({ spokenMath: [{ formula: '$$x+y$$', spoken: 'x plus y' }] });
  sceneGeneration.mockResolvedValue({ kind: 'scene', scene: formulaSpotlight });
  const result = await prepareLessonPlaybackBlock({
    ...input(),
    block: mathBlock,
    lesson: { title: '', sources },
  });
  expect(result.prepared.scene).toBeUndefined();
  expect(result.audio.bytes).toEqual(preparedAudio.bytes);
  expect(sceneGeneration).toHaveBeenCalledTimes(3);
  expect(warning).toHaveBeenCalledWith(expect.any(String), {
    diagnostic: {
      type: 'Error',
      originalMessage: 'Generated scene did not retain authored mathematics.',
    },
  });
  expect(JSON.stringify(warning.mock.calls)).not.toContain('x+y');
});

import {
  getPlaybackFormulaMarkdown,
  getPlaybackMathMarkdown,
} from '@shared/playback/lessonPlayback';
import { FORMULA_SPOTLIGHT_MARKDOWN, formulaSpotlight } from '../../helpers/formulaSpotlight';

test('audio-first preparation uses existing pronunciation even before the first recording', async () => {
  const [block] = segmentLessonPlayback([{ type: 'markdown', markdown: 'Il valore è $x$.' }]);
  const spokenMath = [{ formula: '$x$', spoken: 'ics' }];
  structured.mockResolvedValue({ spokenMath: [{ formula: '$x$', spoken: 'x' }] });
  const result = await prepareLessonPlaybackBlock(
    {
      ...input(),
      block: { ...block, prepared: { motion: [], spokenMath } },
    },
    true
  );
  expect(result.prepared.spokenMath).toEqual(spokenMath);
  expect(structured).not.toHaveBeenCalled();
});

test('preparation asks the model to choose a form for the complete math passage', async () => {
  const mathBlock = segmentLessonPlayback([
    { type: 'markdown', markdown: FORMULA_SPOTLIGHT_MARKDOWN },
  ])[0];
  const spokenMath = [
    {
      formula: String.raw`$p_\theta(y\mid x)$`,
      spoken: 'pi con parametro theta di ipsilon dato ics',
    },
  ];
  structured.mockResolvedValue({ spokenMath });
  sceneGeneration.mockResolvedValue({ kind: 'scene', scene: formulaSpotlight });
  expect(await prepareLessonPlaybackBlock({ ...input(), block: mathBlock })).toMatchObject({
    prepared: { scene: formulaSpotlight, motion: [] },
  });
  expect(sceneGeneration).toHaveBeenCalledWith(
    expect.objectContaining({
      lessonMarkdown: expect.stringContaining(String.raw`p_\theta(y\mid x)`),
      narration: resolvePlaybackNarration(mathBlock, spokenMath).speech,
    })
  );
  expect(motion).not.toHaveBeenCalled();
  expect(sceneGeneration.mock.calls[0][0].allowTextFallback).toBe(true);
});

test('code containing math syntax retains its authored visual', async () => {
  const codeBlock = segmentLessonPlayback([
    { type: 'markdown', markdown: 'Leggi questo codice.\n\n```js\nconst price = "$x$";\n```' },
  ])[0];
  expect(getPlaybackMathMarkdown(codeBlock)).toBeUndefined();
  await prepareLessonPlaybackBlock({ ...input(), block: codeBlock });
  expect(sceneGeneration).not.toHaveBeenCalled();
});
test('prepares one shared spoken formula before TTS and preserves that paid result after an audio retry', async () => {
  const markdown = String.raw`Consideriamo $p_\theta(y\mid x)$. La probabilità descrive il risultato.`;
  const raw = segmentLessonPlayback([{ type: 'markdown', markdown }])[0];
  const spokenMath = [
    { formula: String.raw`$p_\theta(y\mid x)$`, spoken: 'p con parametro theta di y dato x' },
  ];
  structured.mockResolvedValue({ spokenMath });
  const recorded = new Map<string, unknown>();
  const providerEffect: WorkflowProviderEffectExecutor = {
    run: async ({ key, operation, outputSchema }) => {
      if (!recorded.has(key)) recorded.set(key, await operation());
      return outputSchema.parse(recorded.get(key));
    },
  };
  const request = { ...input(), block: raw, providerEffect };
  audio.mockRejectedValueOnce(new Error('Audio unavailable'));
  await expect(prepareLessonPlaybackBlock(request)).rejects.toThrow('Audio unavailable');
  const result = await prepareLessonPlaybackBlock(request);
  expect(audio).toHaveBeenLastCalledWith(
    expect.objectContaining({
      text: 'Consideriamo p con parametro theta di y dato x. La probabilità descrive il risultato.',
    })
  );
  expect(result.prepared).toMatchObject({ spokenMath });
  expect(structured).toHaveBeenCalledOnce();
  await prepareLessonPlaybackBlock({ ...request, block: { ...raw, prepared: result.prepared } });
  expect(structured).toHaveBeenCalledOnce();
});

test.each(
  discreteMathCases
)('sends complete $name pronunciation to TTS and reuses it for another voice', async fixture => {
  const block = segmentLessonPlayback([{ type: 'markdown', markdown: fixture.markdown }])[0];
  structured.mockResolvedValue({ spokenMath: fixture.spokenMath });
  const request = { ...input(), block };
  const result = await prepareLessonPlaybackBlock(request);
  const preparedBlock = { ...block, prepared: result.prepared };
  const narration = resolvePlaybackNarration(preparedBlock);
  expect(result.prepared.spokenMath).toEqual(fixture.spokenMath);
  expect(audio).toHaveBeenLastCalledWith(expect.objectContaining({ text: narration.speech }));
  expect(
    narration.spans
      .filter(span => span.math)
      .map(span => narration.speech.slice(span.speech.start, span.speech.end))
  ).toEqual(fixture.spokenMath.map(entry => entry.spoken));
  await prepareLessonPlaybackBlock({ ...request, block: preparedBlock, voice: 'Puck' });
  expect(structured).toHaveBeenCalledOnce();
  expect(audio).toHaveBeenLastCalledWith(
    expect.objectContaining({ text: narration.speech, voice: 'Puck' })
  );
});

test('retains legacy preparation without buying pronunciations when adding another voice', async () => {
  const block = segmentLessonPlayback([
    { type: 'markdown', markdown: 'Consideriamo $x$. Poi proseguiamo.' },
  ])[0];
  const prepared = { motion: [] };
  const result = await prepareLessonPlaybackBlock({
    ...input(),
    block: { ...block, prepared },
    voice: 'Puck',
  });
  expect(result.prepared).toBe(prepared);
  expect(structured).not.toHaveBeenCalled();
  expect(audio).toHaveBeenCalledWith(
    expect.objectContaining({ text: block.speech, voice: 'Puck' })
  );
});

test('carries identified transcription provenance to scene, spoken math and motion preparation', async () => {
  const sourceProvenance = {
    kind: 'vision-transcription' as const,
    sources: [{ title: 'Synthetic notes', transcribedPages: [7] }],
  };
  const request = input();
  const raw = {
    ...segmentLessonPlayback([{ type: 'markdown', markdown: 'Consideriamo $x$.' }])[0],
    visuals: [],
  };
  structured.mockResolvedValue({ spokenMath: [{ formula: '$x$', spoken: 'ics' }] });
  await prepareLessonPlaybackBlock({
    ...request,
    block: raw,
    lesson: { ...request.lesson, sourceProvenance },
  });
  expect(sceneGeneration.mock.calls[0][0]).toMatchObject({
    sourceProvenance,
    sectionDescription: '',
    sectionTitle: '',
  });
  expect(JSON.parse(structured.mock.calls[0][0].prompt).sourceProvenance).toEqual(sourceProvenance);
  expect(motion.mock.calls[0][0].sourceProvenance).toEqual(sourceProvenance);
});

test.each([
  {
    language: 'text',
    body: 'A vector is an ordered list. It has two entries.',
    kind: 'prose',
    spoken: 'A vector is an ordered list. It has two entries.',
  },
  { language: 'plaintext', body: '+---+\n| x |\n+---+', kind: 'code', spoken: '' },
  { language: '', body: 'INFO started\nERROR stopped', kind: 'code', spoken: '' },
])('classifies an ambiguous $language fence once before preparing narration: $kind', async fixture => {
  const markdown = `Introduction.\n\n\x60\x60\x60${fixture.language}\n${fixture.body}\n\x60\x60\x60\n\nContinue.`;
  const raw = segmentLessonPlayback([{ type: 'markdown', markdown }])[0];
  const fencedCode = [{ visualIndex: 0, kind: fixture.kind, spoken: fixture.spoken }];
  structured.mockResolvedValue({ spokenMath: [], fencedCode });
  const recorded = new Map<string, unknown>();
  const providerEffect: WorkflowProviderEffectExecutor = {
    run: async ({ key, operation, outputSchema }) => {
      if (!recorded.has(key)) recorded.set(key, await operation());
      return outputSchema.parse(recorded.get(key));
    },
  };
  const request = { ...input(), block: raw, providerEffect };
  const result = await prepareLessonPlaybackBlock(request);
  const resolved = resolvePlaybackNarration({ ...raw, prepared: result.prepared });
  expect(audio).toHaveBeenLastCalledWith(
    expect.objectContaining({
      text: fixture.kind === 'prose' ? `Introduction.\n${fixture.spoken}` : 'Introduction.',
    })
  );
  expect(resolved.visuals).toEqual([
    {
      kind: 'markdown',
      markdown:
        fixture.kind === 'prose'
          ? fixture.body
          : `\x60\x60\x60${fixture.language}\n${fixture.body}\n\x60\x60\x60`,
    },
  ]);
  expect(structured).toHaveBeenCalledOnce();
  await prepareLessonPlaybackBlock({
    ...request,
    block: { ...raw, prepared: result.prepared },
    voice: 'Puck',
  });
  expect(structured).toHaveBeenCalledOnce();
});

test('never classifies a fence with a programming language', async () => {
  const raw = segmentLessonPlayback([
    { type: 'markdown', markdown: 'Introduction.\n\n```python\nprint("hello")\n```' },
  ])[0];
  await prepareLessonPlaybackBlock({ ...input(), block: raw });
  expect(structured).not.toHaveBeenCalled();
  expect(audio).toHaveBeenCalledWith(expect.objectContaining({ text: 'Introduction.' }));
});

test('classifies a fenced introduction and pronounces display math in one recorded response', async () => {
  const markdown =
    'Before.\n\n## Topic\n\n```text\nA vector has components.\n```\n\n$$x = 2$$\n\nThen $x$ is the input.';
  const raw = segmentLessonPlayback([{ type: 'markdown', markdown }])[1];
  structured.mockResolvedValue({
    spokenMath: [
      { formula: '$$x = 2$$', spoken: 'ics uguale due' },
      { formula: '$x$', spoken: 'ics' },
    ],
    fencedCode: [{ visualIndex: 0, kind: 'prose', spoken: 'A vector has components.' }],
  });
  const result = await prepareLessonPlaybackBlock({ ...input(), block: raw });
  const resolved = resolvePlaybackNarration({ ...raw, prepared: result.prepared });
  expect(resolved.speech).toBe(
    'Topic\nA vector has components.\nics uguale due\nThen ics is the input.'
  );
  expect(audio).toHaveBeenCalledWith(expect.objectContaining({ text: resolved.speech }));
  expect(structured).toHaveBeenCalledOnce();
  expect(resolved.visuals).toEqual([
    { kind: 'markdown', markdown: 'A vector has components.' },
    { kind: 'markdown', markdown: '$$x = 2$$' },
    { kind: 'markdown', markdown: 'Then $x$ is the input.' },
  ]);
});

test.each([
  [],
  [{ visualIndex: 1, kind: 'prose', spoken: 'A vector has components.' }],
  [{ visualIndex: 0, kind: 'prose', spoken: '' }],
  [{ visualIndex: 0, kind: 'code', spoken: 'Invented narration' }],
])('rejects incomplete or inconsistent recorded fence decisions: %j', async fencedCode => {
  const raw = segmentLessonPlayback([
    { type: 'markdown', markdown: 'Before.\n\n```text\nA vector has components.\n```' },
  ])[0];
  structured.mockResolvedValue({ spokenMath: [], fencedCode });
  await expect(prepareLessonPlaybackBlock({ ...input(), block: raw })).rejects.toMatchObject({
    failure: { code: 'lesson_playback_spoken_math_invalid' },
  });
  expect(audio).not.toHaveBeenCalled();
});

test.each([
  '```text\nA vector has components.',
  '~~~plaintext\r\nA vector has components.\r\n~~~',
  '> ```text\n> A vector has components.\n> ```',
])('keeps complete source bodies for eligible fenced syntax: %j', async source => {
  const markdown = `Before.\n\n${source}\n\nAfter.`;
  const blocks = segmentLessonPlayback([{ type: 'markdown', markdown }]);
  const raw = blocks.find(block => block.spans.some(span => span.fencedCode));
  if (!raw) throw new Error('Expected a fenced occurrence.');
  structured.mockResolvedValue({
    spokenMath: [],
    fencedCode: [{ visualIndex: 0, kind: 'prose', spoken: 'A vector has components.' }],
  });
  const result = await prepareLessonPlaybackBlock({ ...input(), block: raw });
  expect(resolvePlaybackNarration({ ...raw, prepared: result.prepared }).speech).toContain(
    'A vector has components.'
  );
  const span = raw.spans.find(span => span.fencedCode);
  expect(markdown.slice(span?.source.start, span?.source.end)).toContain(
    'A vector has components.'
  );
});

test('classifies a final fenced introduction using the previous narrated passage as its anchor', async () => {
  const markdown = 'Before.\n\n## Topic\n\n```text\nA vector has components.\n```';
  const raw = segmentLessonPlayback([{ type: 'markdown', markdown }])[0];
  structured.mockResolvedValue({
    spokenMath: [],
    fencedCode: [{ visualIndex: 0, kind: 'prose', spoken: 'A vector has components.' }],
  });
  const result = await prepareLessonPlaybackBlock({ ...input(), block: raw });
  expect(resolvePlaybackNarration({ ...raw, prepared: result.prepared }).speech).toBe(
    'Before.\nTopic\nA vector has components.'
  );
});

test.each([
  'invalid',
  'unavailable',
])('keeps audio usable with a source visual when scene generation is %s', async failure => {
  if (failure === 'invalid')
    sceneGeneration.mockResolvedValue({ kind: 'invalid', problems: ['Invalid evidence'] });
  else sceneGeneration.mockRejectedValue(new Error('Provider unavailable'));
  const request = input();
  const result = await prepareLessonPlaybackBlock(request);
  expect(result.prepared.scene).toBeUndefined();
  expect(result.prepared.motion).toEqual([]);
  expect(result.audio).toEqual(preparedAudio);
  expect(motion).not.toHaveBeenCalled();
});

test('propagates cancellation during scene generation instead of committing a fallback', async () => {
  const controller = new AbortController();
  const reason = new Error('Preparation cancelled');
  sceneGeneration.mockImplementationOnce(async () => {
    controller.abort(reason);
    throw new Error('Provider interrupted');
  });
  await expect(prepareLessonPlaybackBlock({ ...input(), signal: controller.signal })).rejects.toBe(
    reason
  );
});
test('uses sourced mathematics when corrective scene attempts cannot produce valid symbol links', async () => {
  const sources = [
    {
      type: 'markdown' as const,
      markdown: 'La formula è questa.\n\n$$x_i+y$$\n\nIl pedice i distingue le componenti.',
    },
  ];
  const mathBlock = segmentLessonPlayback(sources).find(block =>
    block.speech.includes('Il pedice')
  );
  if (!mathBlock) throw new Error('Explanation must be projected');
  sceneGeneration.mockResolvedValue({
    kind: 'invalid',
    problems: ['The symbol link does not cover its spoken element.'],
  });
  const result = await prepareLessonPlaybackBlock({
    ...input(),
    block: mathBlock,
    lesson: { title: '', sources },
  });
  expect(result.prepared.scene).toBeUndefined();
  expect(result.prepared.motion).toEqual([]);
  expect(result.audio.bytes).toEqual(preparedAudio.bytes);
});

test('prepares resumed nonempty-anchor contracts without requesting unlinked spotlight symbols', async () => {
  await prepareLessonPlaybackBlock({ ...input(), supportsUnlinkedFormulaSymbols: false });
  const request = sceneGeneration.mock.calls[0][0];
  expect(request.allowedSceneTypes).not.toContain('formula-spotlight');
  expect(request.allowedSceneTypes).toContain('parts');
});

test('rejects cached unlinked references before provider work under a frozen required-anchor contract', async () => {
  const request = input();
  const scene = {
    ...formulaSpotlight,
    symbols: formulaSpotlight.symbols.map(symbol => ({ ...symbol, anchor: '' })),
  };
  await expect(
    prepareLessonPlaybackBlock({
      ...request,
      supportsUnlinkedFormulaSymbols: false,
      block: { ...request.block, prepared: { scene, motion: [] } },
    })
  ).rejects.toMatchObject({ failure: { code: 'lesson_playback_scene_invalid' } });
  expect(sceneGeneration).not.toHaveBeenCalled();
  expect(audio).not.toHaveBeenCalled();
});

test('supplies the retained complete equation when the current passage names an inline subscript', async () => {
  const sources = [
    {
      type: 'markdown' as const,
      markdown:
        '# Formula\n\nLa formula è\n\n$$h_i=b_i+w_i x$$\n\nIl pedice $i$ identifica la componente.',
    },
  ];
  const block = segmentLessonPlayback(sources).find(candidate =>
    candidate.speech.includes('Il pedice')
  );
  if (!block) throw new Error('Explanation must be projected');
  structured.mockResolvedValue({ spokenMath: [{ formula: '$i$', spoken: 'i' }] });
  sceneGeneration.mockResolvedValue({ kind: 'text' });
  const request = input();
  await prepareLessonPlaybackBlock({ ...request, block, lesson: { ...request.lesson, sources } });
  expect(sceneGeneration).toHaveBeenCalledWith(
    expect.objectContaining({ lessonMarkdown: expect.stringContaining('h_i=b_i+w_i x') })
  );
});

test('reuses a degraded formula through saved preparation and regenerates it on request', async () => {
  const sources = [
    { type: 'markdown' as const, markdown: '$$x+y$$\n\nLa somma riunisce gli ingressi.' },
  ];
  const raw = segmentLessonPlayback(sources).at(-1);
  if (!raw) throw new Error('Expected a formula passage.');
  structured.mockResolvedValue({ spokenMath: [{ formula: '$$x+y$$', spoken: 'ics più ipsilon' }] });
  sceneGeneration.mockResolvedValue({
    kind: 'invalid',
    problems: ['Formula symbol anchors must be exact, unique and ordered in the narration.'],
  });
  const request = { ...input(), block: raw, lesson: { title: '', sources } };
  const result = await prepareLessonPlaybackBlock(request);
  expect(result.prepared.scene).toBeUndefined();
  expect(result.prepared.motion).toEqual([]);
  expect(result.audio.bytes).toEqual(preparedAudio.bytes);
  expect(sceneGeneration).toHaveBeenCalledTimes(3);
  expect(getPlaybackFormulaMarkdown(raw, sources)).toContain('x+y');
  await prepareLessonPlaybackBlock({
    ...request,
    block: { ...raw, prepared: JSON.parse(JSON.stringify(result.prepared)) },
  });
  expect(sceneGeneration).toHaveBeenCalledTimes(3);
  await prepareLessonPlaybackBlock(request);
  expect(sceneGeneration).toHaveBeenCalledTimes(6);
});

test('persists resolved animation citations as a durable provider result', async () => {
  const unanchored = {
    ...guidedPathScene,
    steps: guidedPathScene.steps.map(step => ({ ...step, anchor: undefined })),
  };
  structured.mockResolvedValue({
    cues: guidedPathScene.steps.map((step, value) => ({ anchor: step.anchor, value })),
  });
  const recorded = new Map<string, unknown>();
  const providerEffect: WorkflowProviderEffectExecutor = {
    run: async ({ key, operation, outputSchema }) => {
      if (!recorded.has(key)) recorded.set(key, await operation());
      return outputSchema.parse(recorded.get(key));
    },
  };
  const request = {
    ...input([{ kind: 'scene' as const, scene: unanchored }]),
    synchronizeAnimations: true,
    providerEffect,
  };
  request.block = { ...request.block, speech: guidedPathScene.narration ?? '' };
  const result = await prepareLessonPlaybackBlock(request);
  expect(result.prepared.scene).toMatchObject({
    type: 'guided-path',
    steps: guidedPathScene.steps,
  });
  expect(recorded.has('animation-cues')).toBe(true);
  await prepareLessonPlaybackBlock(request);
  expect(structured).toHaveBeenCalledOnce();
});

test('keeps a structural section animation linked to its recording with its own checkpoint', async () => {
  const sources = [
    {
      type: 'markdown' as const,
      markdown: `${guidedPathScene.narration}\n1. Confini: definire l’ambito.\n2. Interazioni: descrivere gli scambi.`,
    },
  ];
  sceneGeneration.mockResolvedValueOnce({
    kind: 'scene',
    scene: {
      ...guidedPathScene,
      steps: guidedPathScene.steps.map(step => ({ ...step, anchor: undefined })),
    },
  });
  sceneGeneration.mockResolvedValue({
    kind: 'scene',
    scene: { ...scene, type: 'concepts', conceptLayout: 'grid' },
  });
  structured.mockResolvedValue({
    cues: guidedPathScene.steps.map((step, value) => ({ anchor: step.anchor, value })),
  });
  const recorded = new Map<string, unknown>();
  const providerEffect: WorkflowProviderEffectExecutor = {
    run: async ({ key, operation, outputSchema }) => {
      if (!recorded.has(key)) recorded.set(key, await operation());
      return outputSchema.parse(recorded.get(key));
    },
  };
  const [introduction, list] = segmentLessonPlayback(sources);
  const listOffset = introduction.speech.length + 1;
  const request = {
    ...input(),
    block: {
      ...introduction,
      speech: `${introduction.speech}\n${list.speech}`,
      spans: [
        {
          sourceBlockIndex: 0,
          source: { start: 0, end: listOffset },
          speech: { start: 0, end: listOffset },
        },
        ...list.spans.map(span => ({
          ...span,
          speech: { start: span.speech.start + listOffset, end: span.speech.end + listOffset },
        })),
      ],
    },
    lesson: { title: 'Percorso', sources },
    synchronizeAnimations: true,
    providerEffect,
  };
  const prepared = await prepareLessonPlaybackVisuals(request);
  expect(prepared.sections?.[0].scene).toMatchObject({
    type: 'guided-path',
    steps: guidedPathScene.steps,
  });
  expect(recorded.has('visual-section:0:animation-cues')).toBe(true);
  await prepareLessonPlaybackVisuals(request);
  expect(structured).toHaveBeenCalledOnce();
});

test.each([
  guidedPathScene,
  proportionalScene,
])('retains prepared audio and automatic $type animation after malformed cues', async scene => {
  structured.mockResolvedValue({ cues: 'invalid' });
  const result = await prepareLessonPlaybackBlock({
    ...input([{ kind: 'scene', scene }]),
    synchronizeAnimations: true,
  });
  expect(result.audio).toEqual(preparedAudio);
  expect(result.prepared.scene).toMatchObject({ type: scene.type, autoplay: true });
  const prepared = result.prepared.scene;
  if (prepared?.type !== 'guided-path' && prepared?.type !== 'proportional')
    throw new Error('Expected animated scene');
  expect(playbackMode(prepared)).toBe('automatic');
  expect(structured).toHaveBeenCalledOnce();
  expect(audio).toHaveBeenCalledOnce();
});

test('replaying a checkpointed text-only scene preserves transient bank unavailability', async () => {
  const recorded = new Map<string, string>();
  const providerEffect: WorkflowProviderEffectExecutor = {
    run: async ({ key, outputSchema, operation }) => {
      const existing = recorded.get(key);
      if (existing) return outputSchema.parse(JSON.parse(existing));
      const result = outputSchema.parse(JSON.parse(JSON.stringify(await operation())));
      recorded.set(key, JSON.stringify(result));
      return result;
    },
  };
  let bankUnavailable = false;
  const resolveBankScene = vi.fn(async () => {
    bankUnavailable = true;
    return undefined;
  });
  sceneGeneration.mockResolvedValueOnce({ kind: 'text' });

  const firstUnavailable = vi.fn();
  await prepareLessonPlaybackVisuals(
    {
      ...input(),
      providerEffect,
      resolveBankScene,
      isBankUnavailable: () => bankUnavailable,
      onBankUnavailable: firstUnavailable,
    },
    true
  );
  expect(resolveBankScene).toHaveBeenCalledOnce();
  expect(firstUnavailable).toHaveBeenCalledOnce();

  // Simulate crash-resume: fresh attempt replays the checkpointed scene without re-calling resolveBankScene.
  bankUnavailable = false;
  const resumedUnavailable = vi.fn();
  await prepareLessonPlaybackVisuals(
    {
      ...input(),
      providerEffect,
      resolveBankScene,
      isBankUnavailable: () => bankUnavailable,
      onBankUnavailable: resumedUnavailable,
    },
    true
  );
  expect(resolveBankScene).toHaveBeenCalledOnce();
  expect(resumedUnavailable).toHaveBeenCalledOnce();
});
