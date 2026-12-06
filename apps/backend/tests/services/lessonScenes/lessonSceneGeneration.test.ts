import { readFileSync } from 'node:fs';
import { createCanvas } from '@napi-rs/canvas';
import { MAX_VISUAL_LESSON_CHARS } from '@shared/lesson/lessonGenerationPolicy';
import { buildDiagram, diagramViewports } from '@shared/lessonStudios/diagram';
import { whiteboardHasDeadStage } from '@shared/lessonStudios/whiteboardTiming';
import { segmentLessonPlayback } from '@shared/playback/lessonPlayback';
import {
  HistoricalLessonSceneSchemas,
  isLessonScene,
  isRetiredLessonScene,
  LessonSceneSchema,
  STACK_SCENE_MAX_STAGES_V29,
  STATIC_LESSON_SCENE_TYPES,
} from '@shared/playback/lessonScene';
import {
  automaticDuration,
  studioCueOffset,
  studioReaderCues,
} from '@shared/playback/lessonSceneAnimation';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const { chooseIconsMock, generateStructuredOutputMock } = vi.hoisted(() => ({
  chooseIconsMock: vi.fn(async ({ scene }) => scene),
  generateStructuredOutputMock: vi.fn(),
}));

vi.mock('../../../src/services/providers/structuredGeneration.js', () => ({
  generateStructuredOutput: generateStructuredOutputMock,
}));
vi.mock('../../../src/services/lessonScenes/lessonSceneIconChoice.js', () => ({
  chooseLessonSceneIcons: chooseIconsMock,
}));

import * as z from 'zod';
import {
  getGlobalModelConfig,
  resolveCodexServiceTierForSlot,
  resolveTextModelConfig,
} from '../../../src/config/modelConfig.js';
import { prepareLessonPlaybackVisuals } from '../../../src/services/lessonPlayback/prepareLessonPlaybackBlock.js';
import { generateLessonScene } from '../../../src/services/lessonScenes/lessonSceneGeneration.js';
import {
  checkStudioOperands,
  decodeStudioDraft,
  segmentStudioPhrases,
} from '../../../src/services/lessonScenes/lessonStudioSelection.js';
import { studioOperandSyntax } from '../../../src/services/lessonScenes/studioOperandGrounding.js';
import { CodexAppServerError } from '../../../src/services/providers/codexAppServer.js';
import { resolveLessonVisualModelConfig } from '../../../src/services/visuals/lessonVisualModelConfig.js';
import type { LessonPlaybackServices } from '../../../src/workflows/playback/lessonPlaybackWorkflow.js';
import { createProductionRegistry } from '../../../src/workflows/runtime/workflowRuntimeComposition.js';
import {
  runWorkflowStepClaim,
  type WorkflowStepRunnerStore,
} from '../../../src/workflows/runtime/workflowStepRunner.js';
import { currentWorkflowAiCallAttribution } from '../../../src/workflows/shared/modelExchanges.js';
import { indexWorkflowNodes } from '../../../src/workflows/shared/workflowNodeIndex.js';
import {
  guidedPathScene,
  proportionalScene as prototypeProportionalScene,
} from '../../helpers/animatedLessonScenes';
import {
  LAB_COMPOSITION_SCENE,
  LAB_COMPOSITION_SOURCE,
  LAB_QUICK_SCENES,
} from '../../helpers/lessonSceneLabExamples';
import workflowContracts from '../../workflows/fixtures/productionWorkflowContracts.json';

import { commonsVisionGold } from './commonsVisionGold';

const { durationMs: _prototypeDuration, ...proportionalScene } = prototypeProportionalScene;

const queries = { action: 'check', concept: 'relevance', object: 'magnifying glass' };
let productionRegistry: ReturnType<typeof createProductionRegistry> | undefined;
const DURABLE_SCENE_TEST_TIMEOUT_MS = 45_000;

function readProductionRegistry() {
  productionRegistry ??= createProductionRegistry();
  return productionRegistry;
}

beforeEach(() => {
  chooseIconsMock.mockClear();
  generateStructuredOutputMock.mockReset();
  vi.stubEnv('LESSON_STUDIOS_ENABLED', undefined);
  vi.stubEnv('LESSON_STUDIO_SELECTION_ENABLED', 'true');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const unplannedInput = (lessonMarkdown: string) => ({
  config: resolveLessonVisualModelConfig(getGlobalModelConfig()),
  lessonMarkdown,
  sectionDescription: '',
  sectionTitle: 'Fonti',
  signal: new AbortController().signal,
});

const sceneDraft = (source: string) => ({
  body: '',
  criteria: [],
  diagram: null,
  evidence: source,
  groups: [],
  intent: 'Mostrare le parti.',
  items: [
    { label: 'Fonte', detail: source, value: null, time: null, iconQueries: queries },
    { label: 'Riscontri', detail: '', value: null, time: null, iconQueries: queries },
  ],
  note: '',
  quote: '',
  relation: null,
  title: 'Fonti',
  type: 'concepts',
});

const studioNarration = 'Confrontiamo 4 e 3. I due valori si scambiano.';
const italianStudioInput = (narration: string) => ({
  ...unplannedInput(narration),
  studioNarration: narration,
  studioLanguage: 'Italiano',
  studioBeatPolicy: 'authored' as const,
});
const studioRequest = {
  ...italianStudioInput(studioNarration),
  allowedSceneTypes: ['algorithm', 'beforeafter', 'concepts'] as const,
};
const bubbleDraft = {
  type: 'algorithm',
  studio: 'array-algorithm',
  spec: {
    algorithm: 'bubble',
    input: [4, 3],
    callouts: [
      { at: 1, event: 'compare#1' },
      { at: 2, event: 'swap#1' },
    ],
  },
};

const studioFallbackDraft = {
  ...sceneDraft(studioNarration),
  type: 'beforeafter',
  items: [],
  groups: [
    { label: 'Prima', items: ['Quattro e tre'], iconQueries: [queries], verdict: 'none' },
    { label: 'Dopo', items: ['Tre e quattro'], iconQueries: [queries], verdict: 'none' },
  ],
};

const whiteboardSource =
  'Consegna. Ada prepara il modulo. Poi lo manda a Bruno. Il modulo arriva. Carla manda una copia a Bruno.';
const whiteboardInput = {
  ...italianStudioInput(whiteboardSource),
  studioBeatPolicy: 'engine' as const,
  allowedSceneTypes: ['concepts', 'geometry', 'formula-spotlight'] as const,
  allowedGeometryStudios: ['graph', 'image-annotate', 'diagram'] as const,
};
const whiteboardRoles = () =>
  generateStructuredOutputMock.mock.calls.map(([call]) => call.output.name);
const compactWhiteboard = () => ({
  route: 'diagram',
  spec: {
    kind: 'whiteboard',
    title: 'Trasmissione',
    entities: [
      { id: 'ada', label: 'Ada', anchor: 'Ada' },
      { id: 'bruno', label: 'Bruno', anchor: 'Bruno. Il modulo' },
      { id: 'carla', label: 'Carla', anchor: 'Carla' },
    ],
    relations: [
      { from: 'ada', to: 'bruno', kind: 'arrow', label: 'Modulo' },
      { from: 'carla', to: 'bruno', kind: 'arrow', label: 'Copia' },
    ],
  },
});

const compositeWhiteboardSource =
  'Officina. Ada lavora in Officina e Bruno in Archivio. Ada invia il modulo a Bruno.';
const compositeWhiteboard = () => ({
  route: 'diagram',
  spec: {
    kind: 'whiteboard',
    title: 'Trasmissione',
    entities: [
      { id: 'workshop', label: 'Officina', anchor: 'Officina. Ada' },
      { id: 'archive', label: 'Archivio', anchor: 'Archivio' },
      { id: 'ada', label: 'Ada', anchor: 'Ada lavora' },
      { id: 'bruno', label: 'Bruno', anchor: 'Bruno in' },
    ],
    relations: [
      { from: 'workshop', to: 'ada', kind: 'contains' },
      { from: 'archive', to: 'bruno', kind: 'contains' },
      { from: 'ada', to: 'bruno', kind: 'arrow' },
    ],
  },
});

test('uses the compact diagram route directly for a simple diagram', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  generateStructuredOutputMock.mockImplementation(async ({ output }) => {
    if (output.name === 'lesson_specialist_claim') return { studio: 'graph' };
    if (output.name === 'lesson_whiteboard_extraction') return compactWhiteboard();
    return { supported: true };
  });
  await expect(
    generateLessonScene({
      ...whiteboardInput,
      simpleDiagramsOnly: true,
    })
  ).resolves.toMatchObject({
    kind: 'scene',
    scene: { geometryStudio: { id: 'diagram', spec: { kind: 'whiteboard' } } },
  });
  expect(whiteboardRoles()).toEqual([
    'lesson_whiteboard_extraction',
    'lesson_whiteboard_source_review',
  ]);
});

test('routes a geometric drawing through the catalog in the hybrid engine', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage = 'Passaggio. Due pareti sfalsate lasciano una via a zig zag.';
  const drawing = {
    route: 'diagram',
    spec: {
      kind: 'drawing',
      title: 'Passaggio',
      world: [12, 6],
      parts: [
        { id: 'left', kind: 'segment', from: [4, 1], to: [4, 4] },
        { id: 'right', kind: 'segment', from: [8, 2], to: [8, 5] },
        {
          id: 'passage',
          kind: 'arrow',
          points: [
            [2, 5],
            [6, 3],
            [10, 1],
          ],
        },
      ],
      beats: [{ show: ['left', 'right', 'passage'] }],
    },
  };
  generateStructuredOutputMock.mockImplementation(async ({ output }) => {
    if (output.name === 'lesson_specialist_claim') return { studio: 'none', imageFit: false };
    if (output.name === 'lesson_whiteboard_source_review')
      return { supported: true, addsMeaning: true };
    if (output.name.startsWith('lesson_whiteboard_')) return drawing;
    return sceneDraft(passage);
  });
  await expect(
    generateLessonScene({
      ...whiteboardInput,
      requireWhiteboardValue: true,
      simpleDiagramsOnly: true,
      lessonMarkdown: passage,
      studioNarration: passage,
    })
  ).resolves.toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
});

test('repairs an unplaceable whiteboard fork and returns the catalog when it still cannot fit', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage = whiteboardSource;
  const board = compactWhiteboard();
  board.spec.entities[0].label = 'InternationalizationCompatibilityVerification';
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce(board)
    .mockResolvedValueOnce(board)
    .mockResolvedValue(sceneDraft(passage));

  await expect(
    generateLessonScene({ ...whiteboardInput, lessonMarkdown: passage, studioNarration: passage })
  ).resolves.toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(whiteboardRoles()).toEqual([
    'lesson_specialist_claim',
    'lesson_whiteboard_extraction',
    'lesson_whiteboard_repair',
    'lesson_scene',
  ]);
  expect(JSON.parse(generateStructuredOutputMock.mock.calls[2][0].prompt).feedback).toMatchObject({
    stage: 'geometry',
    reason: expect.stringContaining('overlap'),
  });
});

test('reveals whiteboard boxes at their first mention and shares the topic cue with the connector', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage =
    'Per capire questo caso, guardiamo una (partita a tessere) che porta al (confronto delle mosse) e alla scelta.';
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({
      route: 'diagram',
      spec: {
        kind: 'whiteboard',
        title: 'Valutare una partita',
        entities: [
          { id: 'moves', label: 'Confronto delle mosse', anchor: 'confronto delle mosse' },
          { id: 'game', label: 'Partita a tessere', anchor: 'partita a tessere' },
          { id: 'choice', label: 'Scelta', anchor: 'scelta' },
        ],
        relations: [
          { from: 'game', to: 'moves', kind: 'arrow' },
          { from: 'game', to: 'choice', kind: 'arrow' },
        ],
      },
    })
    .mockResolvedValueOnce({ supported: true })
    .mockResolvedValue(sceneDraft(passage));

  const result = await generateLessonScene({
    ...whiteboardInput,
    lessonMarkdown: passage,
    studioNarration: passage,
  });
  if (
    result?.kind !== 'scene' ||
    result.scene.type !== 'geometry' ||
    result.scene.geometryStudio.id !== 'diagram' ||
    result.scene.geometryStudio.spec.kind !== 'whiteboard'
  ) {
    throw new Error('Expected the narrated passage to keep its whiteboard');
  }
  expect(result.scene.geometryStudio.spec.beats.map(beat => beat.target)).toEqual([
    'game',
    'moves',
    'edge_0',
    'choice',
    'edge_1',
  ]);
  expect(result.scene.studioCues.map(cue => studioCueOffset(passage, cue))).toEqual([
    passage.indexOf('partita a tessere'),
    passage.indexOf('confronto delle mosse'),
    passage.indexOf('confronto delle mosse'),
    passage.indexOf('scelta'),
    passage.indexOf('scelta'),
  ]);
  const starts = studioReaderCues(result.scene);
  expect(starts[0]).toBeGreaterThan(0);
  expect(starts[0]).toBe(
    studioReaderCues({ ...result.scene, studioCues: [{ anchor: '(partita' }] })[0]
  );
  const diagram = buildDiagram(
    result.scene.geometryStudio.spec,
    diagramViewports.briefDesktop,
    starts,
    automaticDuration(result.scene)
  );
  diagram.seek((starts[0] - 1) / 1000, true);
  expect(diagram.surface.attrs['aria-label']).toBe('Valutare una partita');
  diagram.seek(starts[0] / 1000, true);
  expect(diagram.surface.attrs['aria-label']).toBe('Valutare una partita. Partita a tessere');
  diagram.seek(starts[1] / 1000, true);
  expect(diagram.surface.attrs['aria-label']).toContain(
    'Partita a tessere → Confronto delle mosse'
  );
});

test('attempts repair and uses the catalog when a whiteboard topic arrives too late', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage = `Prima di entrare nel dettaglio consideriamo come funziona in generale la consegna. ${whiteboardSource}`;
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce(compactWhiteboard())
    .mockResolvedValueOnce(compactWhiteboard())
    .mockResolvedValue(sceneDraft(passage));

  await expect(
    generateLessonScene({ ...whiteboardInput, lessonMarkdown: passage, studioNarration: passage })
  ).resolves.toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(whiteboardRoles()).toEqual([
    'lesson_specialist_claim',
    'lesson_whiteboard_extraction',
    'lesson_whiteboard_repair',
    'lesson_scene',
  ]);
  expect(JSON.parse(generateStructuredOutputMock.mock.calls[2][0].prompt).feedback).toMatchObject({
    stage: 'timing',
  });
});

test('keeps a generated whiteboard on both the estimated and recorded opening clocks', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage = `Prima vediamo insieme come avviene questa ${whiteboardSource}`;
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce(compactWhiteboard())
    .mockResolvedValueOnce({ supported: true });

  const result = await generateLessonScene({
    ...whiteboardInput,
    lessonMarkdown: passage,
    studioNarration: passage,
  });
  if (
    result?.kind !== 'scene' ||
    result.scene.type !== 'geometry' ||
    result.scene.geometryStudio.id !== 'diagram'
  ) {
    throw new Error('Expected a diagram studio');
  }
  const { scene } = result;
  const estimated = studioReaderCues(scene);
  // Pack 31, sample 10: seven words before the first reveal, with first speech at 30 ms.
  const recorded = [4215, 15740, 17095, 20080, 20080];
  expect(Math.abs(estimated[0] - (recorded[0] - 30))).toBeLessThan(500);
  expect(
    whiteboardHasDeadStage({
      spec: scene.geometryStudio.spec,
      cues: scene.studioCues,
      starts: estimated,
      durationMs: automaticDuration(scene),
    })
  ).toBe(false);
  expect(
    whiteboardHasDeadStage({
      spec: scene.geometryStudio.spec,
      cues: scene.studioCues,
      starts: recorded,
      durationMs: 39650,
    })
  ).toBe(false);
});

test.each([
  'Bruno',
  'ADA',
  'da prepara',
  'Ada pre',
  '— Ada',
])('repairs an ambiguous or inexact whiteboard quotation: %s', async anchor => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage = `${whiteboardSource.replace('Ada prepara', '— Ada prepara')} Bruno riceve il modulo.`;
  const bad = compactWhiteboard();
  const fixed = compactWhiteboard();
  bad.spec.entities[0].anchor = anchor;
  bad.spec.entities[1].anchor = 'Bruno. Il modulo';
  fixed.spec.entities[1].anchor = 'Bruno. Il modulo';
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce(bad)
    .mockResolvedValueOnce(fixed)
    .mockResolvedValueOnce({ supported: true });

  await expect(
    generateLessonScene({ ...whiteboardInput, lessonMarkdown: passage, studioNarration: passage })
  ).resolves.toMatchObject({
    kind: 'scene',
    scene: {
      studioCues: [
        { anchor: 'Ada' },
        { anchor: 'Bruno. Il modulo' },
        { anchor: 'Bruno. Il modulo' },
        { anchor: 'Carla' },
        { anchor: 'Carla' },
      ],
    },
  });
  expect(JSON.parse(generateStructuredOutputMock.mock.calls[2][0].prompt).feedback).toMatchObject({
    stage: 'timing',
    field: 'entities.0.anchor',
  });
});

test.each([
  { name: 'one link', relations: [['arrow', 'a', 'b']], board: 'list-or-comparison' },
  {
    name: 'two-way pair',
    relations: [
      ['arrow', 'a', 'b'],
      ['arrow', 'b', 'a'],
    ],
    board: 'list-or-comparison',
  },
  {
    name: 'path',
    relations: [
      ['arrow', 'a', 'b'],
      ['arrow', 'b', 'c'],
    ],
    board: 'list-or-comparison',
  },
  {
    name: 'path with a back-arrow',
    relations: [
      ['arrow', 'a', 'b'],
      ['arrow', 'b', 'a'],
      ['arrow', 'b', 'c'],
    ],
    board: 'list-or-comparison',
  },
  {
    name: 'path with nondirectional associations',
    relations: [
      ['association', 'a', 'b'],
      ['association', 'c', 'b'],
    ],
    board: 'list-or-comparison',
  },
  {
    name: 'disconnected pairs',
    relations: [
      ['arrow', 'a', 'b'],
      ['arrow', 'b', 'a'],
      ['arrow', 'c', 'd'],
    ],
    board: 'list-or-comparison',
  },
  { name: 'one nested item', relations: [['contains', 'a', 'b']], board: 'list-or-comparison' },
  {
    name: 'flat container of unrelated items',
    relations: [
      ['contains', 'a', 'b'],
      ['contains', 'a', 'c'],
    ],
    board: 'list-or-comparison',
  },
  {
    name: 'container linked outside while its members are unrelated',
    relations: [
      ['contains', 'a', 'b'],
      ['arrow', 'a', 'c'],
    ],
    board: 'review-reject',
  },
  {
    name: 'parent link repeated as an arrow',
    relations: [
      ['contains', 'a', 'b'],
      ['arrow', 'b', 'a'],
    ],
    board: 'list-or-comparison',
  },
  {
    name: 'parent link repeated alongside an external link',
    relations: [
      ['contains', 'a', 'b'],
      ['arrow', 'b', 'a'],
      ['arrow', 'c', 'a'],
    ],
    board: 'geometry-repair',
  },
  {
    name: 'independent flat containers',
    relations: [
      ['contains', 'a', 'b'],
      ['contains', 'c', 'd'],
    ],
    board: 'list-or-comparison',
  },
  {
    name: 'unary containment chain',
    relations: [
      ['contains', 'a', 'b'],
      ['contains', 'b', 'c'],
    ],
    board: 'list-or-comparison',
  },
  {
    name: 'convergence',
    relations: [
      ['arrow', 'a', 'b'],
      ['arrow', 'c', 'b'],
    ],
    board: 'existing-form',
  },
  {
    name: 'cycle',
    relations: [
      ['arrow', 'a', 'b'],
      ['arrow', 'b', 'c'],
      ['arrow', 'c', 'a'],
    ],
    board: 'existing-form',
  },
  {
    name: 'linked members of one container',
    relations: [
      ['contains', 'a', 'b'],
      ['contains', 'a', 'c'],
      ['association', 'b', 'c'],
    ],
    board: 'existing-form',
  },
  {
    name: 'member linked outside',
    relations: [
      ['contains', 'a', 'b'],
      ['arrow', 'b', 'c'],
    ],
    board: true,
  },
  {
    name: 'group-owned flow with a contained component',
    relations: [
      ['contains', 'a', 'b'],
      ['arrow', 'a', 'c'],
      ['arrow', 'a', 'd'],
    ],
    board: true,
  },
  {
    name: 'member linked across containment levels',
    relations: [
      ['contains', 'a', 'b'],
      ['contains', 'b', 'c'],
      ['arrow', 'c', 'a'],
    ],
    board: 'existing-form',
  },
  {
    name: 'nested groups with distinct members',
    relations: [
      ['contains', 'a', 'b'],
      ['contains', 'a', 'c'],
      ['contains', 'b', 'd'],
    ],
    board: 'existing-form',
  },
] as const)('routes $name through the published visual selector', async ({ relations, board }) => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const catalog = { ...orderedDraft(3), type: 'stack' };
  const proposal = {
    route: 'diagram',
    spec: {
      kind: 'whiteboard',
      title: 'Field equipment',
      entities: [
        { id: 'a', label: 'Kit', anchor: 'Kit' },
        { id: 'b', label: 'Case', anchor: 'Case' },
        { id: 'c', label: 'Cable', anchor: 'Cable' },
        { id: 'd', label: 'Lens', anchor: 'Lens' },
      ],
      relations: relations.map(([kind, from, to]) => ({ kind, from, to })),
    },
  };
  const onValidatedScene = vi.fn();
  generateStructuredOutputMock.mockImplementation(async ({ output }) => {
    switch (output.name) {
      case 'lesson_specialist_claim':
        return { studio: 'none' };
      case 'lesson_whiteboard_extraction':
      case 'lesson_whiteboard_repair':
        return proposal;
      case 'lesson_whiteboard_source_review':
        return { supported: true, addsMeaning: board !== 'review-reject' };
      case 'lesson_scene':
        return catalog;
      default:
        throw new Error(`Unexpected visual request ${output.name}`);
    }
  });

  const input = {
    ...whiteboardInput,
    lessonMarkdown: `Kit, Case, Cable and Lens. ${catalog.evidence}`,
    studioNarration: 'Kit, Case, Cable and Lens.',
    allowedSceneTypes: ['concepts', 'geometry', 'stack'] as const,
    requireWhiteboardValue: true,
    stackStageLimit: STACK_SCENE_MAX_STAGES_V29,
    onValidatedScene,
  };
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  const { outcome, diagnostics } = await generateLessonScene(input)
    .then(outcome => ({ outcome, diagnostics: [...log.mock.calls] }))
    .finally(() => log.mockRestore());
  expect(outcome).toMatchObject({
    kind: 'scene',
    scene:
      board === true
        ? { geometryStudio: { id: 'diagram', spec: { kind: 'whiteboard' } } }
        : { type: 'stack', items: catalog.items.map(({ label, detail }) => ({ label, detail })) },
  });
  if (outcome.kind !== 'scene') throw new Error('Expected a published visual');
  expect(onValidatedScene).toHaveBeenCalledExactlyOnceWith(outcome.scene);
  expect(whiteboardRoles()).toEqual([
    'lesson_specialist_claim',
    'lesson_whiteboard_extraction',
    ...(board === 'geometry-repair' ? ['lesson_whiteboard_repair'] : []),
    ...(board === true || board === 'review-reject' ? ['lesson_whiteboard_source_review'] : []),
    ...(board !== true ? ['lesson_scene'] : []),
  ]);
  if (board === 'geometry-repair') {
    expect(diagnostics).toContainEqual([
      '[lesson-studio] diagram rejected',
      expect.objectContaining({ stage: 'geometry', request: 'lesson_whiteboard_extraction' }),
    ]);
  }
  if (board !== true) {
    expect(diagnostics).toContainEqual([
      '[lesson-studio] diagram other',
      {
        decisionId: expect.any(String),
        reason:
          board === 'review-reject'
            ? 'no-visual-value'
            : board === 'geometry-repair'
              ? 'attempts-exhausted'
              : board,
        route: 'catalog',
      },
    ]);
  }
});

test('reveals a contained item before its container when it is mentioned first', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage = 'Tools. The Case sits inside the Kit. The Cable inside it connects to the Case.';
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({
      route: 'diagram',
      spec: {
        kind: 'whiteboard',
        title: 'Tools',
        entities: [
          { id: 'kit', label: 'Kit', anchor: 'Kit' },
          { id: 'case', label: 'Case', anchor: 'Case sits' },
          { id: 'cable', label: 'Cable', anchor: 'Cable' },
        ],
        relations: [
          { kind: 'contains', from: 'kit', to: 'case' },
          { kind: 'contains', from: 'kit', to: 'cable' },
          { kind: 'association', from: 'case', to: 'cable' },
        ],
      },
    })
    .mockResolvedValueOnce({ supported: true })
    .mockResolvedValue(sceneDraft(passage));

  const result = await generateLessonScene({
    ...whiteboardInput,
    lessonMarkdown: passage,
    studioNarration: passage,
  });
  if (
    result?.kind !== 'scene' ||
    result.scene.type !== 'geometry' ||
    result.scene.geometryStudio.id !== 'diagram'
  ) {
    throw new Error('Expected the narrated passage to keep its whiteboard');
  }
  const starts = studioReaderCues(result.scene);
  const diagram = buildDiagram(
    result.scene.geometryStudio.spec,
    diagramViewports.briefDesktop,
    starts,
    automaticDuration(result.scene)
  );
  diagram.seek(starts[0] / 1000, true);
  expect(diagram.surface.attrs['aria-label']).toBe('Tools. Case');
  diagram.seek(starts[1] / 1000, true);
  expect(diagram.surface.attrs['aria-label']).toContain('Kit: Case');
  expect(whiteboardRoles().at(-1)).toBe('lesson_whiteboard_source_review');
});

test('keeps a specialised passage out of the whiteboard even when its engine is disabled', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage = 'La densità è f(x) = 3/4 sul tratto da −1 a 1.';
  generateStructuredOutputMock.mockResolvedValueOnce({ studio: 'function-plot' });
  generateStructuredOutputMock.mockResolvedValueOnce(sceneDraft(passage));
  await generateLessonScene({
    ...whiteboardInput,
    lessonMarkdown: passage,
    studioNarration: passage,
  });
  expect(whiteboardRoles()).toEqual(['lesson_specialist_claim', 'lesson_scene']);
});

test('links a catalog timeout to the specialist claim when only the diagram studio is enabled', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const timeout = new DOMException('The operation timed out.', 'TimeoutError');
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'function-plot' })
    .mockRejectedValueOnce(timeout);
  try {
    await expect(generateLessonScene(whiteboardInput)).rejects.toBe(timeout);
    const claim = log.mock.calls.find(
      ([event]) => event === '[lesson-studio] diagram specialist claim'
    );
    expect(claim?.[1].decisionId).toBeTypeOf('string');
    expect(log).toHaveBeenCalledWith(
      '[lesson-studio] catalog request timed out',
      expect.objectContaining({ decisionId: claim?.[1].decisionId, role: 'catalog-fallback' })
    );
  } finally {
    log.mockRestore();
  }
});

test('sends a straight path drawn as a segment to source review', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage = 'Percorso. Un corridoio diritto collega le due stanze.';
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({
      route: 'diagram',
      spec: {
        kind: 'drawing',
        title: 'Percorso',
        world: [12, 6],
        parts: [{ id: 'corridor', kind: 'segment', from: [3, 3], to: [9, 3] }],
        beats: [{ show: ['corridor'] }],
      },
    })
    .mockResolvedValueOnce({ supported: true });

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: passage,
      studioNarration: passage,
    })
  ).resolves.toMatchObject({ kind: 'scene', scene: { geometryStudio: { id: 'diagram' } } });
  expect(whiteboardRoles().at(-1)).toBe('lesson_whiteboard_source_review');
});

test.each([
  {
    name: 'fork',
    destinations: [
      { from: 'ada', to: 'bruno', evidence: 'manda il modulo a Bruno' },
      { from: 'ada', to: 'carla', evidence: 'invia una copia a Carla' },
    ],
    passage: 'Ada manda il modulo a Bruno. Poi invia una copia a Carla.',
  },
  {
    name: 'convergence',
    destinations: [
      { from: 'ada', to: 'bruno', evidence: 'manda il modulo a Bruno' },
      { from: 'carla', to: 'bruno', evidence: 'manda una copia a Bruno' },
    ],
    passage: 'Ada manda il modulo a Bruno. Carla manda una copia a Bruno.',
  },
])('uses the catalog flowchart for a simple $name', async ({ destinations, passage }) => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const { spec } = compactWhiteboard();
  const nodes = spec.entities.map(({ id, label }) => ({ id, label, kind: 'step' }));
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({
      route: 'diagram',
      spec: {
        ...spec,
        entities: spec.entities.map(entity => ({ ...entity, anchor: entity.label })),
        relations: destinations.map(({ from, to }) => ({ kind: 'arrow', from, to })),
      },
    })
    .mockResolvedValueOnce({
      ...sceneDraft(passage),
      type: 'flowchart',
      items: [],
      diagram: {
        nodes,
        edges: destinations.map(edge => ({ ...edge, kind: 'call', label: '' })),
      },
    });

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: passage,
      studioNarration: passage,
      requireWhiteboardValue: true,
      allowedSceneTypes: ['concepts', 'flowchart', 'geometry'],
    })
  ).resolves.toMatchObject({ kind: 'scene', scene: { type: 'flowchart', diagram: { nodes } } });
  expect(whiteboardRoles()).toEqual([
    'lesson_specialist_claim',
    'lesson_whiteboard_extraction',
    'lesson_scene',
  ]);
});

test('offers ordered cards and allows narration for a plain whiteboard chain', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage = 'Ada prepara il modulo. Bruno lo controlla. Carla lo archivia.';
  const draft = compactWhiteboard();
  draft.spec.entities = draft.spec.entities.map(entity => ({ ...entity, anchor: entity.label }));
  draft.spec.relations = [
    { from: 'ada', to: 'bruno', kind: 'arrow', label: 'Controllo' },
    { from: 'bruno', to: 'carla', kind: 'arrow', label: 'Archiviazione' },
  ];
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce({ ...sceneDraft(passage), type: 'text', items: [] });

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: passage,
      studioNarration: passage,
      allowTextFallback: true,
      requireWhiteboardValue: true,
      allowedSceneTypes: ['concepts', 'flowchart', 'geometry', 'stack'],
      stackStageLimit: STACK_SCENE_MAX_STAGES_V29,
    })
  ).resolves.toEqual({ kind: 'text' });
  expect(whiteboardRoles().at(-1)).toBe('lesson_scene');
  expect(generateStructuredOutputMock.mock.lastCall?.[0].system).toContain(
    'For a plain sequence in that range, choose stack'
  );
});

test.each([
  false,
  true,
])('requires a visual for a catalog handoff (after value review: %s)', async afterReview => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  generateStructuredOutputMock.mockResolvedValueOnce({ studio: 'none', imageFit: false });
  if (afterReview) {
    generateStructuredOutputMock
      .mockResolvedValueOnce(compositeWhiteboard())
      .mockResolvedValueOnce({ supported: true, addsMeaning: false });
  } else {
    generateStructuredOutputMock.mockResolvedValueOnce({ route: 'other', reason: 'existing-form' });
  }
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...sceneDraft(compositeWhiteboardSource),
    type: 'text',
    items: [],
  });

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: compositeWhiteboardSource,
      studioNarration: compositeWhiteboardSource,
      allowTextFallback: true,
      requireWhiteboardValue: true,
      allowedSceneTypes: ['concepts', 'flowchart', 'geometry'],
    })
  ).resolves.toMatchObject({ kind: 'invalid' });
});

test.each([
  {
    names: ['Guardia deposito', 'Controllo qualità', 'Distribuzione', 'Spedizioni'],
    keepsBoard: true,
  },
  {
    names: [
      'W'.repeat(48),
      'Addetta al controllo qualità',
      'Responsabile della distribuzione',
      'Supervisore delle spedizioni',
    ],
    keepsBoard: false,
  },
])('publishes a larger whiteboard only if the wide reader can show it ($keepsBoard)', async ({
  names,
  keepsBoard,
}) => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const [first, second, third, fourth] = names;
  const passage = `Officina e Archivio collaborano. Le postazioni sono ${names.join(', ')}. ${first} invia un modulo a ${second} e ${third} invia una copia a ${fourth}.`;
  const members = names.map((label, index) => ({
    id: `desk-${index}`,
    label,
    anchor: index === names.length - 1 ? `${label}. ${first}` : `${label},`,
  }));
  const draft = {
    route: 'diagram',
    spec: {
      kind: 'whiteboard',
      title: 'Trasmissione',
      entities: [
        { id: 'workshop', label: 'Officina', anchor: 'Officina' },
        { id: 'archive', label: 'Archivio', anchor: 'Archivio' },
        ...members,
      ],
      relations: [
        ...members.map(({ id }, index) => ({
          from: index % 2 === 0 ? 'workshop' : 'archive',
          to: id,
          kind: 'contains',
        })),
        { from: 'desk-0', to: 'desk-1', kind: 'arrow' },
        { from: 'desk-2', to: 'desk-3', kind: 'arrow' },
      ],
    },
  };
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce(
      keepsBoard
        ? { supported: true, addsMeaning: true }
        : { route: 'other', reason: 'unsupported' }
    )
    .mockResolvedValueOnce(sceneDraft(passage));

  const result = await generateLessonScene({
    ...whiteboardInput,
    lessonMarkdown: passage,
    studioNarration: passage,
    requireWhiteboardValue: true,
  });

  if (keepsBoard) {
    expect(result).toMatchObject({
      kind: 'scene',
      scene: {
        geometryStudio: {
          id: 'diagram',
          spec: {
            kind: 'whiteboard',
            nodes: expect.arrayContaining(members.map(({ id }) => expect.objectContaining({ id }))),
          },
        },
      },
    });
    if (
      result.kind !== 'scene' ||
      result.scene.type !== 'geometry' ||
      result.scene.geometryStudio.id !== 'diagram'
    )
      throw new Error('Expected the composite whiteboard');
    const { spec } = result.scene.geometryStudio;
    const cues = studioReaderCues(result.scene);
    expect(buildDiagram(spec, diagramViewports.desktop, cues).checks).toEqual([]);
    expect(buildDiagram(spec, diagramViewports.compactPhoneInline, cues).checks).toContain(
      'camera-framing'
    );
    expect(whiteboardRoles().at(-1)).toBe('lesson_whiteboard_source_review');
  } else {
    expect(result).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
    expect(JSON.parse(generateStructuredOutputMock.mock.calls[2][0].prompt).feedback).toMatchObject(
      { stage: 'geometry', field: expect.stringMatching(/^desktop/u) }
    );
    expect(whiteboardRoles().slice(1)).toEqual([
      'lesson_whiteboard_extraction',
      'lesson_whiteboard_repair',
      'lesson_scene',
    ]);
  }
}, 30_000);

test('keeps the cluster view and the process migration in one readable diagram', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage =
    "Un cluster MOSIX appare come una sola macchina per l'applicazione. Il processo parte dal nodo di origine e può migrare su un altro nodo.";
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({
      route: 'diagram',
      identifiers: ['MOSIX'],
      spec: {
        kind: 'whiteboard',
        title: 'Migrazione MOSIX',
        entities: [
          { id: 'cluster', label: 'Cluster', anchor: 'Un cluster MOSIX' },
          { id: 'origin', label: 'Nodo A', anchor: 'nodo di origine' },
          { id: 'destination', label: 'Nodo B', anchor: 'un altro nodo' },
          { id: 'view', label: 'Una macchina', anchor: 'una sola macchina' },
        ],
        relations: [
          { from: 'cluster', to: 'origin', kind: 'contains' },
          { from: 'cluster', to: 'destination', kind: 'contains' },
          { from: 'origin', to: 'destination', kind: 'arrow', label: 'Migra' },
          { from: 'cluster', to: 'view', kind: 'association', label: 'Vista app' },
        ],
      },
    })
    .mockResolvedValueOnce({ supported: true, addsMeaning: true });

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: passage,
      studioNarration: passage,
      requireWhiteboardValue: true,
    })
  ).resolves.toMatchObject({
    kind: 'scene',
    scene: {
      geometryStudio: {
        id: 'diagram',
        spec: {
          nodes: expect.arrayContaining([
            expect.objectContaining({ id: 'origin', parent: 'cluster' }),
            expect.objectContaining({ id: 'destination', parent: 'cluster' }),
          ]),
          links: [
            expect.objectContaining({ from: 'origin', to: 'destination', arrow: true }),
            expect.objectContaining({ from: 'cluster', to: 'view', arrow: false }),
          ],
        },
      },
    },
  });
});

test('keeps narration when a whiteboard handoff has no available visual form', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({ route: 'other', reason: 'existing-form' })
    .mockResolvedValueOnce({ ...sceneDraft(whiteboardSource), type: 'text', items: [] });

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      allowTextFallback: true,
      requireWhiteboardValue: true,
      allowedSceneTypes: ['geometry'],
    })
  ).resolves.toEqual({ kind: 'text' });
});

test('keeps a meaningful spatial plan on the whiteboard even without group links', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage = 'Passaggio. Due pareti sfalsate lasciano una via a zig zag.';
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({
      route: 'diagram',
      spec: {
        kind: 'drawing',
        title: 'Passaggio',
        world: [12, 6],
        parts: [
          { id: 'left', kind: 'segment', from: [4, 1], to: [4, 4] },
          { id: 'right', kind: 'segment', from: [8, 2], to: [8, 5] },
          {
            id: 'passage',
            kind: 'arrow',
            points: [
              [2, 5],
              [6, 3],
              [10, 1],
            ],
          },
        ],
        beats: [{ show: ['left', 'right', 'passage'] }],
      },
    })
    .mockResolvedValueOnce({ supported: true, addsMeaning: true });

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: passage,
      studioNarration: passage,
      requireWhiteboardValue: true,
    })
  ).resolves.toMatchObject({
    kind: 'scene',
    scene: { geometryStudio: { id: 'diagram', spec: { kind: 'drawing' } } },
  });
  expect(whiteboardRoles().at(-1)).toBe('lesson_whiteboard_source_review');
});

test.each([
  {
    arrangement: 'a shared container',
    passage: 'Scatola. La scatola contiene due scomparti interni.',
    parts: [
      { id: 'container', kind: 'rect', from: [1, 1], to: [11, 5] },
      { id: 'left', kind: 'rect', from: [2, 2], to: [4, 4] },
      { id: 'right', kind: 'rect', from: [7, 2], to: [9, 4] },
    ],
  },
  {
    arrangement: 'independent containers',
    passage: 'Scatole. La scatola sinistra contiene un libro. Quella destra contiene una chiave.',
    parts: [
      { id: 'container', kind: 'rect', from: [1, 1], to: [5, 5] },
      { id: 'left', kind: 'rect', from: [2, 2], to: [4, 4] },
      { id: 'other', kind: 'rect', from: [7, 1], to: [11, 5] },
      { id: 'right', kind: 'rect', from: [8, 2], to: [10, 4] },
    ],
  },
  {
    arrangement: 'a circle containing two points',
    passage: 'Il cerchio contiene due punti.',
    parts: [
      { id: 'circle', kind: 'circle', at: [6, 3], rx: 2 },
      { id: 'left', kind: 'point', at: [5, 3] },
      { id: 'right', kind: 'point', at: [7, 3] },
    ],
  },
])('sends drawn containment with $arrangement to source review', async ({ passage, parts }) => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({
      route: 'diagram',
      spec: {
        kind: 'drawing',
        title: passage,
        world: [12, 6],
        parts,
        beats: [{ show: parts.map(part => part.id) }],
      },
    })
    .mockResolvedValueOnce({ supported: true })
    .mockResolvedValue(sceneDraft(passage));

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: passage,
      studioNarration: passage,
    })
  ).resolves.toMatchObject({ kind: 'scene', scene: { geometryStudio: { id: 'diagram' } } });
  expect(whiteboardRoles().at(-1)).toBe('lesson_whiteboard_source_review');
});

test('offers an enabled specialist before Commons when both are eligible', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'images,graph,diagram');
  const stageStudioImage = vi.fn(async () => undefined);
  generateStructuredOutputMock.mockResolvedValueOnce({ studio: 'graph' });
  generateStructuredOutputMock.mockResolvedValue(sceneDraft(whiteboardSource));
  await generateLessonScene({ ...whiteboardInput, stageStudioImage });
  expect(whiteboardRoles()).toEqual(['lesson_specialist_claim', 'lesson_studio_selection']);
  expect(stageStudioImage).not.toHaveBeenCalled();
});

test('lets the graph planner claim an explicitly rooted path before asking for a diagram', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'images,graph,diagram');
  const passage =
    'Cammino: sequenza di nodi <n0, n1, …, nk> dove il nodo ni è padre del nodo ni+1, per 0 ≤ i < k. Il livello della radice è 0.';
  const stageStudioImage = vi.fn(async () => undefined);
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'graph', imageFit: false })
    .mockResolvedValue(sceneDraft(passage));

  await generateLessonScene({
    ...whiteboardInput,
    lessonMarkdown: passage,
    studioNarration: passage,
    stageStudioImage,
  });

  expect(whiteboardRoles()).toEqual(['lesson_specialist_claim', 'lesson_studio_selection']);
  expect(JSON.parse(generateStructuredOutputMock.mock.calls[0][0].prompt).rootedPathCandidate).toBe(
    true
  );
  expect(stageStudioImage).not.toHaveBeenCalled();
});

test('reads the correction to a quoted rooted path before reserving the graph studio', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'images,graph,diagram');
  const passage = [
    'Esaminiamo un esempio di definizione errata.',
    'Cammino: sequenza di nodi <n0, n1, …, nk> dove il nodo ni è padre del nodo ni+1, per 0 ≤ i < k.',
    'Si dice anche che il livello della radice è 0.',
    'Questa definizione non si applica: la sequenza descritta qui non rappresenta un albero.',
  ].join('\n');
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({ route: 'other', reason: 'unsupported' })
    .mockResolvedValue(sceneDraft(passage));

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: passage,
      studioNarration: passage,
    })
  ).resolves.toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(whiteboardRoles()).toEqual([
    'lesson_specialist_claim',
    'lesson_whiteboard_extraction',
    'lesson_studio_selection',
  ]);
  expect(JSON.parse(generateStructuredOutputMock.mock.calls[0][0].prompt).section).toBe(passage);
});

test('uses a shared prefix when the first sentence exceeds the selection cap', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const firstWords = 'Ada trasferisce 37 euro a Bruno, Carla gli manda una copia, ';
  const filler = 'a condizione che la richiesta sia valida, ';
  const passage = firstWords + filler.repeat(Math.ceil(MAX_VISUAL_LESSON_CHARS / filler.length));
  const draft = compactWhiteboard();
  draft.spec.relations[0].label = '37 euro';
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce({ supported: true });

  await expect(
    generateLessonScene({ ...whiteboardInput, lessonMarkdown: passage })
  ).resolves.toMatchObject({
    kind: 'scene',
    scene: { geometryStudio: { id: 'diagram' } },
  });
  const [claim, extraction, review] = generateStructuredOutputMock.mock.calls.map(
    ([call]) => JSON.parse(call.prompt).section
  );
  expect(claim).toMatch(/^Ada trasferisce 37 euro a Bruno,/u);
  expect(claim.length).toBeGreaterThan(MAX_VISUAL_LESSON_CHARS - filler.length);
  expect(claim.length).toBeLessThanOrEqual(MAX_VISUAL_LESSON_CHARS);
  expect(extraction).toBe(claim);
  expect(review).toBe(claim);
});

test('only offers the whiteboard when both the workflow and the opt-in enable it', async () => {
  for (const [enabled, allowedGeometryStudios] of [
    ['images,graph', ['graph', 'image-annotate', 'diagram']],
    ['diagram', ['graph']],
  ] as const) {
    vi.stubEnv('LESSON_STUDIOS_ENABLED', enabled);
    generateStructuredOutputMock.mockReset();
    generateStructuredOutputMock.mockResolvedValue(sceneDraft(whiteboardSource));
    await generateLessonScene({ ...whiteboardInput, allowedGeometryStudios });
    expect(whiteboardRoles()).not.toContain('lesson_specialist_claim');
  }
});

test.each([
  false,
  true,
])('renders a paraphrase with code-owned cues (value review: %s)', async requireWhiteboardValue => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'images,graph,diagram');
  const passage = requireWhiteboardValue ? compositeWhiteboardSource : whiteboardSource;
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none' })
    .mockResolvedValueOnce(requireWhiteboardValue ? compositeWhiteboard() : compactWhiteboard())
    .mockResolvedValueOnce(
      requireWhiteboardValue ? { supported: true, addsMeaning: true } : { supported: true }
    );
  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: passage,
      studioNarration: passage,
      requireWhiteboardValue,
    })
  ).resolves.toMatchObject({
    kind: 'scene',
    scene: { title: 'Trasmissione', geometryStudio: { id: 'diagram' } },
  });
  expect(whiteboardRoles()).toEqual([
    'lesson_specialist_claim',
    'lesson_whiteboard_extraction',
    'lesson_whiteboard_source_review',
  ]);
});

test('falls back when the semantic diagram review contradicts the shown relation', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none' })
    .mockResolvedValueOnce(compactWhiteboard())
    .mockResolvedValueOnce({ supported: false })
    .mockResolvedValueOnce({ route: 'other', reason: 'unsupported' })
    .mockResolvedValueOnce(sceneDraft(whiteboardSource));
  await expect(generateLessonScene(whiteboardInput)).resolves.toMatchObject({
    kind: 'scene',
    scene: { type: 'concepts' },
  });
  expect(whiteboardRoles().at(-1)).toBe('lesson_scene');
});

test('lets a factual but redundant diagram go to the catalog without spending a repair', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'graph,diagram');
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce(compositeWhiteboard())
    .mockResolvedValueOnce({ supported: true, addsMeaning: false })
    .mockResolvedValue(sceneDraft(compositeWhiteboardSource));

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: compositeWhiteboardSource,
      studioNarration: compositeWhiteboardSource,
      requireWhiteboardValue: true,
    })
  ).resolves.toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(whiteboardRoles()).toEqual([
    'lesson_specialist_claim',
    'lesson_whiteboard_extraction',
    'lesson_whiteboard_source_review',
    'lesson_scene',
  ]);
  const [specialistRequest] = generateStructuredOutputMock.mock.calls[0];
  const [catalogRequest] = generateStructuredOutputMock.mock.calls[3];
  expect(catalogRequest.model).toEqual(specialistRequest.model);
});

test('keeps the narration when there is nothing to sketch and text alone is allowed', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({ route: 'other', reason: 'no-visual-value' })
    .mockResolvedValue(sceneDraft(whiteboardSource));

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      allowTextFallback: true,
      requireWhiteboardValue: true,
    })
  ).resolves.toEqual({ kind: 'text' });
  expect(whiteboardRoles()).toEqual(['lesson_specialist_claim', 'lesson_whiteboard_extraction']);
});

test.each([
  {
    timeout: new DOMException('The operation timed out.', 'TimeoutError'),
    cause: 'transport',
    reason: 'unsupported',
  },
  {
    timeout: new CodexAppServerError('Turn start timed out.', 'timeout'),
    cause: 'codex',
    reason: 'unsupported',
  },
  {
    timeout: new DOMException('The operation timed out.', 'TimeoutError'),
    cause: 'transport',
    reason: 'existing-form',
  },
])('prepares narration without a source-text card after a $cause catalog timeout ($reason)', async ({
  timeout,
  cause,
  reason,
}) => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const narration = '! Memory access. Ø Two instructions share the same memory.';
  let catalogDecisionId: string | undefined;
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockImplementationOnce(async () => {
      vi.advanceTimersByTime(9_000);
      return { route: 'other', reason };
    })
    .mockImplementationOnce(async () => {
      catalogDecisionId = currentWorkflowAiCallAttribution()?.decisionId;
      vi.advanceTimersByTime(300_000);
      throw timeout;
    })
    .mockResolvedValue({ plans: [{ chunk: 0, events: [], reason: 'Static' }] });

  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['performance'] });
  try {
    const prepared = await prepareQuantitativePlayback(narration, {
      allowedGeometryStudios: whiteboardInput.allowedGeometryStudios,
      allowedSceneTypes: whiteboardInput.allowedSceneTypes,
      studioLanguage: 'English',
      requireWhiteboardValue: true,
    });
    expect(prepared.scene).toBeUndefined();
    expect(prepared.textOnlyRanges).toEqual(
      reason === 'unsupported' ? [{ start: 0, end: narration.length }] : undefined
    );
    expect(whiteboardRoles()).toEqual([
      'lesson_specialist_claim',
      'lesson_whiteboard_extraction',
      'lesson_scene',
    ]);
    expect(catalogDecisionId).toBeTypeOf('string');
    expect(log).toHaveBeenCalledWith('[lesson-studio] catalog request timed out', {
      decisionId: catalogDecisionId,
      role: 'catalog-fallback',
      cause,
      durationMs: 300_000,
    });
  } finally {
    vi.useRealTimers();
    log.mockRestore();
  }
});

test('returns an invalid draft for correction when the whiteboard hands off to the catalog', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const onValidatedScene = vi.fn();
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({ route: 'other', reason: 'unsupported' })
    .mockResolvedValueOnce({});

  await expect(
    generateLessonScene({ ...whiteboardInput, requireWhiteboardValue: true, onValidatedScene })
  ).resolves.toMatchObject({ kind: 'invalid' });
  expect(onValidatedScene).not.toHaveBeenCalled();
});

test.each([
  false,
  true,
])('offers the catalog when the board cannot represent the passage (after a draft: %s)', async afterDraft => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  generateStructuredOutputMock.mockResolvedValueOnce({ studio: 'none', imageFit: false });
  if (afterDraft) {
    generateStructuredOutputMock
      .mockResolvedValueOnce(compositeWhiteboard())
      .mockResolvedValueOnce({ supported: false, addsMeaning: true });
  }
  generateStructuredOutputMock
    .mockResolvedValueOnce({ route: 'other', reason: 'unsupported' })
    .mockResolvedValueOnce(sceneDraft(compositeWhiteboardSource));

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: compositeWhiteboardSource,
      studioNarration: compositeWhiteboardSource,
      allowTextFallback: true,
      requireWhiteboardValue: true,
    })
  ).resolves.toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
});

test.each([
  '37 euro',
  '192.168.10.5',
])('rejects an invented displayed value before semantic review: %s', async label => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const draft = compactWhiteboard();
  draft.spec.relations[0].label = label;
  const passage = `${whiteboardSource} L'importo è di 370 euro e l'indirizzo è 192.168.10.50.`;
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none' })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce({ route: 'other', reason: 'unsupported' })
    .mockResolvedValueOnce(sceneDraft(passage));
  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: passage,
      studioNarration: passage,
    })
  ).resolves.toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(whiteboardRoles()).toEqual([
    'lesson_specialist_claim',
    'lesson_whiteboard_extraction',
    'lesson_whiteboard_repair',
    'lesson_scene',
  ]);
});

test('leaves disconnected labels with the catalog', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const draft = compactWhiteboard();
  draft.spec.relations = [];
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none' })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce({ route: 'other', reason: 'unsupported' })
    .mockResolvedValueOnce(sceneDraft(whiteboardSource));
  await expect(generateLessonScene(whiteboardInput)).resolves.toMatchObject({
    kind: 'scene',
    scene: { type: 'concepts' },
  });
  expect(whiteboardRoles()).not.toContain('lesson_whiteboard_source_review');
});

test('uses one normalised source for the prompt and a valid quantitative claim', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage = whiteboardSource + '\r\nAda trasferisce 37\u00a0euro a Bruno.';
  const proposal = compactWhiteboard();
  proposal.spec.relations[0].label = '37 euro';
  proposal.spec.entities[0].anchor = 'Ada prepara';
  proposal.spec.entities[1].anchor = 'Bruno. Il modulo';
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none' })
    .mockResolvedValueOnce(proposal)
    .mockResolvedValueOnce({ supported: true });

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: passage,
      studioNarration: passage,
    })
  ).resolves.toMatchObject({ kind: 'scene', scene: { geometryStudio: { id: 'diagram' } } });

  const extraction = generateStructuredOutputMock.mock.calls[1][0];
  const confirmation = generateStructuredOutputMock.mock.calls[2][0];
  expect(JSON.parse(extraction.prompt).section).toBe(
    whiteboardSource + '\nAda trasferisce 37 euro a Bruno.'
  );
  expect(JSON.parse(confirmation.prompt).section).toBe(JSON.parse(extraction.prompt).section);
  expect(extraction.slot).toBe('scene');
  expect(confirmation.model).toBeDefined();
});

test('stages a grounded repair and attributes its model call to the same decision', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage = whiteboardSource + ' Ada trasferisce 37 euro a Bruno.';
  const first = compactWhiteboard();
  first.spec.relations[0].label = '99 euro';
  const repaired = compactWhiteboard();
  repaired.spec.relations[0].label = '37 euro';
  repaired.spec.entities[0].anchor = 'Ada prepara';
  repaired.spec.entities[1].anchor = 'Bruno. Il modulo';
  const onValidatedScene = vi.fn();
  const attributions: ReturnType<typeof currentWorkflowAiCallAttribution>[] = [];
  const replies = [{ studio: 'none' }, first, repaired, { supported: true }];
  generateStructuredOutputMock.mockImplementation(async () => {
    attributions.push(currentWorkflowAiCallAttribution());
    return replies.shift();
  });

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: passage,
      studioNarration: passage,
      onValidatedScene,
    })
  ).resolves.toMatchObject({
    kind: 'scene',
    scene: {
      geometryStudio: {
        id: 'diagram',
        spec: { links: [{ label: '37 euro' }, { label: 'Copia' }] },
      },
    },
  });
  expect(whiteboardRoles()).toEqual([
    'lesson_specialist_claim',
    'lesson_whiteboard_extraction',
    'lesson_whiteboard_repair',
    'lesson_whiteboard_source_review',
  ]);
  expect(attributions.map(call => call?.role)).toEqual([
    'studio-selection',
    'studio-selection',
    'studio-repair',
    'studio-selection',
  ]);
  expect(attributions[0]?.decisionId).toEqual(expect.any(String));
  expect(new Set(attributions.map(call => call?.decisionId)).size).toBe(1);
  expect(JSON.parse(generateStructuredOutputMock.mock.calls[2][0].prompt).feedback).toMatchObject({
    stage: 'value',
    field: 'relations.0.label',
    value: '99',
  });
  expect(onValidatedScene).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ geometryStudio: expect.objectContaining({ id: 'diagram' }) })
  );
});

test('repairs repeated entity labels before reviewing and publishing the board', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const duplicate = compactWhiteboard();
  duplicate.spec.entities[1].label = duplicate.spec.entities[0].label.toUpperCase();
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce(duplicate)
    .mockImplementationOnce(async ({ prompt }) => {
      const { feedback } = JSON.parse(prompt);
      if (feedback.stage === 'repeated-label' && feedback.field === 'entities.1.label')
        return compactWhiteboard();
      return { route: 'other', reason: 'unsupported' };
    })
    .mockResolvedValueOnce({ supported: true });

  await expect(generateLessonScene(whiteboardInput)).resolves.toMatchObject({
    kind: 'scene',
    scene: {
      geometryStudio: {
        id: 'diagram',
        spec: { nodes: expect.arrayContaining([{ id: 'bruno', label: 'Bruno', shape: 'box' }]) },
      },
    },
  });
  expect(whiteboardRoles().at(-1)).toBe('lesson_whiteboard_source_review');
});

test('stores a semantic drawing with illustrative geometry and leaves the spoken words intact', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage = 'Urna. La biglia entra dalla bocca e resta dentro.';
  const drawing = {
    kind: 'drawing',
    title: 'Inserimento',
    world: [12, 6],
    parts: [
      { id: 'rim', kind: 'ellipse', at: [8, 3], rx: 2, ry: 1 },
      {
        id: 'path',
        kind: 'arrow',
        points: [
          [2, 2],
          [6, 2],
          [6, 3],
        ],
        travel: true,
      },
    ],
    beats: [{ show: ['rim'] }, { show: ['path'] }],
  };
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none' })
    .mockResolvedValueOnce({ route: 'diagram', spec: drawing })
    .mockResolvedValueOnce({ supported: true });
  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: passage,
      studioNarration: passage,
    })
  ).resolves.toMatchObject({
    kind: 'scene',
    scene: { narration: passage, geometryStudio: { id: 'diagram', spec: drawing } },
  });
});

test('repairs the recorded incomplete identifier in a title before display', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage =
    'La procedura ordina salva il parametro per chiamare la procedura scambia. Ada manda il modulo a Bruno. Carla manda una copia a Bruno.';
  const broken = compactWhiteboard();
  broken.spec.title = 'Salvare i parametri di ordina per chiamare sc (c';
  const repaired = compactWhiteboard();
  repaired.spec.title = 'Chiamata alla procedura scambia';
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce(broken)
    .mockResolvedValueOnce(repaired)
    .mockResolvedValueOnce({ supported: true });

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: passage,
      studioNarration: whiteboardSource,
    })
  ).resolves.toMatchObject({
    kind: 'scene',
    scene: { title: 'Chiamata alla procedura scambia', geometryStudio: { id: 'diagram' } },
  });
  expect(whiteboardRoles()).toEqual([
    'lesson_specialist_claim',
    'lesson_whiteboard_extraction',
    'lesson_whiteboard_repair',
    'lesson_whiteboard_source_review',
  ]);
  expect(JSON.parse(generateStructuredOutputMock.mock.calls[2][0].prompt).feedback).toMatchObject({
    stage: 'identifier',
    field: 'title',
    value: 'sc',
  });
});

test('keeps a sourced containment caption on the staged board', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage =
    'La coda di revisione riceve le domande. La domanda resta in coda per 3 giorni. Dall’esterno arriva il modulo che completa la domanda.';
  const draft = {
    route: 'diagram',
    spec: {
      kind: 'whiteboard',
      title: 'Coda di revisione',
      entities: [
        { id: 'queue', label: 'Coda', anchor: 'coda di revisione' },
        { id: 'request', label: 'Domanda', anchor: 'domande' },
        { id: 'form', label: 'Modulo', anchor: 'modulo' },
      ],
      relations: [
        { kind: 'contains', from: 'queue', to: 'request', label: '3 giorni', anchor: '3 giorni' },
        { kind: 'arrow', from: 'form', to: 'request' },
      ],
    },
  };
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none' })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce({ supported: true, addsMeaning: true });

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: passage,
      studioNarration: passage,
      requireWhiteboardValue: true,
    })
  ).resolves.toMatchObject({
    kind: 'scene',
    scene: {
      studioCues: [
        { anchor: 'coda di revisione' },
        { anchor: 'domande' },
        { anchor: '3 giorni' },
        { anchor: 'modulo' },
        { anchor: 'modulo' },
      ],
      geometryStudio: {
        id: 'diagram',
        spec: { callouts: [{ target: 'request', label: '3 giorni' }] },
      },
    },
  });
});

test('repairs competing containment parents before any source review', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const draft = compactWhiteboard();
  draft.spec.entities.push({ id: 'ufficio', label: 'Ufficio', anchor: 'Ada' });
  draft.spec.relations = [
    { from: 'ada', to: 'bruno', kind: 'contains', label: 'Membro' },
    { from: 'ufficio', to: 'bruno', kind: 'contains', label: 'Membro' },
  ];
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none' })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce(compactWhiteboard())
    .mockResolvedValueOnce({ supported: true });

  await expect(generateLessonScene(whiteboardInput)).resolves.toMatchObject({
    kind: 'scene',
    scene: {
      geometryStudio: {
        id: 'diagram',
        spec: {
          links: [
            { from: 'ada', to: 'bruno' },
            { from: 'carla', to: 'bruno' },
          ],
        },
      },
    },
  });
  expect(whiteboardRoles()).toEqual([
    'lesson_specialist_claim',
    'lesson_whiteboard_extraction',
    'lesson_whiteboard_repair',
    'lesson_whiteboard_source_review',
  ]);
  expect(JSON.parse(generateStructuredOutputMock.mock.calls[2][0].prompt).feedback).toMatchObject({
    stage: 'geometry',
    field: 'relations.1.to',
  });
});

test('compiles a diagram when a source entity ID resembles a connector ID', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const draft = compactWhiteboard();
  draft.spec.entities[0].id = 'edge-0';
  draft.spec.relations[0].from = 'edge-0';
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none' })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce({ supported: true });

  await expect(generateLessonScene(whiteboardInput)).resolves.toMatchObject({
    kind: 'scene',
    scene: {
      geometryStudio: { id: 'diagram', spec: { links: [{ from: 'edge-0' }, { from: 'carla' }] } },
    },
  });
});

test('uses the catalog when the reader clock cannot identify separate spoken words', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const passage = 'アダはブルーノに書類を送る。';
  generateStructuredOutputMock.mockResolvedValueOnce(sceneDraft(passage));

  await expect(
    generateLessonScene({
      ...whiteboardInput,
      lessonMarkdown: passage,
      studioNarration: passage,
      studioLanguage: 'ja',
    })
  ).resolves.toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(whiteboardRoles()).toEqual(['lesson_scene']);
});

test('does not claim a symbolically listed path where only even indices have the parent edge', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'images,graph,diagram');
  const passage =
    'Cammino: sequenza di nodi <n0, n1, …, nk> dove il nodo ni è padre del nodo ni+1 solo per i pari. Il livello della radice è 0.';
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none' })
    .mockResolvedValueOnce({ route: 'other', reason: 'unsupported' })
    .mockResolvedValueOnce(sceneDraft(passage));
  await generateLessonScene({
    ...whiteboardInput,
    lessonMarkdown: passage,
    studioNarration: passage,
  });
  expect(whiteboardRoles()[0]).toBe('lesson_specialist_claim');
});

test.each([
  ['1 euro', 'Ada trasferisce 1e5 euro a Bruno.'],
  ['12 euro', 'Ada trasferisce 12\u202f000 euro a Bruno.'],
  [
    '1 euro',
    `${'x'.repeat(MAX_VISUAL_LESSON_CHARS - ' Ada versa 1'.length)} Ada versa 1\u202f000 euro a Bruno.`,
  ],
  [
    '1 euro',
    whiteboardSource +
      ' ' +
      'x'.repeat(MAX_VISUAL_LESSON_CHARS - whiteboardSource.length - ' Ada versa 1'.length - 1) +
      ' Ada versa 10 euro a Bruno.',
  ],
])('rejects the prefix of a source quantity: %s', async (shown, passage) => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const draft = compactWhiteboard();
  draft.spec.relations[0].label = shown;
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none' })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce({ route: 'other', reason: 'unsupported' })
    .mockResolvedValueOnce(sceneDraft(whiteboardSource));
  await generateLessonScene({
    ...whiteboardInput,
    lessonMarkdown: passage,
    studioNarration: whiteboardSource,
  });
  expect(whiteboardRoles()).toEqual([
    'lesson_specialist_claim',
    'lesson_whiteboard_extraction',
    'lesson_whiteboard_repair',
    'lesson_scene',
  ]);
  expect(JSON.parse(generateStructuredOutputMock.mock.calls[2][0].prompt).feedback.stage).toBe(
    'value'
  );
});

test('draws the connected meaning without an unrelated entity', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const draft = compactWhiteboard();
  draft.spec.entities.push({ id: 'unrelated', label: 'Voce estranea 75', anchor: 'Consegna' });
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none' })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce({ supported: true });
  const outcome = await generateLessonScene(whiteboardInput);
  expect(outcome).toMatchObject({ kind: 'scene', scene: { geometryStudio: { id: 'diagram' } } });
  expect(JSON.stringify(outcome)).not.toContain('Voce estranea');
});

test('a disconnected Dijkstra scene concludes that the destination cannot be reached', async () => {
  const citations = [
    { field: 'algorithm.kind', quote: 'Applichiamo Dijkstra' },
    { field: 'algorithm.start', quote: 'Partiamo dal nodo 1' },
    { field: 'algorithm.target', quote: 'La destinazione è il nodo 2' },
  ];
  const passage = citations.map(({ quote }) => `${quote}.`).join(' ');
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      type: 'geometry',
      geometryStudio: {
        id: 'graph',
        spec: {
          nodes: [
            { id: 'A', label: '1' },
            { id: 'B', label: '2' },
          ],
          edges: [],
          algorithm: { kind: 'dijkstra', start: 'A', target: 'B' },
        },
      },
      operandSources: citations.map(({ field, quote }) => ({
        field: `geometryStudio.spec.${field}`,
        quote,
      })),
    })
    .mockResolvedValue(null);
  const result = await generateLessonScene({
    ...italianStudioInput(passage),
    studioBeatPolicy: 'engine',
    allowedSceneTypes: ['geometry', 'concepts'],
    allowedGeometryStudios: ['graph'],
  });
  expect(result).toMatchObject({ kind: 'scene', scene: { type: 'geometry', title: 'Dijkstra' } });
  if (result.kind !== 'scene') throw new Error('Expected a scene');
  expect(result.scene.narration).toMatch(/2 non è raggiungibile\.$/u);
});

test.each([
  { suffix: '', type: 'algorithm' },
  {
    suffix: ' A ogni passo confronta due elementi vicini, al massimo per 3 passaggi.',
    type: 'algorithm',
  },
  { suffix: ' Può richiedere 2, 3 o 4 passaggi.', type: 'algorithm' },
  { suffix: ' Si parte da un array con il solo valore 2.', type: 'concepts' },
  { suffix: ' La lista di esempio della lezione è [3, 4].', type: 'concepts' },
  {
    suffix: ' L’array parte da queste voci: la prima vale 9, la seconda vale 8.',
    type: 'concepts',
  },
  { suffix: ' Nell’array la prima voce è 9; la seconda è 8; la terza è 7.', type: 'concepts' },
] as const)('a curated sort example only replaces missing operands ($type)', async ({
  suffix,
  type,
}) => {
  const passage =
    'Il bubble sort confronta gli elementi vicini e scambia quelli fuori ordine.' + suffix;
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      type: 'algorithm',
      studio: 'array-algorithm',
      inputMode: 'example',
      spec: { algorithm: 'bubble' },
      operandSources: [{ field: 'spec.algorithm', quote: 'bubble sort' }],
    })
    .mockResolvedValue(null);
  const outcome = await generateLessonScene({
    ...studioRequest,
    ...italianStudioInput(passage),
    studioBeatPolicy: 'engine',
  });
  expect(outcome).toMatchObject({ kind: 'scene', scene: { type } });
  if (type === 'algorithm' && outcome.kind === 'scene') {
    expect(outcome.scene.narration).toMatch(/^Per esempio,/u);
    expect(outcome.scene.studio).toMatchObject({ spec: { input: [2, 1, 3, 4] } });
  }
});

test.each([
  { values: [3, 0.3], extra: '', accepted: true },
  { values: [3, 0.5], extra: '', accepted: false },
  { values: [3, 0.3], extra: ' Con a = 2 si ottiene un caso intermedio.', accepted: false },
  { values: [3, 0.3], extra: ' Infine il parametro a è 2.', accepted: false },
])('keeps every stated coefficient of a without invented framing ($accepted, $extra)', async ({
  values,
  extra,
  accepted,
}) => {
  const passage =
    'Nella funzione y = a·x², con a = 3 la parabola è stretta e con a = 0,3 è larga. Con y = a·x² + c si trasla.' +
    extra;
  const draft = {
    type: 'geometry',
    geometryStudio: { id: 'function-plot', spec: { form: 'quadratic-scale', values } },
    operandSources: [
      { field: 'geometryStudio.spec.formula', quote: 'y = a·x²' },
      { field: 'geometryStudio.spec.values.0', quote: 'a = 3' },
      { field: 'geometryStudio.spec.values.1', quote: 'a = 0,3' },
    ],
  };
  generateStructuredOutputMock.mockResolvedValueOnce(draft).mockResolvedValue(null);
  const outcome = await generateLessonScene({
    ...studioRequest,
    ...italianStudioInput(passage),
    studioBeatPolicy: 'engine',
    allowedSceneTypes: ['geometry', 'concepts'],
  });
  if (!accepted) {
    expect(outcome).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
    return;
  }
  expect(outcome).toMatchObject({
    kind: 'scene',
    scene: {
      type: 'geometry',
      geometryStudio: {
        id: 'function-plot',
        spec: {
          keyframes: [{ params: { a: 3, b: 0, c: 0 } }, { params: { a: 0.3, b: 0, c: 0 } }],
        },
      },
    },
  });
});

test('returns the catalog scene for an extracted function with only one keyframe', async () => {
  const passage = 'Consideriamo la funzione y = 2x + 3.';
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      type: 'geometry',
      geometryStudio: {
        id: 'function-plot',
        spec: {
          family: 'linear',
          xRange: [-2, 2],
          yRange: [-4, 8],
          keyframes: [{ params: { m: 2, b: 3 } }],
        },
      },
      operandSources: [{ field: 'geometryStudio.spec.keyframes.0.params', quote: 'y = 2x + 3' }],
    })
    .mockResolvedValue(null);
  const result = await generateLessonScene({
    ...studioRequest,
    ...italianStudioInput(passage),
    studioBeatPolicy: 'engine',
    allowedSceneTypes: ['geometry', 'concepts'],
  });
  expect(result).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
});

test.each([
  { algorithm: 'bubble', quote: 'bubble sort', introduction: '' },
  { algorithm: 'selection', quote: 'bubble sort', introduction: '' },
  {
    algorithm: 'selection',
    quote: 'selection sort',
    introduction: 'Qui non usiamo selection sort. ',
  },
] as const)('checks engine extraction names the lesson algorithm ($algorithm, $quote)', async ({
  algorithm,
  quote,
  introduction,
}) => {
  const passage = `${introduction}Per il bubble sort partiamo da [3, 4].`;
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      type: 'algorithm',
      studio: 'array-algorithm',
      spec: { algorithm, input: [3, 4] },
      operandSources: [
        { field: 'spec.input', quote: '[3, 4]' },
        { field: 'spec.algorithm', quote },
      ],
    })
    .mockResolvedValue(null);
  const outcome = await generateLessonScene({
    ...studioRequest,
    ...italianStudioInput(passage),
    studioBeatPolicy: 'engine',
  });
  if (algorithm === 'selection') {
    expect(outcome).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
    return;
  }
  expect(outcome).toMatchObject({ kind: 'scene', scene: { type: 'algorithm' } });
  if (outcome.kind !== 'scene' || outcome.scene.type !== 'algorithm' || !outcome.scene.autoplay)
    throw new Error('Expected an animated array');
  const { scene } = outcome;
  expect(scene.studio.spec).toMatchObject({
    callouts: [{ event: 'compare#1' }, { event: 'pass-end#1' }],
  });
  expect(scene.studioCues.map(cue => cue.anchor).join(' ')).toBe(scene.narration);
  expect(scene.studioCues[0].anchor).toMatch(/3.*4/u);
  expect(scene.studioCues[1].anchor).toMatch(/3.*4/u);
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(1);
});

test.each([
  { phrase: 'Partiamo con i valori [3, 4].', accepted: true },
  { phrase: 'Partiamo con i valori tre e quattro.', accepted: true },
  { phrase: 'Partiamo con un array già ordinato.', accepted: false },
  { phrase: 'Partiamo con i valori [4, 3].', accepted: false },
  { phrase: 'Partiamo con i valori [3, 4, 5].', accepted: false },
  { phrase: 'Partiamo con i valori [3, due, 4].', accepted: false },
  { phrase: 'Partiamo con i valori [3, 4].', operandsAt: 2, accepted: false },
])('publishes only the exact written array from the cited phrase: $phrase', async ({
  phrase,
  operandsAt = 1,
  accepted,
}) => {
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...bubbleDraft,
    operandsAt,
    spec: { ...bubbleDraft.spec, input: [3, 4], callouts: [] },
  });
  if (!accepted) generateStructuredOutputMock.mockResolvedValueOnce(null);
  generateStructuredOutputMock.mockResolvedValueOnce({ ...studioFallbackDraft, evidence: phrase });
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const result = await generateLessonScene({
      ...studioRequest,
      ...italianStudioInput(phrase),
    });
    if (accepted) {
      expect(result, JSON.stringify(log.mock.calls)).toMatchObject({
        kind: 'scene',
        scene: { type: 'algorithm' },
      });
      expect(generateStructuredOutputMock).toHaveBeenCalledTimes(1);
    } else {
      expect(result).toMatchObject({ kind: 'scene', scene: { type: 'beforeafter' } });
      expect(log).toHaveBeenCalledWith(
        '[lesson-studio] fallback',
        expect.objectContaining({
          decisionId: expect.stringMatching(/^[\da-f-]{36}$/u),
          reason: 'operand-grounding',
          rejectedField: 'spec.input',
        })
      );
    }
  } finally {
    log.mockRestore();
  }
});

test.each([
  { language: 'English', phrase: 'Start with 1.250 and 2.5.', input: [1.25, 2.5] },
  { language: 'English', phrase: 'Start with 1.250 and 2.5.', input: [1250, 2.5], rejected: true },
  { language: 'en-US', phrase: 'Start with [1,250, 2.5].', input: [1250, 2.5] },
  { language: 'English', phrase: 'Start with three, one, and two.', input: [3, 1, 2] },
  {
    language: 'English',
    phrase: 'Start with minus one hundred and two, and twenty-one point zero five.',
    input: [-102, 21.05],
  },
  { language: 'Italiano', phrase: 'Partiamo da 1.250 e 2,5.', input: [1250, 2.5] },
  { language: 'Italiano', phrase: 'Partiamo da tre, uno e due.', input: [3, 1, 2] },
  { language: 'de-DE', phrase: 'Beginnen wir mit [1.250; 2,5].', input: [1250, 2.5] },
  { language: 'fr-FR', phrase: 'Commençons avec [1\u202f250; 2,5].', input: [1250, 2.5] },
])('grounds $phrase with $language and proposed input $input', async ({
  language,
  phrase,
  input,
  rejected,
}) => {
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      ...bubbleDraft,
      operandsAt: 1,
      spec: { ...bubbleDraft.spec, input, callouts: [] },
    })
    .mockResolvedValue(null);
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    await generateLessonScene({
      ...studioRequest,
      ...italianStudioInput(phrase),
      studioLanguage: language,
    });
    const outcome = log.mock.calls.find(([event]) =>
      ['[lesson-studio] selected', '[lesson-studio] fallback'].includes(event)
    )?.[1];
    expect(outcome).toMatchObject(
      rejected
        ? { reason: 'operand-grounding', rejectedField: 'spec.input' }
        : {
            operandEvidence: [
              { field: 'spec.input', source: 'narration', start: 0, end: phrase.length },
            ],
          }
    );
  } finally {
    log.mockRestore();
  }
});

test.each([
  { section: 'Partiamo da [3, 4].', quote: '[3, 4]', accepted: true },
  { section: 'Partiamo da [3, 4, 5].', quote: '3, 4', accepted: false },
  { section: 'Partiamo da [3, 4, 5].', quote: '[3, 4]', accepted: false },
  { section: 'Partiamo da [4, 3].', quote: '[4, 3]', accepted: false },
  { section: 'Non partiamo da [3, 4].', quote: '[3, 4]', accepted: false },
  { section: 'Non dobbiamo usare [3, 4]; usiamo [5, 6].', quote: '[3, 4]', accepted: false },
  { section: 'Non dobbiamo usare [3, 4]; usiamo [5, 6].', quote: 'usare [3, 4]', accepted: false },
  { section: 'Partiamo da [3, 4]. Poi ripetiamo [3, 4].', quote: '[3, 4]', accepted: false },
])('grounds initial operands only in the cited section span: $section / $quote', async ({
  section,
  quote,
  accepted,
}) => {
  const narration = 'Osserviamo il confronto tra gli elementi.';
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      ...bubbleDraft,
      operandSources: [{ field: 'spec.input', quote }],
      spec: { ...bubbleDraft.spec, input: [3, 4], callouts: [] },
    })
    .mockResolvedValue(null);
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const result = await generateLessonScene({
      ...studioRequest,
      ...italianStudioInput(narration),
      lessonMarkdown: section,
    });
    expect(result).toMatchObject({
      kind: 'scene',
      scene: { type: accepted ? 'algorithm' : 'concepts' },
    });
    if (accepted) {
      const start = section.indexOf(quote);
      expect(log).toHaveBeenCalledWith(
        '[lesson-studio] selected',
        expect.objectContaining({
          operandEvidence: [
            { field: 'spec.input', source: 'section', start, end: start + quote.length },
          ],
        })
      );
    } else {
      expect(log).toHaveBeenCalledWith(
        '[lesson-studio] fallback',
        expect.objectContaining({ rejectedField: 'spec.input' })
      );
    }
  } finally {
    log.mockRestore();
  }
});

test('keeps a complete bare operand list in one numbered narration phrase', () => {
  const narration =
    'Prima osserviamo attentamente questi valori uno, due, tre, quattro, cinque, sei, sette e otto mentre procediamo.';
  const phrases = segmentStudioPhrases(narration);
  const operandsAt = phrases.findIndex(phrase => phrase.includes('uno,')) + 1;
  const draft = {
    ...bubbleDraft,
    operandsAt,
    spec: { ...bubbleDraft.spec, input: [1, 2, 3, 4, 5, 6, 7, 8], callouts: [] },
  };
  const scene = decodeStudioDraft(draft, narration, phrases);
  if (!scene) throw new Error('Expected an array draft');
  expect(checkStudioOperands(scene, draft, phrases, '').rejectedField).toBeUndefined();
});

test('does not use a partial list even with a supplied phrase boundary', () => {
  const narration =
    'Prima osserviamo e poi annotiamo nella nuova tabella tutti quanti questi otto distinti valori 1, 2, 3, 4, 5, 6, 7 e 8.';
  const split = narration.indexOf('5, 6,');
  const phrases = [narration.slice(0, split).trimEnd(), narration.slice(split)];
  const draft = {
    ...bubbleDraft,
    operandsAt: 2,
    spec: { ...bubbleDraft.spec, input: [5, 6, 7, 8], callouts: [] },
  };
  const scene = decodeStudioDraft(draft, narration, phrases);
  if (!scene) throw new Error('Expected an array draft');
  expect(checkStudioOperands(scene, draft, phrases, '').rejectedField).toBe('spec.input');
});

test('does not ground a section target that the owning sentence negates', () => {
  const narration = 'Partiamo da [1, 3, 7]. Osserviamo la ricerca nella lista.';
  const phrases = segmentStudioPhrases(narration);
  const draft = {
    ...bubbleDraft,
    operandsAt: 1,
    operandSources: [{ field: 'spec.target', quote: 'cerchiamo tre' }],
    spec: { algorithm: 'binary-search', input: [1, 3, 7], target: 3, callouts: [] },
  };
  const scene = decodeStudioDraft(draft, narration, phrases);
  if (!scene) throw new Error('Expected a binary-search draft');
  expect(
    checkStudioOperands(scene, draft, phrases, 'Non cerchiamo tre. Cerchiamo due.').rejectedField
  ).toBe('spec.target');
});

const weightedGraphDraft = {
  type: 'geometry',
  geometryStudio: {
    id: 'graph',
    spec: {
      title: 'Cammino minimo',
      layout: 'ring',
      nodes: [
        { id: 'A', label: 'A' },
        { id: 'B', label: 'B' },
      ],
      edges: [{ from: 'A', to: 'B', weight: 3 }],
      algorithm: { kind: 'dijkstra', start: 'A', target: 'B' },
      beats: [
        { at: 'b1', event: 'start' },
        { at: 'b2', event: 'done' },
      ],
    },
  },
};

test.each([
  {
    edge: { from: 'A', to: 'B', weight: 3 },
    phrase: 'L’arco fra A e B ha peso [3].',
    reason: undefined,
  },
  {
    edge: { from: 'A', to: 'B', weight: 3 },
    phrase: 'L’arco fra A e B ha peso [3].',
    wideLabel: 'Denominazione'.repeat(30),
    reason: 'layout-gate',
  },
  {
    edge: { from: 'A', to: 'B', weight: 3 },
    phrase: 'L’arco fra A e B pesa tre.',
    reason: 'operand-grounding',
  },
  {
    edge: { from: 'A', to: 'B' },
    phrase: 'L’arco fra A e B ha peso [1].',
    reason: 'operand-grounding',
  },
])('grounds Dijkstra weights before layout: $phrase ($reason)', async ({
  edge,
  phrase,
  reason,
  wideLabel,
}) => {
  const narration = `${phrase} Poi troviamo il cammino minimo.`;
  const { geometryStudio } = weightedGraphDraft;
  const nodes = geometryStudio.spec.nodes.map(node =>
    wideLabel && node.id === 'A' ? { ...node, label: wideLabel } : node
  );
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      ...weightedGraphDraft,
      geometryStudio: { ...geometryStudio, spec: { ...geometryStudio.spec, edges: [edge], nodes } },
    })
    .mockResolvedValueOnce(sceneDraft(narration));
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const result = await generateLessonScene({
      ...italianStudioInput(narration),
      allowedSceneTypes: ['geometry', 'concepts'],
    });
    if (!reason) {
      expect(result).toMatchObject({ kind: 'scene', scene: { type: 'geometry' } });
      return;
    }
    expect(result).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
    const evidence =
      reason === 'operand-grounding'
        ? { reason, rejectedField: 'geometryStudio.spec.edges.weight' }
        : { reason, failedChecks: expect.arrayContaining(['label-placement']) };
    expect(log).toHaveBeenCalledWith('[lesson-studio] fallback', expect.objectContaining(evidence));
  } finally {
    log.mockRestore();
  }
});

test.each([
  { ending: 'Poi passiamo da [45] a [90] gradi.', accepted: true, policy: 'authored' },
  { ending: 'Poi passiamo da [45] a [90] gradi.', accepted: true, policy: 'engine' },
  { ending: 'Poi portiamo il raggio a novanta gradi.', accepted: false, policy: 'authored' },
] as const)('grounds a plane update in the phrase that changes it: $ending ($policy)', async ({
  ending,
  accepted,
  policy,
}) => {
  const narration = `Portiamo il raggio a [45] gradi. ${ending}`;
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      type: 'geometry',
      geometryStudio: {
        id: 'plane',
        spec: {
          title: 'Il raggio ruota',
          x: [-1.3, 3],
          y: [-1.25, 1.25],
          grid: false,
          parameters: { theta: 45 },
          layers: [{ id: 'wave', type: 'unit-circle-wave', angle: 'theta', waveStart: 1.5 }],
          beats: [
            { at: 'b1', focus: ['wave'] },
            { at: 'b2', focus: ['wave'], set: { theta: 90 } },
          ],
        },
      },
    })
    .mockResolvedValueOnce(sceneDraft(narration));
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const result = await generateLessonScene({
      ...italianStudioInput(narration),
      allowedSceneTypes: ['geometry', 'concepts'],
      allowedGeometryStudios: ['plane'],
      studioBeatPolicy: policy,
    });
    if (accepted) {
      expect(result, JSON.stringify(log.mock.calls)).toMatchObject({
        kind: 'scene',
        scene: { type: 'geometry', geometryStudio: { id: 'plane' }, narration },
      });
    } else {
      expect(result).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
      expect(log).toHaveBeenCalledWith(
        '[lesson-studio] fallback',
        expect.objectContaining({
          reason: 'operand-grounding',
          rejectedField: 'geometryStudio.spec.beats.1.set',
        })
      );
    }
  } finally {
    log.mockRestore();
  }
});

test('rejects a plot when its coefficients are stated only outside the cited phrase', async () => {
  const narration = 'I coefficienti iniziali sono [1, 0, 0]. La parabola si apre verso l’alto.';
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      type: 'geometry',
      geometryStudio: {
        id: 'function-plot',
        spec: {
          family: 'quadratic',
          xRange: [-2, 2],
          yRange: [-4, 4],
          keyframes: [{ at: 'b2', params: { a: 1, b: 0, c: 0 } }],
        },
      },
    })
    .mockResolvedValueOnce(sceneDraft(narration));
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    expect(
      await generateLessonScene({
        ...italianStudioInput(narration),
        allowedSceneTypes: ['geometry', 'concepts'],
      })
    ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
    expect(log).toHaveBeenCalledWith(
      '[lesson-studio] fallback',
      expect.objectContaining({
        reason: 'operand-grounding',
        rejectedField: 'geometryStudio.spec.keyframes.0.params',
      })
    );
  } finally {
    log.mockRestore();
  }
});

test('uses the catalog when studio narration has no language metadata', async () => {
  generateStructuredOutputMock.mockResolvedValue(sceneDraft(studioNarration));
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    await generateLessonScene({ ...studioRequest, studioLanguage: undefined });
    expect(generateStructuredOutputMock).toHaveBeenCalledTimes(1);
    expect(generateStructuredOutputMock.mock.calls[0][0].output.name).toBe('lesson_scene');
    expect(log).toHaveBeenCalledWith(
      '[lesson-scene] studio selection skipped',
      expect.objectContaining({
        studioSelection: 'missing-language',
      })
    );
  } finally {
    log.mockRestore();
  }
});

test.each([
  { narration: 'Cerchiamo il valore sette nella lista [1, 7, 9].', target: 1, grounded: false },
  { narration: 'Cerchiamo il valore sette nella lista [1, 7, 9].', target: 7, grounded: true },
  { narration: 'Cerchiamo il valore 7 nella lista [1, 7, 9].', target: 7, grounded: true },
  { narration: 'Cerchiamo 1/2 nella lista [1, 7, 9].', target: 1, grounded: false },
  {
    narration: 'La lista contiene [1, 7, 9]. Applichiamo la ricerca binaria.',
    target: 7,
    grounded: false,
  },
  { narration: 'Cerchiamo 7 nella lista [1, 7, 9]. Poi cerchiamo 9.', target: 7, grounded: false },
  {
    narration: 'Cerchiamo 7 oppure il numero 9 nella lista [1, 7, 9].',
    target: 7,
    grounded: false,
  },
  { narration: 'Non cerchiamo 7 nella lista [1, 7, 9].', target: 7, grounded: false },
])('grounds binary-search target $target in $narration', async ({
  narration,
  target,
  grounded,
}) => {
  const scene = decodeStudioDraft(
    {
      type: 'algorithm',
      studio: 'array-algorithm',
      spec: { algorithm: 'binary-search', input: [1, 7, 9], target, callouts: [] },
    },
    narration,
    segmentStudioPhrases(narration)
  );
  if (scene?.type !== 'algorithm') throw new Error('Expected a binary-search draft');
  expect(checkStudioOperands(scene, { operandsAt: 1 }, [narration], '').rejectedField).toBe(
    grounded ? undefined : 'spec.target'
  );
});

test.each([
  { clause: 'Search for three', grounded: true },
  { clause: 'Search for three or seven', grounded: false },
  { clause: 'Search for three million', grounded: false },
  { clause: 'Do not search for three', grounded: false },
])('grounds the cited English binary-search target in "$clause"', ({ clause, grounded }) => {
  const narration = `Apply binary search on [1, 3, 7]. ${clause} in the list.`;
  const syntax = studioOperandSyntax('English');
  const draft = {
    type: 'algorithm',
    studio: 'array-algorithm',
    spec: { algorithm: 'binary-search', input: [1, 3, 7], target: 3, callouts: [] },
    operandSources: [
      { field: 'spec.input', quote: '[1, 3, 7]' },
      { field: 'spec.algorithm', quote: 'binary search' },
      { field: 'spec.target', quote: clause.match(/search for three/iu)?.[0] },
    ],
  };
  const phrases = segmentStudioPhrases(narration, 'English');
  const scene = decodeStudioDraft(draft, narration, phrases);
  if (!scene) throw new Error('Expected a binary-search draft');
  expect(checkStudioOperands(scene, draft, phrases, narration, true, syntax).rejectedField).toBe(
    grounded ? undefined : 'spec.target'
  );
});

test('rejects an illustrative binary search when the English passage states a target', () => {
  const narration = 'Apply binary search on a sorted list. Search for three in the list.';
  const phrases = segmentStudioPhrases(narration, 'English');
  const scene = decodeStudioDraft(
    {
      type: 'algorithm',
      studio: 'array-algorithm',
      spec: {
        algorithm: 'binary-search',
        input: [1, 3, 7],
        target: 3,
        callouts: [{ at: 1, event: 'found' }],
      },
    },
    narration,
    phrases
  );
  if (!scene) throw new Error('Expected a binary-search example');
  const draft = {
    type: 'algorithm',
    studio: 'array-algorithm',
    inputMode: 'example',
    spec: { algorithm: 'binary-search' },
    operandSources: [{ field: 'spec.algorithm', quote: 'binary search' }],
  };
  const syntax = studioOperandSyntax('English');
  expect(
    checkStudioOperands(
      scene,
      draft,
      phrases,
      'Apply binary search on a sorted list.',
      true,
      syntax
    ).rejectedField
  ).toBeUndefined();
  expect(checkStudioOperands(scene, draft, phrases, narration, true, syntax).rejectedField).toBe(
    'spec.input'
  );
});

test('bounds authored concepts titles and labels after recovery is exhausted', async () => {
  const phrase = 'caratterizzazione sperimentale '.repeat(11).trim();
  const narration = `${phrase}. ${phrase}.`;
  generateStructuredOutputMock.mockResolvedValue(null);
  const outcome = await generateLessonScene({
    ...studioRequest,
    sectionTitle: phrase,
    lessonMarkdown: narration,
    studioNarration: narration,
  });
  if (outcome.kind !== 'scene') throw new Error('Expected a usable concepts scene');
  expect(outcome.scene.type).toBe('concepts');
  expect(isLessonScene(outcome.scene)).toBe(true);
  expect(outcome.scene.title.length).toBeLessThanOrEqual(160);
  expect(outcome.scene.items.length).toBeGreaterThanOrEqual(2);
  for (const item of outcome.scene.items) {
    expect(item.label.length).toBeLessThanOrEqual(160);
    expect(item.label).toMatch(/\p{L}/u);
  }
});

test.each([
  { studioType: 'algorithm', setting: undefined },
  { studioType: 'algorithm', setting: '' },
  { studioType: 'geometry', setting: '' },
] as const)('sends the ordinary scene-slot request for $studioType with studio selection set to $setting', async ({
  studioType,
  setting,
}) => {
  vi.stubEnv('LESSON_STUDIO_SELECTION_ENABLED', setting);
  vi.stubEnv('LESSON_STUDIOS_ENABLED', setting);
  const models = {
    ...getGlobalModelConfig(),
    aiProvider: 'codex' as const,
    aiProviderOverrides: {},
  };
  const config = resolveLessonVisualModelConfig(models);
  const stageStudioImage = vi.fn();
  generateStructuredOutputMock.mockResolvedValue(sceneDraft(studioNarration));
  await generateLessonScene({
    ...studioRequest,
    config,
    stageStudioImage,
    allowedSceneTypes: ['beforeafter', 'concepts'],
    studioNarration: undefined,
  });
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(1);
  const [ordinaryRequest] = generateStructuredOutputMock.mock.calls[0];
  generateStructuredOutputMock.mockClear();

  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const result = await generateLessonScene({
      ...studioRequest,
      config,
      stageStudioImage,
      allowedSceneTypes: [studioType, 'beforeafter', 'concepts'],
    });
    expect(result).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
    expect(generateStructuredOutputMock).toHaveBeenCalledTimes(1);
    expect(stageStudioImage).not.toHaveBeenCalled();
    const [request] = generateStructuredOutputMock.mock.calls[0];
    expect(request).toMatchObject({ slot: 'scene', config: { aiProvider: 'codex' } });
    expect(request).not.toHaveProperty('model');
    expect(resolveTextModelConfig(request.config, request.slot).model).toBe(models.codexSceneModel);
    expect(resolveCodexServiceTierForSlot(request.config, request.slot)).toBe('fast');
    expect(request.output.name).toBe('lesson_scene');
    expect(JSON.stringify(request.output)).toBe(JSON.stringify(ordinaryRequest.output));
    expect(request.prompt).toBe(ordinaryRequest.prompt);
    expect(request.system).toBe(ordinaryRequest.system);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      '[lesson-scene] studio selection skipped',
      expect.objectContaining({
        decisionId: expect.any(String),
        offered: [],
        studioSelection: setting === undefined ? 'no-compatible-studio' : 'disabled',
      })
    );
  } finally {
    log.mockRestore();
  }
});

test('disabled studio selection rejects a studio draft without studio recovery', async () => {
  vi.stubEnv('LESSON_STUDIO_SELECTION_ENABLED', 'false');
  generateStructuredOutputMock.mockResolvedValue(bubbleDraft);
  const result = await generateLessonScene(studioRequest);
  expect(result).toMatchObject({ kind: 'invalid' });
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(1);
});

test.each([
  'transport',
  'decode',
  'schema',
  'layout',
  'exhausted repairs',
] as const)('stores a usable catalog scene after a studio failure in %s', async failure => {
  const selection = {
    decode: { studio: 'heap', spec: {} },
    schema: { type: 'algorithm', studio: 'heap', spec: {} },
    layout: bubbleDraft,
    'exhausted repairs': bubbleDraft,
  };
  if (failure === 'transport') {
    generateStructuredOutputMock.mockRejectedValueOnce(new TypeError('fetch failed'));
  } else {
    generateStructuredOutputMock.mockResolvedValueOnce(selection[failure]);
  }
  const repairExpected = failure !== 'transport' && failure !== 'decode';
  if (repairExpected) generateStructuredOutputMock.mockResolvedValueOnce(null);
  generateStructuredOutputMock.mockResolvedValue(
    failure === 'exhausted repairs' ? null : sceneDraft(studioNarration)
  );
  const outcome = await generateLessonScene(studioRequest);
  expect(outcome).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  if (outcome.kind !== 'scene') throw new Error('Studio failure left an unusable slot');
  expect(LessonSceneSchema.safeParse(outcome.scene).success).toBe(true);
  const catalogCalls = generateStructuredOutputMock.mock.calls.slice(repairExpected ? 2 : 1);
  expect(catalogCalls.length).toBeGreaterThan(0);
  for (const [request] of catalogCalls) {
    expect(request.output.name).toBe('lesson_scene');
  }
});

test('an exhausted studio never displays the first half of an authored expression', async () => {
  const expression = `sigla${'x'.repeat(700)}fine`;
  const narration = `Guardiamo ora il simbolo ${expression} prima di leggere i dati.`;
  generateStructuredOutputMock.mockResolvedValue(null);
  const outcome = await generateLessonScene({
    ...studioRequest,
    lessonMarkdown: narration,
    studioNarration: narration,
  });
  expect(outcome).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  if (outcome.kind !== 'scene') throw new Error('Studio failure left an unusable slot');
  expect(outcome.scene.items.map(item => item.label).join(' ')).not.toContain('sigla');
  expect(outcome.scene.items.map(item => item.label).join(' ')).toContain('…');
  expect(LessonSceneSchema.safeParse(outcome.scene).success).toBe(true);
});

test.each([
  'Osserva i valori quotati.',
  '',
])('an exhausted studio keeps usable labels when every narrated token exceeds the catalog limit (title: %j)', async sectionTitle => {
  const narration = ['a', 'b', 'c', 'd'].map(letter => letter.repeat(650)).join(' ');
  generateStructuredOutputMock
    .mockResolvedValueOnce({ type: 'algorithm', studio: 'heap', spec: {} })
    .mockResolvedValue(null);
  const outcome = await generateLessonScene({
    ...studioRequest,
    sectionTitle,
    lessonMarkdown: narration,
    studioNarration: narration,
  });
  expect(outcome).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  if (outcome.kind !== 'scene') throw new Error('Expected a catalog scene');
  expect(LessonSceneSchema.safeParse(outcome.scene).success).toBe(true);
  expect(isLessonScene(outcome.scene)).toBe(true);
  expect(outcome.scene.items.length).toBeGreaterThanOrEqual(2);
  expect(outcome.scene.items.every(({ label }) => /[\p{L}\p{N}]/u.test(label))).toBe(true);
  if (sectionTitle) {
    expect(outcome.scene.items.map(item => item.label).join(' ')).toBe(sectionTitle);
  }
});

const circleNarration = 'I valori di centro e raggio del cerchio unitario sono [0, 0, 1].';
const circleDraft = {
  type: 'geometry',
  geometryStudio: {
    id: 'plane',
    spec: {
      title: 'Cerchio unitario',
      x: [-1.3, 8],
      y: [-1.25, 1.25],
      grid: false,
      layers: [{ id: 'unit', type: 'circle', center: [0, 0], radius: 1 }],
      beats: [{ at: 'b1', focus: ['unit'] }],
    },
  },
};

test('a plane beat rejects imperative prose even without spaces and recovers to the catalog', async () => {
  const narration = 'Portiamo il raggio a quarantacinque gradi. Poi mostriamo il punto B.';
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      type: 'geometry',
      geometryStudio: {
        id: 'plane',
        spec: {
          title: 'Il raggio ruota',
          x: [-1.3, 3],
          y: [-1.25, 1.25],
          grid: false,
          parameters: { theta: 45 },
          layers: [
            { id: 'wave', type: 'unit-circle-wave', angle: 'theta', waveStart: 1.5 },
            { id: 'B', type: 'point', name: 'B', at: [2.6, 1] },
          ],
          beats: [
            { at: 'b1', focus: ['wave'], show: ['wave'] },
            { at: 'b2', focus: ['B'], label: 'Vai!Sali', set: { theta: 90 } },
          ],
        },
      },
    })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(sceneDraft(narration));
  const result = await generateLessonScene({
    ...italianStudioInput(narration),
    allowedSceneTypes: ['geometry', 'concepts'],
  });
  expect(result).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(3);
});

test.each([
  'transport',
  'decode',
] as const)('recovers to a usable catalog scene after a geometry selection failure in %s', async failure => {
  const narration = 'Il cerchio unitario ha raggio uno.';
  if (failure === 'transport') {
    generateStructuredOutputMock.mockRejectedValueOnce(new TypeError('fetch failed'));
  } else {
    generateStructuredOutputMock.mockResolvedValueOnce({
      geometryStudio: circleDraft.geometryStudio,
    });
  }
  generateStructuredOutputMock.mockResolvedValueOnce(sceneDraft(narration));
  const result = await generateLessonScene({
    ...italianStudioInput(narration),
    allowedSceneTypes: ['geometry', 'concepts'],
  });
  expect(result).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  if (result.kind !== 'scene') throw new Error('Geometry failure left an unusable slot');
  expect(LessonSceneSchema.safeParse(result.scene).success).toBe(true);
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(2);
});

test('an incomplete geometry envelope still invokes the ordinary catalog', async () => {
  const narration = 'Il cerchio unitario ha raggio uno.';
  generateStructuredOutputMock
    .mockResolvedValueOnce({ type: 'geometry', geometryStudio: { spec: {} } })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(sceneDraft(narration));
  expect(
    await generateLessonScene({
      ...italianStudioInput(narration),
      allowedSceneTypes: ['geometry', 'concepts'],
    })
  ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(3);
});

test('a rejected plane and unusable catalog responses leave a renderable scene', async () => {
  const narration = 'Il cerchio unitario ha raggio uno. Osserviamo il centro del cerchio.';
  const calls: ReturnType<typeof currentWorkflowAiCallAttribution>[] = [];
  generateStructuredOutputMock.mockImplementation(async ({ output }) => {
    calls.push(currentWorkflowAiCallAttribution());
    return output.name === 'lesson_studio_selection' ? circleDraft : null;
  });
  expect(
    await generateLessonScene({
      ...italianStudioInput(narration),
      allowedSceneTypes: ['geometry', 'concepts', 'beforeafter'],
    })
  ).toMatchObject({
    kind: 'scene',
    scene: {
      type: 'concepts',
      items: [
        { label: 'Il cerchio unitario ha raggio uno.' },
        { label: 'Osserviamo il centro del cerchio.' },
      ],
    },
  });
  expect(generateStructuredOutputMock.mock.calls.map(([request]) => request.output.name)).toEqual([
    'lesson_studio_selection',
    'lesson_studio_selection',
    'lesson_scene',
    'lesson_scene',
  ]);
  expect(calls).toEqual([
    { decisionId: expect.any(String), role: 'studio-selection' },
    { decisionId: calls[0]?.decisionId, role: 'studio-repair' },
    { decisionId: calls[0]?.decisionId, role: 'catalog-fallback' },
    { decisionId: calls[0]?.decisionId, role: 'catalog-repair' },
  ]);
});

test('a studio fallback on a contract requiring a visual never replaces a timed-out catalog with source text', async () => {
  const timeout = new DOMException('The operation timed out.', 'TimeoutError');
  generateStructuredOutputMock
    .mockResolvedValueOnce(circleDraft)
    .mockResolvedValueOnce(null)
    .mockRejectedValue(timeout);

  await expect(
    generateLessonScene({
      ...italianStudioInput('! Il cerchio unitario ha raggio uno. Ø Osserva il centro.'),
      allowedSceneTypes: ['geometry', 'concepts', 'beforeafter'],
    })
  ).rejects.toBe(timeout);
  expect(whiteboardRoles()).toContain('lesson_scene');
});

test('catalog responses cannot carry a geometry studio payload', async () => {
  const source = 'Confrontiamo i criteri con le fonti disponibili.';
  const catalog = sceneDraft(source);
  generateStructuredOutputMock
    .mockResolvedValueOnce({ ...catalog, geometryStudio: circleDraft.geometryStudio })
    .mockResolvedValueOnce(catalog);
  expect(await generateLessonScene(unplannedInput(source))).toMatchObject({
    kind: 'invalid',
    diagnostic: { errorStage: 'schema' },
  });
  const result = await generateLessonScene(unplannedInput(source));
  expect(result).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(result).not.toHaveProperty('scene.geometryStudio');
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(2);
});

test('uses the valid catalog scene returned by the studio repair', async () => {
  const catalog = { ...sceneDraft(studioNarration), title: 'Confronto dei valori' };
  const onValidatedScene = vi.fn();
  generateStructuredOutputMock
    .mockResolvedValueOnce({ ...bubbleDraft, spec: { ...bubbleDraft.spec, callouts: [] } })
    .mockResolvedValueOnce(catalog)
    .mockResolvedValue(null);
  const result = await generateLessonScene({ ...studioRequest, onValidatedScene });
  expect(result).toMatchObject({
    kind: 'scene',
    scene: { type: 'concepts', title: catalog.title },
  });
  expect(onValidatedScene).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ title: catalog.title })
  );
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(2);
});

test.each([
  { name: 'geometry only', allowedSceneTypes: ['geometry', 'concepts'] },
  { name: 'no catalog alternative', allowedSceneTypes: ['geometry'] },
  { name: 'geometry and algorithm', allowedSceneTypes: ['algorithm', 'geometry', 'concepts'] },
] as const)('generates a plotted parabola with $name studios', async ({ allowedSceneTypes }) => {
  const first = 'Con i coefficienti [1, 0, 0] la parabola si apre verso l’alto.';
  const second = 'Con i coefficienti [-1,5; 0; 0] la concavità si inverte.';
  const narration = `${first} ${second}`;
  generateStructuredOutputMock.mockResolvedValueOnce({
    type: 'geometry',
    geometryStudio: {
      id: 'function-plot',
      spec: {
        family: 'quadratic',
        xRange: [-2, 2],
        yRange: [-4, 4],
        keyframes: [
          { at: 'b1', params: { a: 1, b: 0, c: 0 } },
          { at: 'b2', params: { a: -1.5, b: 0, c: 0 } },
        ],
      },
    },
  });
  expect(
    await generateLessonScene({
      ...italianStudioInput(narration),
      allowedSceneTypes,
    })
  ).toMatchObject({
    kind: 'scene',
    scene: {
      type: 'geometry',
      geometryStudio: { id: 'function-plot' },
      studioCues: [{ anchor: first }, { anchor: second }],
    },
  });
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(1);
  if (allowedSceneTypes.length === 1) {
    expect(generateStructuredOutputMock.mock.calls[0]?.[0].output.schema).toMatchObject({
      properties: { type: { const: 'geometry' } },
    });
  }
});

test('a rejected studio with no admitted catalog alternative retains a scene after one repair call', async () => {
  const narration = circleNarration;
  generateStructuredOutputMock.mockResolvedValueOnce(circleDraft);
  expect(
    await generateLessonScene({
      ...italianStudioInput(narration),
      allowedSceneTypes: ['geometry'],
    })
  ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(2);
});

test('repairs a rejected stationary beat once with the validator feedback and publishes the corrected scene', async () => {
  const first = 'Con i coefficienti [1, 0, 0] la parabola si apre verso l’alto.';
  const second = 'Con i coefficienti [-1, 0, 0] la concavità si inverte.';
  const narration = first + ' ' + second;
  const draft = (a: number) => ({
    type: 'geometry',
    geometryStudio: {
      id: 'function-plot',
      spec: {
        family: 'quadratic',
        xRange: [-2, 2],
        yRange: [-4, 4],
        keyframes: [
          { at: 'b1', params: { a: 1, b: 0, c: 0 } },
          { at: 'b2', params: { a, b: 0, c: 0 } },
        ],
      },
    },
  });
  const attribution = vi.fn();
  const onValidatedScene = vi.fn();
  generateStructuredOutputMock
    .mockImplementationOnce(async () => {
      attribution(currentWorkflowAiCallAttribution());
      return {
        ...draft(1),
        operandSources: [{ field: 'geometryStudio.spec.keyframes.1.params', quote: '[1, 0, 0]' }],
      };
    })
    .mockImplementationOnce(async request => {
      attribution(currentWorkflowAiCallAttribution(), request.prompt);
      return draft(-1);
    });
  const outcome = await generateLessonScene({
    ...italianStudioInput(narration),
    allowedSceneTypes: ['geometry', 'concepts'],
    onValidatedScene,
  });
  expect(outcome).toMatchObject({
    kind: 'scene',
    scene: {
      type: 'geometry',
      studioCues: [{ anchor: first }, { anchor: second }],
      geometryStudio: draft(-1).geometryStudio,
    },
  });
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(2);
  expect(onValidatedScene).toHaveBeenCalledTimes(1);
  expect(attribution).toHaveBeenNthCalledWith(
    2,
    { decisionId: attribution.mock.calls[0][0].decisionId, role: 'studio-repair' },
    expect.stringContaining('dead-stage')
  );
});

test('a valid but static circle uses the studio’s catalog fallback', async () => {
  const narration = circleNarration;
  generateStructuredOutputMock
    .mockResolvedValueOnce(circleDraft)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(sceneDraft(narration));
  expect(
    await generateLessonScene({
      ...italianStudioInput(narration),
      allowedSceneTypes: ['algorithm', 'geometry', 'concepts'],
    })
  ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(3);
});

test('keeps the catalog scene and joins the rejected stage size to its selection decision', async () => {
  const narration = circleNarration;
  generateStructuredOutputMock
    .mockResolvedValueOnce(circleDraft)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(sceneDraft(narration));
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    expect(
      await generateLessonScene({
        ...italianStudioInput(narration),
        allowedSceneTypes: ['geometry', 'concepts'],
      })
    ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
    const rejection = log.mock.calls.find(
      ([message]) => message === '[lesson-studio] reader layout rejected'
    )?.[1];
    expect(rejection).toMatchObject({
      decisionId: expect.any(String),
      width: expect.any(Number),
      height: expect.any(Number),
      checks: expect.arrayContaining(['dead-stage']),
    });
    expect(log).toHaveBeenCalledWith(
      '[lesson-studio] fallback',
      expect.objectContaining({ decisionId: rejection?.decisionId, reason: 'layout-gate' })
    );
  } finally {
    log.mockRestore();
  }
});

test('a stretched circle falls back to the plane studio’s catalog kind', async () => {
  const narration = circleNarration;
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      ...circleDraft,
      geometryStudio: {
        ...circleDraft.geometryStudio,
        spec: { ...circleDraft.geometryStudio.spec, scale: 'independent' },
      },
    })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(sceneDraft(narration));
  expect(
    await generateLessonScene({
      ...italianStudioInput(narration),
      allowedSceneTypes: ['algorithm', 'geometry', 'concepts', 'beforeafter'],
    })
  ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(3);
});

test('resolves exact narration anchors from phrase IDs', () => {
  expect(
    decodeStudioDraft(bubbleDraft, studioNarration, segmentStudioPhrases(studioNarration))
  ).toMatchObject({
    type: 'algorithm',
    studioCues: [{ anchor: 'Confrontiamo 4 e 3.' }, { anchor: 'I due valori si scambiano.' }],
  });
});

test('a numbered cue selects the second of two indistinguishable phrases', () => {
  const phrase = 'Ora confrontiamo questi valori.';
  const narration = `${phrase} ${phrase}`;
  const candidate = decodeStudioDraft(
    { ...bubbleDraft, spec: { ...bubbleDraft.spec, callouts: [{ at: 2, event: 'compare#1' }] } },
    narration,
    segmentStudioPhrases(narration)
  );
  expect(candidate).toBeDefined();
  if (!candidate) throw new Error('The selected occurrence was rejected');
  expect(candidate.studioCues).toEqual([{ anchor: phrase, occurrence: 1 }]);
  expect(studioReaderCues(candidate)).toEqual([1000]);
  expect(LessonSceneSchema.safeParse(candidate).success).toBe(true);
});

test('does not publish an internally valid sort with operands that contradict narration', async () => {
  const narration = 'Confrontiamo sette e otto. Il passaggio senza scambi conferma l’ordine.';
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      ...bubbleDraft,
      spec: { ...bubbleDraft.spec, input: [3, 4], callouts: [] },
    })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(sceneDraft(narration));
  expect(
    await generateLessonScene({
      ...studioRequest,
      lessonMarkdown: narration,
      studioNarration: narration,
    })
  ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
});

test.each([
  'Confrontiamo dodici e tredici. Il passaggio senza scambi conferma l’ordine.',
  'Partiamo dalla lista [3,4,5]. Un passaggio senza scambi conferma l’ordine.',
  'Partiamo con quattro e tre. Alla fine troviamo tre e quattro.',
])('keeps the full narrated initial array for %s', async narration => {
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      ...bubbleDraft,
      spec: { ...bubbleDraft.spec, input: [3, 4], callouts: [] },
    })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(sceneDraft(narration));
  expect(
    await generateLessonScene({
      ...studioRequest,
      lessonMarkdown: narration,
      studioNarration: narration,
    })
  ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
});

test('a heap construction passage cannot publish the extraction phase of heapsort', async () => {
  const narration = 'Costruiamo un max heap con [4, 3]. Il massimo arriva in cima.';
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      type: 'algorithm',
      studio: 'heap',
      operandsAt: 1,
      spec: { operation: 'sort', input: [4, 3], beats: [] },
    })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(sceneDraft(narration));
  expect(
    await generateLessonScene({
      ...studioRequest,
      lessonMarkdown: narration,
      studioNarration: narration,
    })
  ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
});

test.each([
  {
    narration:
      'Il risultato atteso è [3, 4]. Partiamo da [4, 3]. Scambiamo il primo e il secondo elemento.',
    input: [3, 4],
  },
  {
    narration:
      'Il risultato atteso è [3, 4]. Partiamo da [4, 3]. Scambiamo il primo e il secondo elemento.',
    input: [4, 3],
  },
  { narration: 'Vediamo i valori [3, 4]. Poi consideriamo anche [5, 6].', input: [5, 6] },
  { narration: 'Vediamo i valori [3, 4]. Poi consideriamo anche [5, 6].', input: [4, 5] },
  { narration: 'Il risultato atteso è [3, 4]. Vediamo come calcolarlo.', input: [3, 4] },
  { narration: 'Ecco l’array risultante: [3, 4]. Vediamo come calcolarlo.', input: [3, 4] },
  { narration: 'Partiamo da meno tre e quattro. Osserva cosa succede dopo.', input: [3, 4] },
])('falls back when $input is not unambiguously grounded in $narration', async ({
  narration,
  input,
}) => {
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      ...bubbleDraft,
      operandsAt: 1,
      spec: { ...bubbleDraft.spec, input, callouts: [] },
    })
    .mockResolvedValue(null);
  expect(
    await generateLessonScene({
      ...studioRequest,
      lessonMarkdown: narration,
      studioNarration: narration,
    })
  ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
});

test.each([
  'Partiamo da [3, 4]. Il risultato è [3, 4]. Il passaggio conferma l’ordine.',
  'Vediamo i valori [3, 4]. Poi consideriamo anche [5, 6].',
])('publishes the first cited list for %j', async narration => {
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      ...bubbleDraft,
      operandsAt: 1,
      spec: { ...bubbleDraft.spec, input: [3, 4], callouts: [] },
    })
    .mockResolvedValue(null);
  expect(
    await generateLessonScene({
      ...studioRequest,
      lessonMarkdown: narration,
      studioNarration: narration,
    })
  ).toMatchObject({
    kind: 'scene',
    scene: { type: 'algorithm', studio: { spec: { input: [3, 4] } } },
  });
});

test.each([
  {
    instruction: 'Non estraiamo il massimo: per ora osserviamo soltanto la costruzione.',
    operation: 'sort',
    type: 'concepts',
  },
  {
    instruction: 'Non estraiamo il massimo: per ora osserviamo soltanto la costruzione.',
    operation: 'build',
    type: 'algorithm',
  },
  {
    instruction: 'Estraiamo il massimo e ordiniamo i valori.',
    operation: 'sort',
    type: 'algorithm',
  },
  {
    instruction: 'Estraiamo il massimo e ordiniamo i valori.',
    operation: 'build',
    type: 'concepts',
  },
  {
    instruction: 'Ordiniamo i valori. Non estraiamo il massimo.',
    operation: 'sort',
    type: 'concepts',
  },
  {
    instruction: 'Ordiniamo i valori. Non estraiamo il massimo.',
    operation: 'build',
    type: 'concepts',
  },
  {
    instruction: 'Estraiamo il massimo. Non ordiniamo i valori.',
    operation: 'sort',
    type: 'algorithm',
  },
  {
    instruction: 'Heapsort uses a heap.',
    operation: 'sort',
    type: 'algorithm',
  },
])('publishes $type for heap $operation when narration says $instruction', async ({
  instruction,
  operation,
  type,
}) => {
  const narration = `Costruiamo un max heap con [4, 3]. ${instruction}`;
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      type: 'algorithm',
      studio: 'heap',
      operandsAt: 1,
      spec: { operation, input: [4, 3], beats: [] },
    })
    .mockResolvedValue(null);
  expect(
    await generateLessonScene({
      ...studioRequest,
      lessonMarkdown: narration,
      studioNarration: narration,
    })
  ).toMatchObject({
    kind: 'scene',
    scene: { type, ...(type === 'algorithm' ? { studio: { spec: { operation } } } : {}) },
  });
});

test('publishes a studio when the generated scene passes the geometry gate', async () => {
  const narration = 'Confrontiamo 3 e 4. Il passaggio senza scambi conferma l’ordine.';
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      ...bubbleDraft,
      operandsAt: 1,
      spec: { ...bubbleDraft.spec, input: [3, 4], callouts: [] },
    })
    .mockResolvedValueOnce(studioFallbackDraft);

  expect(
    await generateLessonScene({
      ...studioRequest,
      lessonMarkdown: narration,
      studioNarration: narration,
    })
  ).toMatchObject({
    kind: 'scene',
    scene: { type: 'algorithm' },
  });
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(1);
});

test('asks Terra on the standard tier and falls back when scene elements collide', async () => {
  generateStructuredOutputMock
    .mockResolvedValueOnce(bubbleDraft)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(studioFallbackDraft);
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    expect(await generateLessonScene(studioRequest)).toMatchObject({
      kind: 'scene',
      scene: { type: 'beforeafter' },
    });
    expect(log).toHaveBeenCalledWith(
      '[lesson-studio] fallback',
      expect.objectContaining({
        failedChecks: expect.arrayContaining(['overlap', 'min-gap']),
      })
    );
  } finally {
    log.mockRestore();
  }
  const [request] = generateStructuredOutputMock.mock.calls[0];
  expect(request.model).toEqual({
    provider: request.model.provider,
    model: request.model.provider === 'codex' ? 'gpt-6.1-terra' : 'openai/gpt-6.1-terra',
    reasoningEffort: 'low',
  });
});

const commonsSceneProposal = {
  type: 'image-annotate',
  concept: { target: 'Punto di fuga', en: 'Vanishing point' },
  targetWiki: 'it',
  query: 'perspective vanishing point',
};

test('the engine workflow sends authored Space 3D through its existing reader gate', async () => {
  const narration =
    'Il piano taglia il cubo in un quadrato. Il piano attraversa un angolo del cubo.';
  generateStructuredOutputMock.mockResolvedValueOnce({
    type: 'geometry',
    geometryStudio: {
      id: 'space-3d',
      spec: {
        title: 'Sezioni del cubo',
        layers: ['plane-section'],
        beats: [
          { at: 'b1', section: 'square', label: 'Quadrato' },
          { at: 'b2', section: 'triangle', label: 'Triangolo' },
        ],
      },
    },
  });
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const outcome = await generateLessonScene({
      ...italianStudioInput(narration),
      studioBeatPolicy: 'engine',
      allowedSceneTypes: ['geometry', 'concepts'],
    });
    expect(outcome).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
    expect(log).toHaveBeenCalledWith(
      '[lesson-studio] reader layout rejected',
      expect.objectContaining({ studio: 'space-3d', checks: ['min-gap'] })
    );
  } finally {
    log.mockRestore();
  }
  const [request] = generateStructuredOutputMock.mock.calls[0];
  expect(JSON.stringify(request.output.schema)).toContain('space-3d');
  expect(request.prompt).toContain('2. Il piano attraversa un angolo del cubo.');
});

const commonsThumbnail =
  'https://upload.wikimedia.org/wikipedia/commons/thumb/a/a1/Test.jpg/640px-Test.jpg';
const commonsSource = 'https://commons.wikimedia.org/wiki/File:Test.jpg';
const commonsNarration = 'Le linee parallele convergono in un punto di fuga.';
const illustratorInput = () => ({
  ...italianStudioInput(commonsNarration),
  allowedSceneTypes: ['geometry', 'concepts'] as const,
  allowedGeometryStudios: ['image-annotate'] as const,
  stageStudioImage: vi.fn(
    async ({ bytes, mediaType }: { bytes: Uint8Array; mediaType: string }) => ({
      byteSize: bytes.byteLength,
      mediaType,
      id: 'a'.repeat(64),
      hash: 'b'.repeat(64),
    })
  ),
});

test('the configured bank graph route selects Kruskal with no Commons lookup', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'images,graph,graph-bank');
  const orderedEdges = 'archi in ordine di costo: (B, C), (A, B); poi (A, C) e infine (C, D)';
  const passage = `Eseguiamo Kruskal sul grafo non orientato con questi ${orderedEdges}.`;
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  let sourceRole: string | undefined;
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      type: 'geometry',
      geometryStudio: {
        id: 'graph',
        spec: {
          algorithm: { kind: 'kruskal' },
          nodes: ['A', 'B', 'C', 'D'].map(id => ({ id, label: id })),
          edges: [
            { from: 'B', to: 'C' },
            { from: 'A', to: 'B' },
            { from: 'A', to: 'C' },
            { from: 'C', to: 'D' },
          ],
        },
      },
      operandSources: [
        { field: 'geometryStudio.spec.algorithm.kind', quote: 'Kruskal' },
        { field: 'geometryStudio.spec.edges', quote: orderedEdges },
      ],
    })
    .mockImplementationOnce(async () => {
      sourceRole = currentWorkflowAiCallAttribution()?.role;
      return { assessment: 'matches' };
    });
  const outcome = await generateLessonScene({
    ...italianStudioInput(passage),
    studioBeatPolicy: 'engine',
    allowedSceneTypes: ['geometry', 'concepts'],
    stageStudioImage: illustratorInput().stageStudioImage,
  });
  expect(outcome).toMatchObject({
    kind: 'scene',
    scene: {
      geometryStudio: { id: 'graph', spec: { algorithm: { kind: 'kruskal' } } },
    },
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(2);
  expect(generateStructuredOutputMock.mock.calls[0][0]).toMatchObject({
    output: { name: 'lesson_bank_graph_selection' },
  });
  expect(sourceRole).toBe('studio-selection');
});

test.each([
  { assessment: 'matches', expected: 'geometry' },
  { assessment: 'incomplete-input', expected: 'concepts' },
  { assessment: 'ambiguous', expected: 'concepts' },
])('the bank source review controls topological selection ($assessment)', async ({
  assessment,
  expected,
}) => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'graph,graph-bank');
  const passage = 'Calcoliamo l’ordinamento topologico del grafo con archi A → B e B → C.';
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      type: 'geometry',
      geometryStudio: {
        id: 'graph',
        spec: {
          algorithm: { kind: 'topo-sort' },
          nodes: ['A', 'B', 'C'].map(id => ({ id, label: id })),
          edges: [
            { from: 'A', to: 'B', directed: true },
            { from: 'B', to: 'C', directed: true },
          ],
        },
      },
      operandSources: [
        { field: 'geometryStudio.spec.algorithm.kind', quote: 'ordinamento topologico' },
        { field: 'geometryStudio.spec.edges.0', quote: 'A → B' },
        { field: 'geometryStudio.spec.edges.1', quote: 'B → C' },
      ],
    })
    .mockResolvedValueOnce({ assessment })
    .mockResolvedValueOnce(sceneDraft(passage));
  const outcome = await generateLessonScene({
    ...italianStudioInput(passage),
    studioBeatPolicy: 'engine',
    allowedSceneTypes: ['geometry', 'concepts'],
  });
  expect(outcome).toMatchObject({
    kind: 'scene',
    scene:
      expected === 'geometry'
        ? { type: expected, geometryStudio: { spec: { topologicalReadout: 'dependency-order' } } }
        : { type: expected },
  });
  expect(generateStructuredOutputMock.mock.calls[1][0]).toMatchObject({
    output: { name: 'lesson_bank_graph_source_review' },
    prompt: expect.stringContaining(passage),
  });
  expect(generateStructuredOutputMock.mock.calls.map(([request]) => request.output.name)).toEqual(
    expected === 'geometry'
      ? ['lesson_bank_graph_selection', 'lesson_bank_graph_source_review']
      : [
          'lesson_bank_graph_selection',
          'lesson_bank_graph_source_review',
          'lesson_studio_selection',
        ]
  );
});

test(
  'a v24 run keeps the same model requests as the bank-disabled v28 run',
  async () => {
    const registry = readProductionRegistry();
    const workflowId = 'lesson-generation';
    const [previous, bankDisabled] = [24, 28].map(version => {
      const boundary = workflowContracts
        .find(set => set.version === version)
        ?.current.find(entry => entry.workflowId === workflowId);
      if (!boundary) throw new Error(`Expected the v${version} lesson workflow`);
      return boundary;
    });
    const checkpointStep = vi.fn<WorkflowStepRunnerStore['checkpointStep']>(async () => ({
      status: 'checkpointed',
      transientEvents: [],
    }));
    const store: WorkflowStepRunnerStore = {
      checkpointStep,
      cancellation: { releaseClaim: vi.fn() },
      recordAiUsage: vi.fn(),
      providerEffects: { getResult: vi.fn(), recordResult: vi.fn(async ({ output }) => output) },
      steps: {
        heartbeat: vi.fn(async () => ({
          status: 'renewed',
          leaseExpiresAt: '2026-11-19T00:00:00Z',
        })),
        recordDefinitionUnavailable: vi.fn(),
        recordFailure: vi.fn(async () => ({ status: 'failed', transientEvents: [] })),
      },
    };
    async function capture(setting: string, definitionHash: string) {
      const definition = registry.resolve(workflowId, definitionHash);
      if (!definition) throw new Error('Expected the registered lesson workflow');
      const nodeId = [...indexWorkflowNodes(definition)].find(
        ([, { node }]) => node.id === 'render-scene'
      )?.[0];
      if (!nodeId) throw new Error('Expected the render-scene step');
      const { maxAttempts, timeoutMs } = definition.executionDefaults;
      vi.stubEnv('LESSON_STUDIOS_ENABLED', setting);
      generateStructuredOutputMock.mockClear();
      generateStructuredOutputMock
        .mockResolvedValueOnce({ type: 'catalog' })
        .mockResolvedValueOnce(sceneDraft(commonsNarration));
      const result = await runWorkflowStepClaim({
        registry,
        store,
        services: { generateScene: generateLessonScene, now: () => '2026-11-18T00:00:00Z' },
        claim: {
          kind: 'step',
          workflowId,
          definitionHash,
          definitionHashVersion: definition.definitionHashVersion,
          nodeDefinitionId: nodeId,
          nodeInstanceId: nodeId,
          attemptNumber: 1,
          fencingToken: '1',
          maxAttempts,
          timeoutMs,
          leaseExpiresAt: '2026-11-19T00:00:00Z',
          retryFeedback: '',
          runId: '11111111-1111-4111-8111-111111111111',
          userId: 'learner',
          workerId: 'worker',
          stepPolicies: {
            [nodeId]: { config: definition.executionDefaults, maxAttempts, timeoutMs },
          },
          stepPoliciesVersion: 1,
          input: {
            userId: 'learner',
            projectId: 'project',
            sectionId: 'lesson',
            contextFingerprint: 'b'.repeat(64),
            lessonMarkdown: commonsNarration,
            studioNarration: commonsNarration,
            studioLanguage: 'it-IT',
            sectionTitle: 'Prospettiva',
            sectionDescription: '',
            plan: {
              slotId: 'studio',
              visualType: 'lesson_scene',
              complexity: 'simple',
              title: 'Prospettiva',
              interactionLevel: 'none',
              requiresDepiction: false,
              concept: 'Prospettiva',
              anchorHeading: '',
              pedagogicalGoal: 'Illustrare un punto di fuga',
              altText: 'Punto di fuga',
              visualDirection: 'Mostra la convergenza',
              reason: 'Relazione geometrica',
              factualRequirements: [],
              coverage: 'complete_synthesis',
              coverageRationale: 'Intero brano',
            },
          },
        },
      });
      expect(result.status).toBe('checkpointed');
      return generateStructuredOutputMock.mock.calls.map(([{ output, prompt, system }]) =>
        JSON.stringify({ output, prompt, system })
      );
    }
    const disabled = await capture('images,graph', bankDisabled.definitionHash);
    expect(disabled).toHaveLength(2);
    expect(disabled[0]).toContain('lesson_image_subject');
    expect(disabled[0]).not.toContain('rejecting cycles in Kruskal');
    expect(await capture('images,graph,graph-bank', previous.definitionHash)).toEqual(disabled);
  },
  DURABLE_SCENE_TEST_TIMEOUT_MS
);

test.each([
  undefined,
  'images',
  'image-annotate',
])('offers only annotated images with LESSON_STUDIOS_ENABLED=%s', async setting => {
  vi.stubEnv('LESSON_STUDIO_SELECTION_ENABLED', undefined);
  vi.stubEnv('LESSON_STUDIOS_ENABLED', setting);
  const input = illustratorInput();
  const calls: ReturnType<typeof currentWorkflowAiCallAttribution>[] = [];
  const answers = [{ type: 'catalog' }, sceneDraft(commonsNarration)];
  generateStructuredOutputMock.mockImplementation(async () => {
    calls.push(currentWorkflowAiCallAttribution());
    return answers.shift();
  });
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);

  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const outcome = await generateLessonScene({
      ...input,
      studioBeatPolicy: 'engine',
      allowedSceneTypes: ['algorithm', 'geometry', 'concepts'],
    });
    expect(outcome).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
    expect(log).toHaveBeenCalledWith('[lesson-studio] catalog selected', {
      decisionId: calls[0]?.decisionId,
      reason: 'image-subject-decision',
      sceneType: 'concepts',
    });
  } finally {
    log.mockRestore();
  }
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(2);
  const [request] = generateStructuredOutputMock.mock.calls[0];
  expect(request.output.name).toBe('lesson_image_subject');
  const schema = JSON.stringify(request.output.schema);
  expect(schema).toContain('image-annotate');
  expect(schema).not.toMatch(
    /iconQueries|array-algorithm|function-plot|space-3d|geometryStudio|"music"/u
  );
  expect(request.system).toContain('concrete subject');
  expect(request.system).not.toMatch(
    /ICON SEARCH|complete operand list|array-algorithm|Dijkstra|geometryStudio/u
  );
  expect(generateStructuredOutputMock.mock.calls[1][0].output.name).toBe('lesson_scene');
  expect(calls).toEqual([
    { decisionId: expect.any(String), role: 'studio-selection' },
    { decisionId: calls[0]?.decisionId, role: 'catalog-fallback' },
  ]);
  expect(fetch).not.toHaveBeenCalled();
  expect(input.stageStudioImage).not.toHaveBeenCalled();
});

test('offers the opted-in engine studio without the other trace schemas', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'array-algorithm');
  const narration = 'Il bubble sort confronta due elementi vicini.';
  generateStructuredOutputMock.mockResolvedValueOnce({
    type: 'algorithm',
    studio: 'array-algorithm',
    inputMode: 'example',
    spec: { algorithm: 'bubble' },
    operandSources: [{ field: 'spec.algorithm', quote: 'bubble sort' }],
  });
  expect(
    await generateLessonScene({
      ...italianStudioInput(narration),
      studioBeatPolicy: 'engine',
      allowedSceneTypes: ['algorithm', 'geometry', 'concepts'],
    })
  ).toMatchObject({ kind: 'scene', scene: { type: 'algorithm' } });
  const [request] = generateStructuredOutputMock.mock.calls[0];
  expect(request.output.name).toBe('lesson_studio_selection');
  const schema = JSON.stringify(request.output.schema);
  expect(schema).toContain('inputMode');
  expect(schema).not.toMatch(/"heap"|"graph"|"function-plot"|"plane"|"music"/u);
});

test('the explicit list supersedes the legacy all-studio switch and rejects an unoffered draft', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'heap');
  generateStructuredOutputMock
    .mockResolvedValueOnce(bubbleDraft)
    .mockResolvedValueOnce(sceneDraft(studioNarration));
  const result = await generateLessonScene(studioRequest);
  expect(result).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(2);
  const [request] = generateStructuredOutputMock.mock.calls[0];
  expect(JSON.stringify(request.output.schema)).toContain('"heap"');
  expect(JSON.stringify(request.output.schema)).not.toContain('array-algorithm');
  expect(request.system).not.toContain('array-algorithm');
  const [catalogRequest] = generateStructuredOutputMock.mock.calls[1];
  expect(JSON.stringify(catalogRequest.output.schema)).toMatch(/beforeafter.*concepts/u);
});

function mockIllustrationFetch(media: Response, license = 'Public domain') {
  const fetch = vi.fn(async (url: URL) => {
    if (url.hostname === 'upload.wikimedia.org') return media;
    const pages = [
      {
        title: 'File:Test.jpg',
        imageinfo: [
          {
            descriptionurl: commonsSource,
            thumburl: commonsThumbnail,
            mime: 'image/jpeg',
            thumbwidth: 640,
            thumbheight: 500,
            extmetadata: {
              Artist: { value: 'Author' },
              LicenseShortName: { value: license },
            },
          },
        ],
      },
    ];
    return Response.json({ query: url.searchParams.has('gsrsearch') ? { pages } : {} });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const imageFitCases = (() => {
  const fixture = process.env.NOUS_WHITEBOARD_IMAGE_CONTROLS_FILE;
  if (fixture) {
    const schema = z.array(z.object({ id: z.string(), passage: z.string(), expected: z.string() }));
    const cases = schema
      .parse(JSON.parse(readFileSync(fixture, 'utf8')))
      .filter(item => item.expected === 'image-fit');
    if (cases.length !== 6) throw new Error('Expected six frozen image controls.');
    return cases;
  }
  return [
    { id: 'doppini', passage: 'La fotografia mostra come sono avvolte le coppie dei conduttori.' },
    { id: 'fibra', passage: 'La luce attraversa un dispositivo con una fibra ottica.' },
    { id: 'retina', passage: 'La sezione mostra il cristallino e le cellule della retina.' },
    { id: 'prensione', passage: 'L’immagine mostra come il bambino tiene un oggetto nella mano.' },
    { id: 'orecchio', passage: 'La figura mostra la struttura dell’orecchio del neonato.' },
    {
      id: 'vocali',
      passage: 'La figura mostra come si muovono la lingua e la mandibola per produrre le vocali.',
    },
  ];
})();

test.each(imageFitCases)('offers image first for the protected control $id', async ({
  passage,
}) => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'images,graph,diagram');
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: true })
    .mockResolvedValueOnce({ type: 'catalog' })
    .mockResolvedValueOnce({ route: 'other', reason: 'unsupported' })
    .mockResolvedValueOnce(sceneDraft(passage));

  await generateLessonScene({
    ...whiteboardInput,
    lessonMarkdown: passage,
    studioNarration: passage,
    stageStudioImage: illustratorInput().stageStudioImage,
  });

  expect(whiteboardRoles().slice(0, 3)).toEqual([
    'lesson_specialist_claim',
    'lesson_image_subject',
    'lesson_whiteboard_extraction',
  ]);
  expect(whiteboardRoles().filter(name => name === 'lesson_image_subject')).toHaveLength(1);
  expect(JSON.parse(generateStructuredOutputMock.mock.calls[2][0].prompt).imageUnavailable).toBe(
    true
  );
});

test.each([
  { label: 'explicit image fit', claim: { studio: 'none', imageFit: true } },
  { label: 'omitted image fit', claim: { studio: 'none' } },
])('keeps a confident image with $label and never asks for a diagram', async ({ claim }) => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'images,graph,diagram');
  const raster = createCanvas(7, 3).toBuffer('image/png');
  mockIllustrationFetch(new Response(new Uint8Array(raster)));
  generateStructuredOutputMock
    .mockResolvedValueOnce(claim)
    .mockResolvedValueOnce(commonsSceneProposal)
    .mockResolvedValueOnce({
      chosen: 1,
      annotation: {
        subjectFit: 'main-subject',
        title: 'Punto di fuga',
        alt: 'Linee convergenti',
        beats: [
          { at: 'b1', anchorQuote: 'punto di fuga', region: { x: 0.25, y: 0, w: 0.5, h: 1 } },
        ],
      },
    })
    .mockResolvedValue(sceneDraft(illustratorInput().lessonMarkdown));
  const onValidatedScene = vi.fn();

  await expect(
    generateLessonScene({
      ...illustratorInput(),
      allowedGeometryStudios: ['graph', 'image-annotate', 'diagram'],
      studioBeatPolicy: 'engine',
      onValidatedScene,
    })
  ).resolves.toMatchObject({ kind: 'scene', scene: { geometryStudio: { id: 'image-annotate' } } });
  expect(whiteboardRoles()).toEqual([
    'lesson_specialist_claim',
    'lesson_image_subject',
    'lesson_image_annotation',
  ]);
  expect(onValidatedScene).toHaveBeenCalledTimes(1);
});

test.each([
  'skip',
  'invalid',
  'unavailable',
] as const)('enabling graph-bank preserves the image route when bank selection returns %s', async bankOutcome => {
  const raster = createCanvas(7, 3).toBuffer('image/png');
  const generate = async (setting: string) => {
    vi.stubEnv('LESSON_STUDIOS_ENABLED', setting);
    generateStructuredOutputMock.mockClear();
    generateStructuredOutputMock.mockImplementation(async ({ output }) => {
      if (output.name === 'lesson_bank_graph_selection') {
        if (bankOutcome === 'unavailable') throw new TypeError('Provider request failed');
        if (bankOutcome === 'invalid') return { type: 'geometry' };
        return { type: 'skip' };
      }
      if (output.name === 'lesson_image_subject') return commonsSceneProposal;
      if (output.name === 'lesson_image_annotation')
        return {
          chosen: 1,
          annotation: {
            subjectFit: 'main-subject',
            title: 'Punto di fuga',
            alt: 'Linee convergenti',
            beats: [
              { at: 'b1', anchorQuote: 'punto di fuga', region: { x: 0.25, y: 0, w: 0.5, h: 1 } },
            ],
          },
        };
      throw new Error(`Unexpected scene request: ${output.name}`);
    });
    mockIllustrationFetch(new Response(new Uint8Array(raster)));
    const input = {
      ...illustratorInput(),
      studioBeatPolicy: 'engine' as const,
      allowedGeometryStudios: ['graph', 'image-annotate'] as const,
    };
    const result = await generateLessonScene(input);
    expect(result).toMatchObject({
      kind: 'scene',
      scene: { type: 'geometry', geometryStudio: { id: 'image-annotate' } },
    });
    expect(input.stageStudioImage).toHaveBeenCalledOnce();
    const imageRequests = generateStructuredOutputMock.mock.calls
      .map(([request]) => request)
      .filter(({ output }) =>
        ['lesson_image_subject', 'lesson_image_annotation'].includes(output.name)
      );
    expect(imageRequests).toHaveLength(2);
    return {
      result,
      imageRequests: imageRequests.map(request => ({ ...request, signal: undefined })),
    };
  };
  const baseline = await generate('images,graph');
  expect(await generate('images,graph,graph-bank')).toEqual(baseline);
});

test('a provider transport failure during Commons-only selection remains retryable', async () => {
  const input = { ...illustratorInput(), commonsOrTextOnly: true, allowTextFallback: true };
  const error = new TypeError('fetch failed');
  generateStructuredOutputMock
    .mockRejectedValueOnce(error)
    .mockResolvedValueOnce({ type: 'catalog' });
  await expect(generateLessonScene(input)).rejects.toBe(error);
  await expect(generateLessonScene(input)).resolves.toEqual({ kind: 'text' });
});

test('a stalled Commons request releases the step to the catalog within five seconds', async () => {
  vi.useFakeTimers();
  const input = illustratorInput();
  const stopped: AbortSignal[] = [];
  const fetch = vi.fn((_url: URL, request?: RequestInit) => {
    const signal = request?.signal;
    if (!signal) throw new Error('Commons lookup needs the retrieval signal');
    return new Promise<Response>((_, reject) => {
      signal.addEventListener(
        'abort',
        () => {
          stopped.push(signal);
          reject(signal.reason);
        },
        { once: true }
      );
    });
  });
  vi.stubGlobal('fetch', fetch);
  generateStructuredOutputMock
    .mockResolvedValueOnce(commonsSceneProposal)
    .mockResolvedValueOnce(sceneDraft(commonsNarration));
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const scene = generateLessonScene(input);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(stopped).toHaveLength(3);
    await expect(scene).resolves.toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
    expect(input.signal.aborted).toBe(false);
    expect(input.stageStudioImage).not.toHaveBeenCalled();
    const offered = log.mock.calls.find(([event]) => event === '[lesson-studio] offered')?.[1];
    expect(offered).toEqual(
      expect.objectContaining({
        decisionId: expect.any(String),
        offered: expect.arrayContaining(['image-annotate']),
      })
    );
    expect(log).toHaveBeenCalledWith('[lesson-studio] proposed', {
      decisionId: offered.decisionId,
      studio: 'image-annotate',
      targetWiki: commonsSceneProposal.targetWiki,
    });
    expect(log).toHaveBeenCalledWith(
      '[lesson-studio] Commons retrieval',
      expect.objectContaining({
        decisionId: offered.decisionId,
        durationMs: expect.any(Number),
      })
    );
    expect(log).toHaveBeenCalledWith(
      '[lesson-studio] fallback',
      expect.objectContaining({
        decisionId: offered.decisionId,
        studio: 'image-annotate',
        reason: 'commons-retrieval-timeout',
      })
    );
  } finally {
    vi.useRealTimers();
    log.mockRestore();
  }
});

test('a completed preview reaches vision even when another preview uses the remaining deadline', async () => {
  vi.useFakeTimers();
  const input = illustratorInput();
  const raster = createCanvas(7, 3).toBuffer('image/png');
  const fixture = mockIllustrationFetch(new Response(new Uint8Array(raster)));
  const slowThumb = commonsThumbnail.replaceAll('Test.jpg', 'Slow.jpg');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL, { signal }: RequestInit) => {
      if (url.href === slowThumb) {
        return new Promise<Response>((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      const response = await fixture(url);
      if (!url.searchParams.has('gsrsearch')) return response;
      const payload = await response.json();
      const first = payload.query.pages[0];
      const slow = {
        ...first,
        title: 'File:Slow.jpg',
        imageinfo: [
          {
            ...first.imageinfo[0],
            descriptionurl: commonsSource.replace('Test.jpg', 'Slow.jpg'),
            thumburl: slowThumb,
          },
        ],
      };
      return Response.json({ query: { pages: [first, slow] } });
    })
  );
  generateStructuredOutputMock
    .mockResolvedValueOnce(commonsSceneProposal)
    .mockRejectedValueOnce(new TypeError('vision transport failed'))
    .mockResolvedValueOnce(sceneDraft(commonsNarration));
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const pending = generateLessonScene(input);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(pending).resolves.toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
    expect(generateStructuredOutputMock.mock.calls[1][0].images).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(
      '[lesson-studio] fallback',
      expect.objectContaining({
        reason: 'commons-vision-failed',
      })
    );
    expect(input.stageStudioImage).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    log.mockRestore();
  }
});

test.each([
  {
    studioLanguage: 'English',
    wiki: 'simple',
    narration: 'Parallel lines converge at a vanishing point.',
    title: 'Vanishing point',
    alt: 'Lines converging toward the center',
  },
  {
    studioLanguage: 'English',
    wiki: 'en',
    narration: 'Parallel lines converge at a vanishing point.',
    title: 'Vanishing point',
    alt: 'Lines converging toward the center',
  },
  {
    studioLanguage: 'Español',
    wiki: 'es',
    narration: 'Las líneas paralelas convergen en un punto de fuga.',
    title: 'Punto de fuga',
    alt: 'Líneas que convergen hacia el centro',
  },
  {
    studioLanguage: 'Italiano',
    wiki: 'it',
    narration: commonsNarration,
    title: 'Punto di fuga',
    alt: 'Linee che convergono verso il centro',
  },
])('stages an annotated Commons image for $studioLanguage narration using the $wiki edition', async ({
  studioLanguage,
  wiki,
  narration,
  title,
  alt,
}) => {
  const input = {
    ...illustratorInput(),
    studioLanguage,
    studioNarration: narration,
    lessonMarkdown: narration,
  };
  const raster = createCanvas(7, 3).toBuffer('image/png');
  const fetch = mockIllustrationFetch(new Response(new Uint8Array(raster)));
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      ...commonsSceneProposal,
      concept: { target: title, en: 'Vanishing point' },
      targetWiki: wiki,
    })
    .mockResolvedValueOnce({
      chosen: 1,
      annotation: {
        subjectFit: 'main-subject',
        title,
        alt,
        beats: [
          {
            at: 'b1',
            anchorQuote: title.toLowerCase(),
            label: title,
            region: { x: 0.25, y: 0, w: 0.5, h: 1 },
          },
        ],
      },
    })
    .mockResolvedValue(sceneDraft(narration));

  await expect(generateLessonScene(input)).resolves.toMatchObject({
    kind: 'scene',
    scene: {
      geometryStudio: {
        id: 'image-annotate',
        spec: { title, alt, beats: [{ label: title }] },
      },
    },
  });
  const articles = fetch.mock.calls
    .map(([url]) => url)
    .filter(url => url.searchParams.get('list') === 'search')
    .map(url => [url.hostname, url.searchParams.get('srsearch')]);
  const englishArticle = ['en.wikipedia.org', 'Vanishing point'];
  expect(articles).toEqual(
    wiki === 'en' ? [englishArticle] : [[`${wiki}.wikipedia.org`, title], englishArticle]
  );
  expect(input.stageStudioImage).toHaveBeenCalledOnce();
});

test('a chosen Commons thumbnail is read once and staged with actual raster dimensions and credit', async () => {
  const input = {
    ...illustratorInput(),
    allowedGeometryStudios: [
      'graph',
      'function-plot',
      'plane',
      'trajectories',
      'space-3d',
      'image-annotate',
      'music',
    ] as const,
  };
  const raster = createCanvas(7, 3).toBuffer('image/png');
  const fetch = mockIllustrationFetch(new Response(new Uint8Array(raster)));
  generateStructuredOutputMock.mockResolvedValueOnce(commonsSceneProposal).mockResolvedValueOnce({
    chosen: 1,
    annotation: {
      subjectFit: 'main-subject',
      title: 'Punto di fuga',
      alt: 'Linee convergenti',
      beats: [{ at: 'b1', anchorQuote: 'punto di fuga', region: { x: 0.25, y: 0, w: 0.5, h: 1 } }],
    },
  });
  expect(await generateLessonScene(input)).toMatchObject({
    kind: 'scene',
    scene: {
      type: 'geometry',
      geometryStudio: {
        id: 'image-annotate',
        asset: { id: 'a'.repeat(64) },
        spec: {
          image: {
            width: 7,
            height: 3,
            source: commonsSource,
            author: 'Author',
            license: 'Public domain',
          },
        },
      },
    },
  });
  expect(input.stageStudioImage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ mediaType: 'image/png' })
  );
  expect(fetch.mock.calls.filter(([url]) => url.hostname === 'upload.wikimedia.org')).toHaveLength(
    1
  );
  const [request] = generateStructuredOutputMock.mock.calls[1];
  expect(request.images).toEqual([expect.stringMatching(/^data:image\/png;base64,/u)]);
  expect(request.prompt).toContain(JSON.stringify(['File:Test.jpg']));
  expect(request.system).toMatch(/complex multi-part diagrams.*must include beats/u);
  expect(request.system).toMatch(/printed labels.*different language.*label.*lesson language/u);
  expect(request.system).toContain('beats: [] only for simple, self-evident single-subject');
  expect(request.system).toMatch(/exact and unique quotation within its numbered phrase/u);
  expect(request.system).toContain('actual number of the phrase containing anchorQuote');
});

test.each([
  { license: 'Public domain', status: 200, reason: 'commons-no-confident-pick', vision: true },
  { license: '', status: 200, reason: 'commons-no-eligible-candidate', vision: false },
  { license: 'Public domain', status: 429, reason: 'commons-thumbnail-failed', vision: false },
])('a Commons rejection uses the catalog without staging ($reason)', async ({
  license,
  status,
  reason,
  vision,
}) => {
  const input = illustratorInput();
  const raster = createCanvas(7, 3).toBuffer('image/png');
  mockIllustrationFetch(new Response(new Uint8Array(raster), { status }), license);
  generateStructuredOutputMock.mockResolvedValueOnce(commonsSceneProposal);
  if (vision)
    generateStructuredOutputMock.mockResolvedValueOnce({
      chosen: null,
      annotation: null,
      rejections: [{ candidate: 1, reason: 'target-not-visible' }],
    });
  generateStructuredOutputMock.mockResolvedValueOnce(sceneDraft(commonsNarration));
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    expect(await generateLessonScene(input)).toMatchObject({
      kind: 'scene',
      scene: { type: 'concepts' },
    });
    expect(input.stageStudioImage).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      '[lesson-studio] fallback',
      expect.objectContaining({
        studio: 'image-annotate',
        decisionId: expect.any(String),
        reason,
      })
    );
    expect(generateStructuredOutputMock).toHaveBeenCalledTimes(vision ? 3 : 2);
    if (vision) {
      const decision = log.mock.calls.find(([event]) => event === '[lesson-studio] proposed')?.[1];
      expect(log).toHaveBeenCalledWith('[lesson-studio] Commons candidate rejected', {
        decisionId: decision?.decisionId,
        source: commonsSource,
        reason: 'target-not-visible',
      });
    }
  } finally {
    log.mockRestore();
  }
});

test.each(
  commonsVisionGold.filter(gold => gold.only)
)('keeps the catalog when the selector declines the $id distractors', async ({
  it,
  en,
  phrases,
}) => {
  const narration = phrases.join(' ');
  const input = illustratorInput();
  const raster = createCanvas(7, 3).toBuffer('image/png');
  mockIllustrationFetch(new Response(new Uint8Array(raster)));
  const calls: ReturnType<typeof currentWorkflowAiCallAttribution>[] = [];
  const answers = [
    { type: 'image-annotate', concept: { target: it, en }, targetWiki: 'it', query: en },
    { chosen: null, annotation: null },
    sceneDraft(narration),
  ];
  generateStructuredOutputMock.mockImplementation(async () => {
    calls.push(currentWorkflowAiCallAttribution());
    return answers.shift();
  });
  expect(
    await generateLessonScene({ ...input, studioNarration: narration, lessonMarkdown: narration })
  ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(input.stageStudioImage).not.toHaveBeenCalled();
  expect(calls).toEqual([
    { decisionId: expect.any(String), role: 'studio-selection' },
    { decisionId: calls[0]?.decisionId, role: 'studio-selection' },
    { decisionId: calls[0]?.decisionId, role: 'catalog-fallback' },
  ]);
});

test('does not stage a Commons image that shows only an example of nervous-system development', async () => {
  const narration =
    'Motor control changes as the nervous system develops. The cortex begins to take on functions handled by deeper structures. A newborn grasping a finger is one example.';
  const input = {
    ...illustratorInput(),
    lessonMarkdown: narration,
    studioNarration: narration,
    studioLanguage: 'English',
  };
  const raster = createCanvas(7, 3).toBuffer('image/png');
  mockIllustrationFetch(new Response(new Uint8Array(raster)));
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      type: 'image-annotate',
      concept: { target: 'Grasp reflex', en: 'Grasp reflex' },
      targetWiki: 'en',
      query: 'newborn grasp reflex',
    })
    .mockResolvedValueOnce({
      chosen: 1,
      annotation: {
        subjectFit: 'incidental',
        title: 'Grasp reflex',
        alt: 'A newborn wraps its fingers around an adult finger',
        beats: [],
      },
    })
    .mockResolvedValueOnce(sceneDraft(narration));

  await expect(generateLessonScene(input)).resolves.toMatchObject({
    kind: 'scene',
    scene: { type: 'concepts' },
  });
  expect(input.stageStudioImage).not.toHaveBeenCalled();
});

test('a suitable Commons picture can play without annotation beats', async () => {
  const input = illustratorInput();
  const raster = createCanvas(7, 3).toBuffer('image/png');
  mockIllustrationFetch(new Response(new Uint8Array(raster)));
  generateStructuredOutputMock.mockResolvedValueOnce(commonsSceneProposal).mockResolvedValueOnce({
    chosen: 1,
    annotation: {
      subjectFit: 'main-subject',
      title: 'Punto di fuga',
      alt: 'Linee convergenti',
      beats: [],
    },
  });
  expect(await generateLessonScene(input)).toMatchObject({
    kind: 'scene',
    scene: {
      type: 'geometry',
      autoplay: false,
      studioCues: [],
      geometryStudio: { id: 'image-annotate', spec: { beats: [] } },
    },
  });
  expect(input.stageStudioImage).toHaveBeenCalledOnce();
});

test('a nonempty annotation without visible marks uses the catalog', async () => {
  const input = illustratorInput();
  const raster = createCanvas(7, 3).toBuffer('image/png');
  mockIllustrationFetch(new Response(new Uint8Array(raster)));
  generateStructuredOutputMock
    .mockResolvedValueOnce(commonsSceneProposal)
    .mockResolvedValueOnce({
      chosen: 1,
      annotation: {
        subjectFit: 'main-subject',
        title: 'Punto di fuga',
        alt: 'Linee convergenti',
        beats: [{ at: 'b1', anchorQuote: 'punto di fuga' }],
      },
    })
    .mockResolvedValueOnce(sceneDraft(commonsNarration));
  expect(await generateLessonScene(input)).toMatchObject({
    kind: 'scene',
    scene: { type: 'concepts' },
  });
  expect(input.stageStudioImage).not.toHaveBeenCalled();
});

test('a Commons label that cannot fit uses the catalog with the measured stage and decision ID', async () => {
  const narration = 'Le linee parallele convergono nello stesso punto di fuga.';
  const input = { ...illustratorInput(), lessonMarkdown: narration, studioNarration: narration };
  const raster = createCanvas(7, 3).toBuffer('image/png');
  mockIllustrationFetch(new Response(new Uint8Array(raster)));
  generateStructuredOutputMock
    .mockResolvedValueOnce(commonsSceneProposal)
    .mockResolvedValueOnce({
      chosen: 1,
      annotation: {
        subjectFit: 'main-subject',
        title: 'Punto di fuga',
        alt: 'Linee convergenti',
        beats: [{ at: 'b1', anchorQuote: narration, label: narration }],
      },
    })
    .mockResolvedValueOnce(sceneDraft(narration));
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    expect(await generateLessonScene(input)).toMatchObject({
      kind: 'scene',
      scene: { type: 'concepts' },
    });
    expect(input.stageStudioImage).not.toHaveBeenCalled();
    const rejection = log.mock.calls.find(
      ([event]) => event === '[lesson-studio] reader layout rejected'
    );
    expect(rejection?.[1]).toMatchObject({
      studio: 'image-annotate',
      decisionId: expect.any(String),
      width: expect.any(Number),
      height: expect.any(Number),
      checks: ['label-placement'],
    });
    expect(log).toHaveBeenCalledWith(
      '[lesson-studio] fallback',
      expect.objectContaining({
        decisionId: rejection?.[1].decisionId,
        reason: 'commons-layout-rejected',
        failedChecks: ['label-placement'],
      })
    );
  } finally {
    log.mockRestore();
  }
});

test('an out-of-range phrase ID uses the declared catalog fallback', async () => {
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      ...bubbleDraft,
      spec: { ...bubbleDraft.spec, callouts: [{ at: 99, event: 'swap#1' }] },
    })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(studioFallbackDraft);
  expect(await generateLessonScene(studioRequest)).toMatchObject({
    kind: 'scene',
    scene: { type: 'beforeafter' },
  });
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(3);
  const fallbackSchema = z.fromJSONSchema(
    generateStructuredOutputMock.mock.calls[2][0].output.schema
  );
  expect(fallbackSchema.safeParse(bubbleDraft).success).toBe(false);
});

const rhythmDraft = {
  type: 'geometry',
  geometryStudio: {
    id: 'music',
    spec: {
      title: 'Accordi e ritmo',
      key: 'Bm',
      views: ['staff', 'keyboard', 'drums'],
      degrees: [1, 6, 3, 7],
      drums: { bpm: 96, kick: [1, 9], snare: [5, 13], hat: [1, 3, 5, 7, 9, 11, 13, 15] },
      beats: [{ at: 'b1', focus: 'drums', cycle: true }],
    },
  },
};

const musicSources = [
  { field: 'key', quote: 'Per esempio, suoniamo in una tonalità di Si minore.' },
  { field: 'degrees', quote: 'I gradi sono uno, sei, tre e sette.' },
  { field: 'drums.bpm', quote: 'Il tempo è di novantasei battiti al minuto.' },
  { field: 'drums.kick', quote: 'Cassa: [1, 9].' },
  { field: 'drums.snare', quote: 'Rullante: [5, 13].' },
  { field: 'drums.hat', quote: 'Charleston: [1, 3, 5, 7, 9, 11, 13, 15].' },
];

const musicEvidence = (sources = musicSources) => ({
  lessonMarkdown: sources.map(source => source.quote).join('\n'),
  draft: {
    ...rhythmDraft,
    operandSources: sources.map(({ field, quote }) => ({
      field: `geometryStudio.spec.${field}`,
      quote,
    })),
  },
});

test.each([
  ['key', 'La tonalità è Do maggiore.'],
  ['key', 'La tonalità è Si minore oppure Do maggiore.'],
  ['key', 'La scala di Si minore armonica.'],
  ['key', 'La scala di Si minore blues.'],
  ['key', 'Non è una tonalità di Si minore.'],
  ['degrees', 'I gradi sono uno, tre, sei e sette.'],
  ['drums.bpm', 'Il tempo è di ottanta battiti al minuto.'],
  ['drums.bpm', 'Suoniamo da 80 a 96 BPM.'],
  ['drums.bpm', 'Il tempo è 80–96 BPM.'],
  ['drums.bpm', 'Il tempo è tra 80 e 96 BPM.'],
  ['drums.kick', 'Cassa: [1, 8].'],
])('music with unsupported cited %s uses the concepts catalog (%s)', async (field, quote) => {
  const narration = 'Il ritmo scandisce gli accordi.';
  const { lessonMarkdown, draft } = musicEvidence(
    musicSources.map(source => (source.field === field ? { field, quote } : source))
  );
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  generateStructuredOutputMock
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce(sceneDraft(narration));
  try {
    expect(
      await generateLessonScene({
        ...unplannedInput(narration),
        lessonMarkdown,
        studioNarration: narration,
        studioLanguage: 'it',
        allowedSceneTypes: ['geometry', 'concepts'],
      })
    ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
    expect(info).toHaveBeenCalledWith(
      '[lesson-studio] fallback',
      expect.objectContaining({
        reason: 'operand-grounding',
        rejectedField: `geometryStudio.spec.${field}`,
      })
    );
  } finally {
    info.mockRestore();
  }
});

test.each([
  ['Bm', 'Suoniamo la scala di Si minore naturale.'],
  ['F#m', 'Suoniamo la scala di Fa♯ minore.'],
  ['F#m', 'Suoniamo la scala di F♯ minore.'],
  ['F#m', 'Suoniamo la scala di F# minore.'],
  ['Bb', 'Suoniamo la scala di B♭ major.'],
  ['Bb', 'Suoniamo la scala di Bb major.'],
  ['C', 'La tonalità è Do maggiore, senza alterazioni in chiave.'],
])('music grounds key %s in the cited narration (%s)', async (key, narration) => {
  const draft = {
    type: 'geometry',
    geometryStudio: {
      id: 'music',
      spec: {
        title: 'Scala',
        key,
        views: ['staff'],
        beats: [{ at: 'b1', focus: 'staff' }],
      },
    },
  };
  const { checkStudioOperands, decodeGeometryStudioDraft } = await import(
    '../../../src/services/lessonScenes/lessonStudioSelection'
  );
  const phrases = [narration];
  const scene = decodeGeometryStudioDraft(draft, narration, phrases);
  if (!scene) throw new Error('Expected a valid music draft');
  expect(checkStudioOperands(scene, draft, phrases, narration)).toEqual({
    rejectedField: undefined,
    operandEvidence: [
      { field: 'geometryStudio.spec.key', source: 'narration', start: 0, end: narration.length },
    ],
  });
});

test('music keeps a complete key quotation independent of the next example', async () => {
  const quote = 'La scala è in Si minore.';
  const narration = 'Ascoltiamo le note di questa scala.';
  const draft = {
    type: 'geometry',
    geometryStudio: {
      id: 'music',
      spec: { title: 'Scala', key: 'Bm', views: ['staff'], beats: [{ at: 'b1', focus: 'staff' }] },
    },
    operandSources: [{ field: 'geometryStudio.spec.key', quote }],
  };
  const { checkStudioOperands, decodeGeometryStudioDraft } = await import(
    '../../../src/services/lessonScenes/lessonStudioSelection'
  );
  const scene = decodeGeometryStudioDraft(draft, narration, [narration]);
  if (!scene) throw new Error('Expected a valid scale draft');

  expect(
    checkStudioOperands(scene, draft, [narration], `${quote} La scala è in Do maggiore.`)
      .rejectedField
  ).toBeUndefined();
  expect(
    checkStudioOperands(
      scene,
      draft,
      [narration],
      `${quote} Note della scala: Si, Do, Re, Mi, Fa diesis, Sol e La.`
    ).rejectedField
  ).toBe('geometryStudio.spec.key');
  const conflictingSpeech = `${quote} Note della scala: Si, Do, Re, Mi, Fa diesis, Sol e La.`;
  const heard = decodeGeometryStudioDraft(draft, conflictingSpeech, [quote]);
  if (!heard) throw new Error('Expected a valid scale draft');
  expect(checkStudioOperands(heard, draft, [quote], quote).rejectedField).toBe(
    'geometryStudio.spec.key'
  );
});

test('music uses separate complete narration quotations and rejects quotes drawn across two keys', async () => {
  const keyQuote = 'tonalità di Si minore.';
  const { lessonMarkdown, draft } = musicEvidence([
    { field: 'key', quote: keyQuote },
    ...musicSources.slice(1),
  ]);
  const narration = `Per capire bene questo passaggio oggi guardiamo con calma tutte le note della ${lessonMarkdown}`;
  const { checkStudioOperands, decodeGeometryStudioDraft, segmentStudioPhrases } = await import(
    '../../../src/services/lessonScenes/lessonStudioSelection'
  );
  const phrases = segmentStudioPhrases(narration);
  expect(phrases.some(phrase => phrase.includes(keyQuote))).toBe(false);
  const scene = decodeGeometryStudioDraft(draft, narration, phrases);
  if (!scene) throw new Error('Expected a valid rhythm draft');
  const evidence = checkStudioOperands(scene, draft, phrases, '');

  expect(evidence.rejectedField).toBeUndefined();
  expect(evidence.operandEvidence.map(entry => entry.source)).toEqual(
    musicSources.map(() => 'narration')
  );
  expect(
    checkStudioOperands(scene, draft, phrases, `${keyQuote} ${keyQuote}`).rejectedField
  ).toBeUndefined();
  const section = narration.replace(
    'I gradi',
    'Un secondo esempio è in una tonalità di Do maggiore. I gradi'
  );
  expect(checkStudioOperands(scene, draft, phrases, section).rejectedField).toBe(
    'geometryStudio.spec.key'
  );
  const sameKey = narration.replace('I gradi', 'La seconda scala è in Si minore. I gradi');
  expect(checkStudioOperands(scene, draft, phrases, sameKey).rejectedField).toBe(
    'geometryStudio.spec.key'
  );
});

test('a music layout rejected at the inline phone stage can recover to concepts under the same decision', async () => {
  vi.stubEnv('LESSON_STUDIO_SELECTION_ENABLED', undefined);
  vi.stubEnv('LESSON_STUDIOS_ENABLED', ' music ');
  const narration =
    'Il ritmo scandisce gli accordi di Si minore. La cassa marca il primo e il terzo tempo.';
  const { lessonMarkdown, draft } = musicEvidence();
  const observations: ReturnType<typeof currentWorkflowAiCallAttribution>[] = [];
  generateStructuredOutputMock
    .mockImplementationOnce(async () => {
      observations.push(currentWorkflowAiCallAttribution());
      return draft;
    })
    .mockImplementationOnce(async () => {
      observations.push(currentWorkflowAiCallAttribution());
      return sceneDraft(narration);
    });
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(
      await generateLessonScene({
        ...unplannedInput(narration),
        lessonMarkdown,
        studioNarration: narration,
        studioLanguage: 'it',
        allowedSceneTypes: ['geometry', 'beforeafter', 'concepts'],
        allowedGeometryStudios: ['graph', 'music'],
      })
    ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
    const decisionId = observations[0]?.decisionId;
    const [selection] = generateStructuredOutputMock.mock.calls[0];
    const schema = JSON.stringify(selection.output.schema);
    expect(schema).toContain('"music"');
    expect(schema).not.toContain('"graph"');
    expect(selection.system).toContain('geometryStudio.spec.drums.bpm');
    expect(selection.system).toContain('operandSources entries {field,quote}');
    expect(selection.system).not.toContain('geometryStudio.spec.edges.weight');
    expect(selection.system).not.toContain('geometryStudio.spec.keyframes.0.params');
    expect(selection.system).not.toContain('For algorithm use hold');
    expect(info).toHaveBeenCalledWith('[lesson-studio] offered', {
      decisionId,
      offered: ['music'],
    });
    expect(observations).toEqual([
      { decisionId: expect.any(String), role: 'studio-selection' },
      { decisionId, role: 'studio-repair' },
    ]);
    expect(warning).toHaveBeenCalledWith(
      '[lesson-studio] layout unavailable',
      expect.objectContaining({
        studio: 'music',
        reader: 'compactPhoneInline',
        decisionId,
      })
    );
    expect(info).toHaveBeenCalledWith(
      '[lesson-studio] fallback',
      expect.objectContaining({
        studio: 'music',
        fallback: 'concepts',
        reason: 'layout-gate',
        failedChecks: ['layout-unavailable'],
        decisionId,
        operandEvidence: musicSources.map(({ field }) =>
          expect.objectContaining({ field: `geometryStudio.spec.${field}`, source: 'section' })
        ),
      })
    );
  } finally {
    info.mockRestore();
    warning.mockRestore();
  }
});

test('an image rejected by Commons vision still lets the provider select music', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'images,music');
  const raster = createCanvas(7, 3).toBuffer('image/png');
  mockIllustrationFetch(new Response(new Uint8Array(raster)));
  const input = illustratorInput();
  generateStructuredOutputMock
    .mockResolvedValueOnce(commonsSceneProposal)
    .mockResolvedValueOnce({ chosen: null, annotation: null })
    .mockResolvedValueOnce(sceneDraft(commonsNarration));

  expect(
    await generateLessonScene({ ...input, allowedGeometryStudios: ['image-annotate', 'music'] })
  ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(input.stageStudioImage).not.toHaveBeenCalled();
  const [selection] = generateStructuredOutputMock.mock.calls[2];
  expect(selection.output.name).toBe('lesson_studio_selection');
  expect(JSON.stringify(selection.output.schema)).toContain('"music"');
});

test.each([
  { config: 'graph', catalog: ['graph', 'music'] as const },
  { config: 'graph,music', catalog: ['graph', 'image-annotate'] as const },
])('rejects music unless the configured list and saved catalog both offer it ($config)', async ({
  config,
  catalog,
}) => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', config);
  const narration =
    'Il ritmo scandisce gli accordi di Si minore. La cassa marca il primo e il terzo tempo.';
  generateStructuredOutputMock
    .mockResolvedValueOnce(rhythmDraft)
    .mockResolvedValueOnce(sceneDraft(narration));
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    expect(
      await generateLessonScene({
        ...unplannedInput(narration),
        studioNarration: narration,
        studioLanguage: 'it',
        allowedSceneTypes: ['geometry', 'concepts'],
        allowedGeometryStudios: catalog,
      })
    ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
    expect(info).toHaveBeenCalledWith(
      '[lesson-studio] fallback',
      expect.objectContaining({ studio: 'music', reason: 'studio-not-offered' })
    );
    const [selection] = generateStructuredOutputMock.mock.calls[0];
    const schema = JSON.stringify(selection.output.schema);
    expect(schema).toContain('"graph"');
    expect(schema).not.toContain('"music"');
    expect(selection.system).not.toContain('geometryStudio.spec.drums.bpm');
  } finally {
    info.mockRestore();
  }
});

test.each([
  'invalid',
  'timeout',
])('preserves the ordinary catalog choice after a restricted request fails (%s)', async failure => {
  const narration = 'Prima la ricerca trova il valore. Poi la ricerca non trova il valore.';
  generateStructuredOutputMock
    .mockResolvedValueOnce({ type: 'algorithm', studio: 'array-algorithm', spec: {} })
    .mockResolvedValueOnce(null);
  if (failure === 'timeout')
    generateStructuredOutputMock.mockRejectedValueOnce(
      new DOMException('Timed out.', 'TimeoutError')
    );
  else generateStructuredOutputMock.mockResolvedValueOnce({ type: 'beforeafter' });
  generateStructuredOutputMock.mockResolvedValueOnce(sceneDraft(narration));

  expect(
    await generateLessonScene({
      ...studioRequest,
      lessonMarkdown: narration,
      studioNarration: narration,
      allowTextFallback: true,
    })
  ).toMatchObject({ kind: 'scene', scene: { type: 'concepts' } });
  expect(generateStructuredOutputMock.mock.calls.map(([request]) => request.output.name)).toEqual([
    'lesson_studio_selection',
    'lesson_studio_selection',
    'lesson_scene',
    'lesson_scene',
  ]);
});

test('attributes studio selection and both catalog calls to the same decision', async () => {
  const observations: ReturnType<typeof currentWorkflowAiCallAttribution>[] = [];
  const responses = [
    { type: 'algorithm', studio: 'heap', spec: {} },
    null,
    null,
    sceneDraft(studioNarration),
  ];
  generateStructuredOutputMock.mockImplementation(async () => {
    observations.push(currentWorkflowAiCallAttribution());
    return responses.shift();
  });
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    expect(await generateLessonScene(studioRequest)).toMatchObject({ kind: 'scene' });
    expect(observations).toEqual([
      { decisionId: expect.any(String), role: 'studio-selection' },
      { decisionId: observations[0]?.decisionId, role: 'studio-repair' },
      { decisionId: observations[0]?.decisionId, role: 'catalog-fallback' },
      { decisionId: observations[0]?.decisionId, role: 'catalog-repair' },
    ]);
    expect(log).toHaveBeenCalledWith(
      '[lesson-studio] fallback',
      expect.objectContaining({ decisionId: observations[0]?.decisionId })
    );
  } finally {
    log.mockRestore();
  }
});

test('a generated heap must declare whether it ends at construction or sorts', () => {
  const narration = 'Sistemiamo i due valori. Il massimo arriva in cima.';
  const candidate = {
    type: 'algorithm',
    studio: 'heap',
    spec: { input: [4, 3], beats: [{ at: 2, event: 'heapified' }] },
  };
  const phrases = segmentStudioPhrases(narration);
  expect(decodeStudioDraft(candidate, narration, phrases)).toBeUndefined();
  expect(
    decodeStudioDraft(
      { ...candidate, spec: { ...candidate.spec, operation: 'build' } },
      narration,
      phrases
    )
  ).toMatchObject({
    title: 'Costruzione di un max-heap',
    studio: { spec: { operation: 'build' } },
  });
});

test('keeps a renderable authored catalog scene when every replacement response fails', async () => {
  generateStructuredOutputMock
    .mockResolvedValueOnce({ type: 'algorithm', studio: 'heap', spec: {} })
    .mockResolvedValue(null);
  const onValidatedScene = vi.fn();

  const outcome = await generateLessonScene({
    ...studioRequest,
    onValidatedScene,
  });
  expect(outcome).toMatchObject({
    kind: 'scene',
    scene: {
      type: 'concepts',
      items: [{ label: 'Confrontiamo 4 e 3.' }, { label: 'I due valori si scambiano.' }],
    },
  });
  if (outcome.kind !== 'scene') throw new Error('Expected a visual instead of a retry slot');
  expect(LessonSceneSchema.safeParse(outcome.scene).success).toBe(true);
  expect(isRetiredLessonScene(outcome.scene)).toBe(false);
  expect(onValidatedScene).toHaveBeenCalledExactlyOnceWith(outcome.scene);
});

test('a studio whose action ends before the narration falls back instead of leaving a stale stage', async () => {
  const tail = 'La spiegazione prosegue con materiale non rappresentato. '.repeat(10);
  const narration = `${studioNarration} ${tail}`;
  generateStructuredOutputMock
    .mockResolvedValueOnce(bubbleDraft)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(studioFallbackDraft);
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    expect(
      await generateLessonScene({
        ...studioRequest,
        lessonMarkdown: narration,
        studioNarration: narration,
      })
    ).toMatchObject({ kind: 'scene', scene: { type: 'beforeafter' } });
    expect(log).toHaveBeenCalledWith(
      '[lesson-studio] fallback',
      expect.objectContaining({
        failedChecks: expect.arrayContaining(['dead-stage']),
      })
    );
  } finally {
    log.mockRestore();
  }
});

test('chooses fixed or animated replicas from one proportional form and retains frozen choices', async () => {
  const source = 'Use 3 groups with 2 observations per group.';
  const fixed = {
    ...sceneDraft(source),
    type: 'proportional',
    variant: 'proportional-static',
    title: 'Observations in groups',
    items: [],
    quantity: 3,
    amountPerUnit: 2,
    unit: 'observations',
  };
  generateStructuredOutputMock.mockResolvedValueOnce(fixed);
  const result = await generateLessonScene(unplannedInput(source));
  expect(result).toEqual({
    kind: 'scene',
    scene: {
      type: 'proportional-static',
      title: fixed.title,
      body: '',
      items: [],
      groups: [],
      note: '',
      quote: '',
      quantity: 3,
      amountPerUnit: 2,
      unit: 'observations',
    },
  });
  const { variant: _variant, ...fields } = fixed;
  const legacy = { ...fields, type: 'proportional-static' };
  const { output } = generateStructuredOutputMock.mock.calls.at(-1)?.[0] ?? {};
  const schema = z.fromJSONSchema(output.schema);
  expect(schema.safeParse(fixed).success).toBe(true);
  expect(schema.safeParse(legacy).success).toBe(false);

  generateStructuredOutputMock.mockResolvedValueOnce({ ...fixed, outputUnit: fixed.unit });
  expect(await generateLessonScene(unplannedInput(source))).toEqual(result);
  generateStructuredOutputMock.mockResolvedValueOnce({ ...fixed, outputUnit: 'litres' });
  expect(await generateLessonScene(unplannedInput(source))).toMatchObject({
    kind: 'invalid',
    diagnostic: { errorStage: 'domain' },
  });

  generateStructuredOutputMock.mockResolvedValueOnce(legacy);
  expect(
    await generateLessonScene({
      ...unplannedInput(source),
      allowedSceneTypes: ['proportional-static'],
    })
  ).toEqual(result);

  generateStructuredOutputMock.mockResolvedValueOnce(fixed);
  expect(
    await generateLessonScene({ ...unplannedInput(source), allowedSceneTypes: ['proportional'] })
  ).toMatchObject({ kind: 'invalid' });
  generateStructuredOutputMock.mockResolvedValueOnce({ ...fixed, cues: [{ value: 3 }] });
  expect(await generateLessonScene(unplannedInput(source))).toMatchObject({
    kind: 'invalid',
    diagnostic: { errorStage: 'domain' },
  });
});

const prepareQuantitativePlayback = (
  speech: string,
  contract: Partial<Parameters<typeof prepareLessonPlaybackVisuals>[0]> = {}
) =>
  prepareLessonPlaybackVisuals({
    userId: 'quantitative-playback-test',
    config: getGlobalModelConfig(),
    voice: 'Kore',
    lesson: { title: 'Measurements', sources: [{ type: 'markdown', markdown: speech }] },
    signal: new AbortController().signal,
    block: {
      id: 'quantities',
      speech,
      heading: '',
      spans: [
        {
          sourceBlockIndex: 0,
          source: { start: 0, end: speech.length },
          speech: { start: 0, end: speech.length },
        },
      ],
      audio: [],
      visuals: [],
    },
    ...contract,
  });

test.each([
  false,
  true,
])('offers the default studios when preparing playback (sections: %s)', async supportsVisualSections => {
  vi.stubEnv('LESSON_STUDIO_SELECTION_ENABLED', undefined);
  vi.stubEnv('LESSON_STUDIOS_ENABLED', undefined);
  const speech = 'Un router collega le due sottoreti e inoltra i pacchetti.';
  const passage = supportsVisualSections
    ? `${speech}\n\n- Prima verifica.\n- Seconda verifica.`
    : speech;
  const requests: ReturnType<typeof currentWorkflowAiCallAttribution>[] = [];
  generateStructuredOutputMock.mockImplementation(async ({ output, prompt }) => {
    requests.push(currentWorkflowAiCallAttribution());
    if (output.name === 'lesson_image_subject') return { type: 'catalog' };
    if (output.name === 'playback_motion')
      return { plans: [{ chunk: 0, events: [], reason: 'Static' }] };
    if (prompt.includes('Prima verifica.'))
      return { ...sceneDraft('Prima verifica.'), conceptLayout: 'grid' };
    return sceneDraft(speech);
  });
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const prepared = await prepareQuantitativePlayback(passage, {
      supportsVisualSections,
      supportsConceptLayout: true,
      studioLanguage: 'Italiano',
      stageStudioImage: vi.fn(),
    });
    expect(prepared?.scene?.type).toBe('concepts');
    expect(prepared?.sections?.length).toBe(supportsVisualSections ? 2 : undefined);
    expect(log).toHaveBeenCalledWith('[lesson-studio] offered', {
      decisionId: expect.any(String),
      offered: ['graph', 'image-annotate'],
    });
    expect(requests[0]).toEqual({
      decisionId: expect.any(String),
      role: 'studio-selection',
    });
  } finally {
    log.mockRestore();
  }
});

type HeatmapReviewFixture = {
  quote: string;
  role: 'applies' | 'observation' | 'other-scope' | 'not-a-range' | 'unclear';
  unit: string | null;
  qualifier?: string;
};

const reviewHeatmapRanges = (
  claims: readonly HeatmapReviewFixture[],
  unmatched: 'not-a-range' | 'unclear' = 'not-a-range'
) =>
  generateStructuredOutputMock.mockImplementationOnce(async ({ prompt }: { prompt: string }) => {
    const { lesson, possibleRanges } = JSON.parse(prompt) as {
      lesson: string;
      possibleRanges: { id: number; start: number; text: string }[];
    };
    const visible = lesson.replaceAll('\n', ' ');
    return {
      ranges: possibleRanges.map(range => {
        const claimed = claims.find(({ quote }) => {
          const plain = quote.replaceAll('**', '');
          const start = visible.lastIndexOf(plain);
          return (
            start >= 0 &&
            range.start >= start &&
            range.start + range.text.length <= start + plain.length
          );
        });
        return {
          id: range.id,
          ...(claimed ?? { role: unmatched, quote: lesson, unit: null }),
        };
      }),
    };
  });

const confirmHeatmapScale = (quote: string, unit: string, unmatched?: 'not-a-range' | 'unclear') =>
  reviewHeatmapRanges([{ quote, unit, role: 'applies' }], unmatched);

test.each([
  {
    type: 'security',
    source:
      'For records, owners can edit, reviewers can read, and visitors have no access. For notes, owners can read, reviewers can edit and visitor access is unknown.',
    columns: ['Owner', 'Reviewer', 'Visitor'],
    rows: [
      { label: 'Records', values: ['Edit', 'Read', 'No access'] },
      { label: 'Notes', values: ['Read', 'Edit', 'Unknown'] },
    ],
  },
  {
    type: 'heatmap',
    source: 'Use a scale of 0 to 10 cases. The north reports 0, 2.5 and 10 across three months.',
    columns: ['January', 'February', 'March'],
    rows: [{ label: 'North', values: [0, 2.5, 10] }],
    max: 10,
    unit: 'cases',
  },
] as const)('corrects an incomplete $type matrix and preserves every ordered cell on retry', async example => {
  const { source, type, ...table } = example;
  const input = unplannedInput(source);
  const draft = {
    ...sceneDraft(source),
    ...table,
    ...(type === 'heatmap' ? { scaleEvidence: 'scale of 0 to 10 cases' } : {}),
    items: [],
    type: 'matrix',
    variant: type,
  };
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...draft,
    rows: [{ ...table.rows[0], values: table.rows[0].values.slice(1) }],
  });
  const invalid = await generateLessonScene(input);
  expect(invalid).toMatchObject({ kind: 'invalid', problems: ['Invalid matrix dimensions.'] });
  if (invalid.kind !== 'invalid') throw new Error('Expected corrective feedback');
  expect(chooseIconsMock).not.toHaveBeenCalled();

  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  if (type === 'heatmap') confirmHeatmapScale('scale of 0 to 10 cases', example.unit);
  const corrected = await generateLessonScene({
    ...input,
    retryFeedback: invalid.problems.join('\n'),
  });
  expect(corrected).toMatchObject({ kind: 'scene', scene: { ...table, type } });
  const { output } =
    generateStructuredOutputMock.mock.calls.findLast(
      ([request]) => request.output.name === 'lesson_scene'
    )?.[0] ?? {};
  const schema = z.fromJSONSchema(output.schema);
  const { variant: _variant, ...fields } = draft;
  const legacy = { ...fields, type };
  expect(schema.safeParse(draft).success).toBe(true);
  expect(schema.safeParse(legacy).success).toBe(false);

  generateStructuredOutputMock.mockResolvedValueOnce(legacy);
  if (type === 'heatmap') confirmHeatmapScale('scale of 0 to 10 cases', example.unit);
  expect(await generateLessonScene({ ...input, allowedSceneTypes: [type] })).toEqual(corrected);
  generateStructuredOutputMock.mockResolvedValueOnce(fields);
  expect(await generateLessonScene(input)).toMatchObject({ kind: 'invalid' });
});

test('accepts only the full sourced heatmap scale when observations stop below it', async () => {
  const source =
    'Use a scale of 0 to 10 cases per week. North reports 0 in January and 5 in February.';
  const draft = {
    ...sceneDraft(source),
    type: 'matrix',
    variant: 'heatmap',
    items: [],
    columns: ['January', 'February'],
    rows: [{ label: 'North', values: [0, 5] }],
    max: 10,
    unit: 'cases per week',
    scaleEvidence: 'scale of 0 to 10 cases per week',
  };
  for (const change of [
    { max: 5 },
    { scaleEvidence: 'scale of 0 to 5 cases per week', max: 5 },
    { scaleEvidence: 'scale of 0 to 10 cases', unit: 'cases' },
    { unit: 'cases per month' },
    { scaleEvidence: undefined },
  ]) {
    const { scaleEvidence, ...candidate } = { ...draft, ...change };
    generateStructuredOutputMock.mockResolvedValueOnce({
      ...candidate,
      ...(scaleEvidence === undefined ? {} : { scaleEvidence }),
    });
    const result = await generateLessonScene(unplannedInput(source));
    expect(result).toMatchObject({ kind: 'scene', scene: { type: 'heatmap', rows: draft.rows } });
    if (result.kind !== 'scene') throw new Error('Expected a numeric table');
    expect(result.scene).not.toHaveProperty('max');
    expect(result.scene).not.toHaveProperty('unit');
  }
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  confirmHeatmapScale(draft.scaleEvidence, draft.unit);
  const outcome = await generateLessonScene(unplannedInput(source));
  expect(outcome).toMatchObject({
    kind: 'scene',
    scene: { type: 'heatmap', max: 10, unit: draft.unit, rows: draft.rows },
  });
  if (outcome.kind !== 'scene') throw new Error('Expected a heatmap');
  expect(outcome.scene).not.toHaveProperty('scaleEvidence');
});

test.each([
  { declaration: 'escala de 0 a 10 puntos', unit: 'puntos', markdown: 'escala de 0 a 10 puntos' },
  { declaration: 'Scale of 0 to 10 cases', unit: 'cases', markdown: '**Scale of 0 to 10 cases**' },
  {
    declaration: '**Scale of 0 to 10 cases**',
    unit: 'cases',
    markdown: '**Scale of 0 to 10 cases**',
  },
])('grounds the visible heatmap scale "$declaration"', async ({ declaration, unit, markdown }) => {
  const values = 'North reports 0 in January and 5 in February.';
  const source = `${markdown}\n\n${values}`;
  const draft = {
    ...sceneDraft(values),
    type: 'matrix',
    variant: 'heatmap',
    items: [],
    columns: ['January', 'February'],
    rows: [{ label: 'North', values: [0, 5] }],
    max: 10,
    unit,
    scaleEvidence: declaration,
  };
  for (const change of [{ max: 5 }, { scaleEvidence: declaration.replace('10', '5'), max: 5 }]) {
    generateStructuredOutputMock.mockResolvedValueOnce({ ...draft, ...change });
    const result = await generateLessonScene(unplannedInput(source));
    expect(result).toMatchObject({ kind: 'scene', scene: { rows: draft.rows } });
    if (result.kind !== 'scene') throw new Error('Expected a numeric table');
    expect(result.scene).not.toHaveProperty('max');
  }
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  confirmHeatmapScale(declaration, unit);
  expect(await generateLessonScene(unplannedInput(source))).toMatchObject({
    kind: 'scene',
    scene: { type: 'heatmap', max: 10, unit, rows: draft.rows },
  });
});
test('keeps a visible heatmap scale when the draft puts the unit in unitLabel', async () => {
  const quote = '**Scale of 0 to 10 cases**';
  const source = `${quote}\n\nNorth reports 0 in January and 5 in February.`;
  const draft = {
    ...sceneDraft(source),
    type: 'matrix',
    variant: 'heatmap',
    items: [],
    columns: ['January', 'February'],
    rows: [{ label: 'North', values: [0, 5] }],
    max: 10,
    unitLabel: 'cases',
    scaleEvidence: quote,
  };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  confirmHeatmapScale('Scale of 0 to 10 cases', 'cases');

  const result = await generateLessonScene(unplannedInput(source));
  expect(result).toMatchObject({
    kind: 'scene',
    scene: { rows: draft.rows, max: 10, unit: 'cases' },
  });
  if (result.kind !== 'scene') throw new Error('Expected a heatmap');
  expect(result.scene).not.toHaveProperty('unitLabel');
});

test.each([
  {
    declaration: 'scale of 0 to 10 cases for every region',
    source: 'Use a scale of 0 to 10 cases for every region. North reports 0 and 5.',
    confirmed: false,
  },
  {
    declaration: 'La escala de 0 a 10 puntos, compartida por todas las celdas.',
    source: 'La escala de 0 a 10 puntos, compartida por todas las celdas. Norte registra 0 y 5.',
    unit: 'puntos',
    confirmed: false,
  },
  {
    declaration: 'La escala de 0 a 10 puntos; compartida por todas las celdas.',
    source: 'La escala de 0 a 10 puntos; compartida por todas las celdas. Norte registra 0 y 5.',
    unit: 'puntos',
  },
  {
    declaration: 'Scale of 0 to 10 cases',
    source:
      'DraftScale of 0 to 10 cases is a heading key. Scale of 0 to 10 cases. North reports 0 and 5.',
  },
])('checks the unit boundary in "$source"', async ({
  declaration,
  source,
  unit = 'cases',
  confirmed = true,
}) => {
  const draft = {
    ...sceneDraft(source),
    type: 'matrix',
    variant: 'heatmap',
    items: [],
    columns: ['January', 'February'],
    rows: [{ label: 'North', values: [0, 5] }],
    max: 10,
    unit,
    scaleEvidence: declaration,
  };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  confirmHeatmapScale(declaration, unit);
  const result = await generateLessonScene(unplannedInput(source));
  expect(result).toMatchObject({ kind: 'scene', scene: { type: 'heatmap', rows: draft.rows } });
  if (result.kind !== 'scene') throw new Error('Expected exact values');
  expect(result.scene.max).toBe(confirmed ? 10 : undefined);
  expect(result.scene.unit).toBe(confirmed ? unit : undefined);
});
test.each([
  {
    source: 'Scale: 0–10 cases. Observed range: 0–5 cases.',
    quote: 'Observed range: 0–5 cases',
    max: 5,
    unit: 'cases',
    confirmed: false,
    scale: { quote: 'Scale: 0–10 cases', max: 10, unit: 'cases' },
  },
  {
    source: 'Use a scale of 0 to 10 cases per week. North reports 0 and 5.',
    quote: 'Use a scale of 0 to 10 cases per week',
    max: 10,
    unit: 'cases',
    confirmed: false,
    scale: { quote: 'Use a scale of 0 to 10 cases per week', max: 10, unit: 'cases per week' },
  },
  {
    source: '<!-- Scale: 0–5 cases -->\n\nScale: 0–10 cases. North reports 0 and 5.',
    quote: 'Scale: 0–5 cases',
    max: 5,
    unit: 'cases',
    confirmed: false,
    scale: { quote: 'Scale: 0–10 cases', max: 10, unit: 'cases' },
  },
  {
    source: '<!-- Scale: 0–5 cases -->\n\nScale: 0–10 cases. North reports 0 and 5.',
    quote: 'Scale: 0–10 cases',
    max: 10,
    unit: 'cases',
    confirmed: true,
  },
  {
    source: 'Escala de 0 a 10 casos, por semana en cada región. Norte registra 0 y 5.',
    quote: 'Escala de 0 a 10 casos, por semana en cada región',
    max: 10,
    unit: 'casos',
    confirmed: false,
    scale: {
      quote: 'Escala de 0 a 10 casos, por semana en cada región',
      max: 10,
      unit: 'casos, por semana',
    },
  },
  {
    source: 'One scale is 0–10 cases. Another scale is 0–5 cases. North reports 0 and 5.',
    quote: 'One scale is 0–10 cases',
    max: 10,
    unit: 'cases',
    confirmed: false,
    scale: null,
  },
  {
    source: 'Scale: 0–10%. North reports 0 and 5.',
    quote: 'Scale: 0–10%',
    max: 10,
    unit: '%',
    confirmed: true,
  },
  {
    source: 'Scale: 0–10  \n**cases per week**. North reports 0 and 5.',
    quote: 'Scale: 0–10 cases per week',
    max: 10,
    unit: 'cases per week',
    confirmed: true,
  },
  {
    source: 'Escala de 0 a 10 puntos, para todas las estaciones. Norte registra 0 y 5.',
    quote: 'Escala de 0 a 10 puntos, para todas las estaciones',
    max: 10,
    unit: 'puntos',
    confirmed: false,
  },
])('uses a bar only when the scale and complete unit are clear in "$source"', async example => {
  const draft = {
    ...sceneDraft(example.source),
    type: 'matrix',
    variant: 'heatmap',
    items: [],
    columns: ['January', 'February'],
    rows: [{ label: 'North', values: [0, 5] }],
    max: example.max,
    unit: example.unit,
    scaleEvidence: example.quote,
  };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  const scale =
    example.scale === undefined
      ? { max: example.max, unit: example.unit, quote: example.quote }
      : example.scale;
  if (scale) confirmHeatmapScale(scale.quote, scale.unit);
  else reviewHeatmapRanges([], 'unclear');
  const outcome = await generateLessonScene(unplannedInput(example.source));
  const verification = generateStructuredOutputMock.mock.calls.find(
    ([request]) => request.output.name === 'heatmap_source_scale'
  )?.[0];
  if (example.source.startsWith('<!--') && !example.confirmed) {
    expect(verification).toBeUndefined();
  } else if (verification) {
    expect(JSON.parse(verification.prompt)).toEqual(expect.objectContaining({ rows: draft.rows }));
    expect(JSON.parse(verification.prompt)).not.toHaveProperty('max');
    expect(JSON.parse(verification.prompt).lesson).not.toContain('<!--');
    if (example.source.startsWith('<!--'))
      expect(JSON.parse(verification.prompt).lesson).not.toContain('Scale: 0–5 cases');
  }
  if (example.confirmed) expect(verification).toBeDefined();
  expect(outcome).toMatchObject({ kind: 'scene', scene: { type: 'heatmap', rows: draft.rows } });
  if (outcome.kind !== 'scene') throw new Error('Expected the numeric table');
  expect(outcome.scene.max).toBe(example.confirmed ? example.max : undefined);
  expect(outcome.scene.unit).toBe(example.confirmed ? example.unit : undefined);
});
test.each([
  {
    source:
      'Survey. <span hidden>Scale: 0–5 cases.</span> Scale: 0–10 cases. North reports 0 and 5.',
    quote: 'Scale: 0–5 cases',
    max: 5,
    unit: 'cases',
    expected: undefined,
  },
  {
    source:
      'Survey. <span hidden>Scale: 0–5 cases.</span> Scale: 0–10 cases. North reports 0 and 5.',
    quote: 'Scale: 0–10 cases',
    max: 10,
    unit: 'cases',
    expected: 10,
  },
  {
    source: '**Scale: 0%–10%**. North reports 0 and 5.',
    quote: 'Scale: 0%–10%',
    max: 10,
    unit: '%',
    expected: 10,
  },
  {
    source:
      'The table may use either scale. Scale: 0–10 cases. Scale: 0–5 cases. North reports 0 and 5.',
    quote: 'Scale: 0–10 cases',
    max: 10,
    unit: 'cases',
    expected: undefined,
  },
  {
    source: 'Both scales are listed. Scale: 0–10 cases. Scale: 0–10 points. North reports 0 and 5.',
    quote: 'Scale: 0–10 cases',
    max: 10,
    unit: 'cases',
    expected: undefined,
  },
  {
    source: 'Use either scale of 0 to 10 cases or 0 to 5 cases here. North reports 0 and 5.',
    quote: 'Use either scale of 0 to 10 cases or 0 to 5 cases here',
    max: 10,
    unit: 'cases',
    expected: undefined,
  },
])('keeps only a unique visible scale for "$source" and "$quote"', async example => {
  const draft = {
    ...sceneDraft(example.source),
    type: 'matrix',
    variant: 'heatmap',
    items: [],
    columns: ['January', 'February'],
    rows: [{ label: 'North', values: [0, 5] }],
    max: example.max,
    unit: example.unit,
    scaleEvidence: example.quote,
  };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  confirmHeatmapScale(example.quote, example.unit, example.expected ? 'not-a-range' : 'unclear');
  const outcome = await generateLessonScene(unplannedInput(example.source));
  expect(outcome).toMatchObject({ kind: 'scene', scene: { rows: draft.rows } });
  if (outcome.kind !== 'scene') throw new Error('Expected a numeric table');
  expect(outcome.scene.max).toBe(example.expected);
});

test.each([
  {
    source: 'North reports 0 on a scale of 0–10 cases. Then it reports 5.',
    quote: 'scale of 0–10 cases',
    reason: 'not-a-range',
    relatedQuote: 'North reports 0 on a scale of 0–10 cases',
    expected: 10,
  },
  {
    source: 'Scale: 0–10 cases. Observed range: 0–5 cases.',
    quote: 'Scale: 0–10 cases',
    reason: 'observation',
    relatedQuote: 'Observed range: 0–5 cases',
    expected: 10,
  },
  {
    source: 'North scale: 0–10 cases. South scale: 0–5 cases. North reports 0 and 5.',
    quote: 'North scale: 0–10 cases',
    reason: 'other-scope',
    relatedQuote: 'South scale: 0–5 cases',
    expected: 10,
  },
  {
    source: 'Both scales may apply. Scale: 0–10 cases. Alternative scale: from 0 to 5 cases.',
    quote: 'Scale: 0–10 cases',
    reason: 'applies',
    relatedQuote: 'Alternative scale: from 0 to 5 cases',
    relatedUnit: 'cases',
    expected: undefined,
  },
  {
    source:
      'Both scales may apply. Scale: 0–10 cases. Alternative scale: 0–10 cases per week. North reports 0 and 5.',
    quote: 'Scale: 0–10 cases',
    reason: 'applies',
    relatedQuote: 'Alternative scale: 0–10 cases per week',
    relatedUnit: 'cases per week',
    expected: undefined,
  },
] as const)('uses the scale for this table in "$source"', async example => {
  const draft = {
    ...sceneDraft(example.source),
    type: 'matrix',
    variant: 'heatmap',
    items: [],
    columns: ['January', 'February'],
    rows: [{ label: 'North', values: [0, 5] }],
    max: 10,
    unit: 'cases',
    scaleEvidence: example.quote,
  };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  reviewHeatmapRanges([
    { quote: example.quote, unit: draft.unit, role: 'applies' },
    {
      quote: example.relatedQuote,
      unit: 'relatedUnit' in example ? example.relatedUnit : null,
      role: example.reason,
    },
  ]);

  const result = await generateLessonScene(unplannedInput(example.source));
  expect(result).toMatchObject({ kind: 'scene', scene: { rows: draft.rows } });
  if (result.kind !== 'scene') throw new Error('Expected a numeric table');
  expect(result.scene.max).toBe(example.expected);
  expect(result.scene.unit).toBe(example.expected ? draft.unit : undefined);
  const verification = generateStructuredOutputMock.mock.calls.find(
    ([request]) => request.output.name === 'heatmap_source_scale'
  )?.[0];
  expect(JSON.parse(verification.prompt).possibleRanges).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ text: '0–10' }),
      expect.objectContaining({ text: expect.stringContaining('0') }),
    ])
  );
  expect(JSON.parse(verification.prompt).possibleRanges.length).toBeGreaterThanOrEqual(2);
});

test.each([
  {
    ranges: [{ id: 0, role: 'applies', quote: 'Scale: 0–10 cases', unit: 'cases' }],
  },
  {
    ranges: [
      { id: 0, role: 'applies', quote: 'Scale: 0–10 cases', unit: 'cases' },
      { id: 1, role: 'other-scope', quote: 'South alone uses 0 to 5 cases', unit: null },
    ],
  },
])('keeps numbers when possible scale choices lack grounded review', async response => {
  const source = 'Both scales may apply. Scale: 0–10 cases. Scale: 0 to 5 cases.';
  const rows = [{ label: 'North', values: [0, 5] }];
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      ...sceneDraft(source),
      type: 'matrix',
      variant: 'heatmap',
      items: [],
      columns: ['January', 'February'],
      rows,
      max: 10,
      unit: 'cases',
      scaleEvidence: 'Scale: 0–10 cases',
    })
    .mockResolvedValueOnce(response);
  const outcome = await generateLessonScene(unplannedInput(source));
  expect(outcome).toMatchObject({ kind: 'scene', scene: { rows } });
  if (outcome.kind !== 'scene') throw new Error('Expected a numeric table');
  expect(outcome.scene).not.toHaveProperty('max');
});

test.each([
  {
    legacy: 'signals',
    kind: 'complementary',
    label: 'Read together',
    panels: ['Visible signs', 'How to interpret them'],
    entries: ['Wilting leaves', 'Check the soil moisture'],
    source: 'Wilting leaves are a clue to read alongside soil moisture.',
  },
  {
    legacy: 'balance',
    kind: 'tradeoff',
    label: 'Benefit and cost',
    panels: ['Benefit', 'Cost'],
    entries: ['Less watering', 'Slower growth'],
    source: 'Less watering comes at the cost of slower growth.',
  },
])('generates $legacy as comparison while retaining frozen workflows', async ({
  legacy,
  kind,
  label,
  panels,
  entries,
  source,
}) => {
  const draft = {
    ...sceneDraft(source),
    items: [],
    groups: panels.map((panel, index) => ({
      label: panel,
      items: [entries[index]],
      iconQueries: [queries],
      verdict: 'none',
    })),
  };
  const oldDraft = { ...draft, type: legacy };
  const comparison = {
    ...draft,
    type: 'comparison',
    relation: { evidence: source, kind, label },
  };
  const input = unplannedInput(source);
  for (const request of [input, { ...input, narration: source }]) {
    generateStructuredOutputMock.mockResolvedValueOnce(oldDraft);
    expect(await generateLessonScene(request)).toMatchObject({
      kind: 'invalid',
      diagnostic: { errorStage: 'schema' },
    });
    generateStructuredOutputMock.mockResolvedValueOnce({
      ...comparison,
      relation: { ...comparison.relation, evidence: 'Absent evidence.' },
    });
    const rejected = await generateLessonScene(request);
    expect(rejected).toMatchObject({ kind: 'invalid', diagnostic: { errorStage: 'domain' } });
    if (rejected.kind !== 'invalid') throw new Error('Expected corrective feedback.');
    generateStructuredOutputMock.mockResolvedValueOnce(comparison);
    expect(
      await generateLessonScene({ ...request, retryFeedback: rejected.problems.join('\n') })
    ).toMatchObject({
      kind: 'scene',
      scene: {
        type: 'comparison',
        relation: comparison.relation,
        groups: panels.map((label, index) => ({ label, items: [entries[index]] })),
      },
    });
    const schema = z.fromJSONSchema(generateStructuredOutputMock.mock.lastCall?.[0].output.schema);
    expect(schema.safeParse(comparison).success).toBe(true);
    expect(schema.safeParse(oldDraft).success).toBe(false);
  }

  const legacyCatalogs = HistoricalLessonSceneSchemas.filter(
    ({ shape }) =>
      shape.type.options.includes(legacy) &&
      !shape.relation.unwrap().shape.kind.options.includes(kind)
  );
  expect(legacyCatalogs.some(({ shape }) => 'conceptLayout' in shape)).toBe(true);
  for (const { shape } of legacyCatalogs) {
    generateStructuredOutputMock.mockResolvedValueOnce(oldDraft);
    const resumed = await generateLessonScene({
      ...input,
      allowedSceneTypes: shape.type.options,
      allowedSceneRelationKinds: shape.relation.unwrap().shape.kind.options,
      supportsConceptLayout: 'conceptLayout' in shape,
    });
    expect(resumed).toMatchObject({ kind: 'scene', scene: { type: legacy } });
    if (resumed.kind !== 'scene') throw new Error('Expected a historical comparison.');
    for (const schema of [LessonSceneSchema, ...HistoricalLessonSceneSchemas]) {
      if (schema.shape.type.options.includes(legacy)) {
        expect(schema.parse(resumed.scene)).toEqual(resumed.scene);
      }
    }
    const frozenOutput = z.fromJSONSchema(
      generateStructuredOutputMock.mock.lastCall?.[0].output.schema
    );
    expect(frozenOutput.safeParse(comparison).success).toBe(false);
  }
});

const resultFirstPassage = 'The result is firm clay. Before drying, the material was soft clay.';
const maturityPassage = 'Il frutto passa da immaturo a maturo.';
const neighboringPassage = 'Heating turns firm clay into fired ceramic.';

test.each([
  {
    name: 'result mentioned first',
    speech: resultFirstPassage,
    labels: ['soft clay', 'firm clay'],
  },
  { name: 'reversed draft', speech: resultFirstPassage, labels: ['firm clay', 'soft clay'] },
  {
    name: 'state names with a shared substring',
    speech: maturityPassage,
    labels: ['immaturo', 'maturo'],
  },
  {
    name: 'evidence from the authored context',
    speech: resultFirstPassage,
    labels: ['firm clay', 'fired ceramic'],
    evidence: neighboringPassage,
    context: neighboringPassage,
  },
  {
    name: 'evidence missing from the lesson',
    speech: resultFirstPassage,
    labels: ['soft clay', 'firm clay'],
    evidence: neighboringPassage,
    rejected: true,
  },
  {
    name: 'versus relation',
    speech: resultFirstPassage,
    labels: ['soft clay', 'firm clay'],
    kind: 'versus',
    evidence: '',
  },
  {
    name: 'no explicit relation',
    speech: resultFirstPassage,
    labels: ['soft clay', 'firm clay'],
    kind: null,
  },
])('preserves baseline playback for $name', async ({
  speech,
  labels,
  kind = 'leads',
  evidence = speech,
  context,
  rejected,
}) => {
  for (const type of ['beforeafter', 'comparison'] as const) {
    const relation = kind === null ? null : { kind, label: 'State comparison', evidence };
    const groups = labels.map(label => ({ label, items: [label], icons: [''] }));
    const draft = {
      ...sceneDraft(speech),
      type,
      items: [],
      groups: groups.map(({ label, items }) => ({
        label,
        items,
        verdict: 'none',
        iconQueries: [queries],
      })),
      relation,
    };
    let attempts = 0;
    generateStructuredOutputMock.mockImplementation(async request => {
      if (request.output.name !== 'lesson_scene')
        return { plans: [{ chunk: 0, events: [], reason: 'Static scene' }] };
      attempts += 1;
      return draft;
    });
    const entirePassage = context ? `${speech}\n\n${context}` : speech;
    const prepared = await prepareLessonPlaybackVisuals({
      userId: 'comparison-playback-test',
      config: getGlobalModelConfig(),
      voice: 'Kore',
      lesson: {
        title: 'State comparison',
        sources: [{ type: 'markdown', markdown: entirePassage }],
      },
      signal: new AbortController().signal,
      block: {
        id: 'state-change',
        speech,
        heading: '',
        spans: [
          {
            sourceBlockIndex: 0,
            source: { start: 0, end: speech.length },
            speech: { start: 0, end: speech.length },
          },
        ],
        audio: [],
        visuals: [],
      },
    });
    if (rejected) {
      expect(prepared.scene).toBeUndefined();
      expect(attempts).toBeGreaterThan(1);
    } else {
      expect(prepared.scene).toMatchObject({ type, groups });
      expect(prepared.scene?.relation).toEqual(relation ?? undefined);
      expect(attempts).toBe(1);
    }
  }
});

test.each([
  {
    label: 'the Spanish scope qualifier',
    source: 'Escala de 0 a 10 puntos, compartida por todas las celdas. Norte registra 2 y 5.',
    quote: 'Escala de 0 a 10 puntos, compartida por todas las celdas',
    qualifier: ', compartida por todas las celdas',
    unit: 'puntos',
    expected: 10,
  },
  {
    label: 'a Spanish scale cited by a draft with no maximum',
    source: 'Escala de 0 a 10 puntos, compartida por todas las celdas. Norte registra 2 y 5.',
    quote: 'Escala de 0 a 10 puntos, compartida por todas las celdas',
    qualifier: 'compartida por todas las celdas',
    reviewQualifier: 'compartida por todas las celdas',
    unit: 'puntos',
    omitMaximum: true,
    expected: 10,
  },
  {
    label: 'the English scope qualifier',
    source: 'Use a scale of 0 to 10 cases for every region. North reports 2 and 5.',
    quote: 'Use a scale of 0 to 10 cases for every region',
    qualifier: 'for every region',
    unit: 'cases',
    expected: 10,
  },
  {
    label: 'a scope omitted from the draft field but visible in the full quote',
    source: 'Use a scale of 0 to 10 cases for every region. North reports 2 and 5.',
    quote: 'Use a scale of 0 to 10 cases for every region',
    unit: 'cases',
    reviewQualifier: 'for every region',
  },
  {
    label: 'a separate scope with source punctuation',
    source: 'Escala de 0 a 10 puntos, compartida por todas las celdas. Norte registra 2 y 5.',
    quote: 'Escala de 0 a 10 puntos',
    reviewQuote: 'Escala de 0 a 10 puntos, compartida por todas las celdas',
    qualifier: 'compartida por todas las celdas.',
    reviewQualifier: ', compartida por todas las celdas',
    unit: 'puntos',
    expected: 10,
  },
  {
    label: 'an exclusion without its scope',
    source: 'Scale: 0–10 cases. Alternative scale: from 0 to 5 cases. North reports 2 and 5.',
    quote: 'Scale: 0–10 cases',
    unit: 'cases',
    alternate: { quote: '0 to 5 cases', role: 'other-scope', unit: null },
  },
  {
    label: 'a competing scale that starts at one',
    source: 'Scale: 0–10 cases. Alternative scale: 1–5 cases. North reports 2 and 5.',
    quote: 'Scale: 0–10 cases',
    unit: 'cases',
    alternate: { quote: 'Alternative scale: 1–5 cases', role: 'applies', unit: 'cases' },
  },
  {
    label: 'a verifier tries to recast an unclaimed rate as scope',
    source: 'Scale: 0–10 cases per week. North reports 2 and 5.',
    quote: 'Scale: 0–10 cases per week',
    unit: 'cases',
    reviewQualifier: 'per week',
  },
  {
    label: 'the same incomplete unit from both models',
    source: 'Scale: 0–10 cases per week. North reports 2 and 5.',
    quote: 'Scale: 0–10 cases per week',
    unit: 'cases',
  },
  {
    label: 'a scale before a sentence beginning with a number',
    source: 'Scale: 0–10 cases. 10 cases were counted overall. North reports 2 and 5.',
    quote: 'Scale: 0–10 cases',
    unit: 'cases',
    expected: 10,
  },
  {
    label: 'a rate the verifier identifies as part of the unit',
    source: 'Scale: 0–10 cases per week. North reports 2 and 5.',
    quote: 'Scale: 0–10 cases per week',
    unit: 'cases',
    qualifier: 'per week',
    reviewUnit: 'cases per week',
  },
  {
    label: 'a qualified complete rate',
    source: 'Use a scale of 0 to 10 cases per week for every region. North reports 2 and 5.',
    quote: 'Use a scale of 0 to 10 cases per week for every region',
    unit: 'cases per week',
    qualifier: 'for every region',
    expected: 10,
  },
  {
    label: 'a confirmed complete unit',
    source: 'Scale: 0–10 cases per week. North reports 2 and 5.',
    quote: 'Scale: 0–10 cases per week',
    unit: 'cases per week',
    expected: 10,
  },
] as const)('prepares heatmap values with $label', async example => {
  const rows = [{ label: 'North', values: [2, 5] }];
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...sceneDraft(example.source),
    type: 'matrix',
    variant: 'heatmap',
    items: [],
    columns: ['January', 'February'],
    rows,
    ...(!('omitMaximum' in example) ? { max: 10 } : {}),
    unit: example.unit,
    scaleEvidence: example.quote,
    ...('qualifier' in example ? { scaleQualifier: example.qualifier } : {}),
  });
  reviewHeatmapRanges([
    {
      quote: 'reviewQuote' in example ? example.reviewQuote : example.quote,
      unit: 'reviewUnit' in example ? example.reviewUnit : example.unit,
      role: 'applies',
      ...('reviewQualifier' in example
        ? { qualifier: example.reviewQualifier }
        : 'qualifier' in example && !('reviewUnit' in example)
          ? { qualifier: example.qualifier }
          : {}),
    },
    ...('alternate' in example ? [example.alternate] : []),
  ]);
  const prepared = await prepareQuantitativePlayback(example.source);
  const expected = 'expected' in example ? example.expected : undefined;
  expect(prepared.scene).toMatchObject({ type: 'heatmap', rows });
  expect(prepared.scene?.max).toBe(expected);
  expect(prepared.scene?.unit).toBe(expected ? example.unit : undefined);
});

test('offers checklist for new hypotheses and preserves a hypothesis-only resumed contract', async () => {
  const source = 'Verifica se il client usa DNS.';
  const input = unplannedInput(source);
  const draft = sceneDraft(source);

  generateStructuredOutputMock.mockResolvedValue({ ...draft, type: 'hypothesis' });
  expect(await generateLessonScene(input)).toMatchObject({ kind: 'invalid' });

  generateStructuredOutputMock.mockResolvedValue({ ...draft, type: 'checklist' });
  expect(await generateLessonScene(input)).toMatchObject({
    kind: 'scene',
    scene: { type: 'checklist' },
  });

  generateStructuredOutputMock.mockResolvedValue({ ...draft, type: 'hypothesis' });
  expect(await generateLessonScene({ ...input, allowedSceneTypes: ['hypothesis'] })).toMatchObject({
    kind: 'scene',
    scene: { type: 'hypothesis' },
  });
});

const orderedSteps = [
  ['Collect the sample', 'Field technician'],
  ['Seal the container', 'Airtight sample'],
  ['Record the location', 'Coordinates and date'],
  ['Deliver the sample', 'Lab technician'],
  ['Check the seal', 'Intact container'],
  ['Measure the sample', 'Measurement and units'],
  ['Review the measurement', 'Second technician'],
  ['Publish the result', 'Signed report'],
] as const;

const orderedDraft = (count = orderedSteps.length) => {
  const steps = orderedSteps.slice(0, count);
  const source = steps.map(([label, detail]) => `${label} (${detail}).`).join(' Then ');
  return {
    ...sceneDraft(source),
    type: 'process',
    title: 'Sample handling',
    items: steps.map(([label, detail]) => ({
      label,
      detail,
      value: null,
      time: null,
      iconQueries: queries,
    })),
  };
};

test.each([false, true])(
  'resumes deployed scene catalogs and uses the ordered catalog on new work (captioned %s)',
  async captioned => {
    const process = orderedDraft(2);
    const source = process.evidence;
    const journey = {
      ...process,
      type: 'journey',
      items: [],
      diagram: {
        nodes: process.items.map(({ label }, index) => ({ id: `s${index}`, label, kind: 'step' })),
        edges: [
          { from: 's0', to: 's1', label: 'After collection', kind: 'event', evidence: source },
        ],
      },
    };
    const comparisonDraft = {
      ...journey,
      type: 'comparison',
      diagram: null,
      relation: { kind: 'tradeoff', label: 'Tradeoff', evidence: source },
    };
    const comparisonChoices: boolean[] = [];
    generateStructuredOutputMock.mockImplementation(async ({ output, system }) => {
      const schema = z.fromJSONSchema(output.schema);
      comparisonChoices.push(schema.safeParse(comparisonDraft).success);
      if (system.includes('Use numbered cards for')) return { ...process, type: 'stack' };
      return schema.safeParse(journey).success ? journey : process;
    });
    const registry = readProductionRegistry();
    const workflowId = captioned ? 'prepare-lesson-playback-block' : 'lesson-generation';
    const deployments = [12, 13, 14, 28].map(version => {
      const frozen = workflowContracts
        .find(entry => entry.version === version)
        ?.current.find(boundary => boundary.workflowId === workflowId);
      if (!frozen) throw new Error(`Expected deployed scene contract v${version}`);
      return {
        definition: registry.resolve(workflowId, frozen.definitionHash),
        type: version === 28 ? 'process' : 'journey',
        comparison: version >= 14,
      };
    });
    const playbackTarget = {
      userId: 'learner',
      projectId: 'project',
      sectionId: 'lesson',
      incarnationId: 'incarnation',
      lessonKey: 'a'.repeat(64),
      blockId: '0',
      voice: 'Kore',
      model: 'tts',
    };
    const preparePlayback: LessonPlaybackServices['preparePlayback'] = async (
      { input, signal },
      allowedSceneTypes,
      _math,
      _fenced,
      _symbols,
      _sync,
      _sections,
      _textOnly,
      supportsConceptLayout,
      allowedSceneRelationKinds,
      useOrderedSceneSelection,
      _useClosedLoopSelection,
      _allowedGeometryStudios,
      _supportsBankGraphForms,
      _prepareStudios,
      stackStageLimit
    ) => {
      const request = {
        ...unplannedInput(source),
        narration: source,
        signal,
        allowedSceneTypes,
        allowedSceneRelationKinds,
        supportsConceptLayout,
        useOrderedSceneSelection,
        stackStageLimit,
      };
      const result = await generateLessonScene(request);
      if (result.kind !== 'scene') throw new Error('Expected a captioned scene');
      const block = segmentLessonPlayback([{ type: 'markdown', markdown: source }])[0];
      return { target: input, block: { ...block, prepared: { scene: result.scene, motion: [] } } };
    };
    const input = captioned
      ? playbackTarget
      : {
          ...playbackTarget,
          contextFingerprint: 'b'.repeat(64),
          lessonMarkdown: source,
          sectionTitle: 'Sample handling',
          sectionDescription: '',
          plan: {
            slotId: 'order',
            visualType: 'lesson_scene',
            complexity: 'simple',
            title: 'Sample handling',
            interactionLevel: 'none',
            requiresDepiction: false,
            concept: 'Handling a sample',
            anchorHeading: '',
            pedagogicalGoal: 'See what happens in order',
            altText: 'Sample steps',
            visualDirection: 'Two stages',
            reason: 'Show the order',
            factualRequirements: [],
            coverage: 'complete_synthesis',
            coverageRationale: 'The two actions are enough',
          },
        };
    const checkpointStep = vi.fn<WorkflowStepRunnerStore['checkpointStep']>(async () => ({
      status: 'checkpointed',
      transientEvents: [],
    }));
    const store: WorkflowStepRunnerStore = {
      checkpointStep,
      cancellation: { releaseClaim: vi.fn() },
      recordAiUsage: vi.fn(),
      providerEffects: { getResult: vi.fn(), recordResult: vi.fn(async ({ output }) => output) },
      steps: {
        heartbeat: vi.fn(async () => ({
          status: 'renewed',
          leaseExpiresAt: '2026-11-19T00:00:00Z',
        })),
        recordDefinitionUnavailable: vi.fn(),
        recordFailure: vi.fn(async () => ({ status: 'failed', transientEvents: [] })),
      },
    };
    for (const { definition, type, comparison } of [
      ...deployments,
      { definition: registry.current(workflowId), type: 'stack', comparison: true },
    ]) {
      if (!definition) throw new Error('Expected the registered workflow definition');
      const nodeId = [...indexWorkflowNodes(definition)].find(
        ([, { node }]) => node.id === (captioned ? 'prepare-synchronized-block' : 'render-scene')
      )?.[0];
      if (!nodeId) throw new Error('Expected the pending scene step');
      const { maxAttempts, timeoutMs } = definition.executionDefaults;
      const claim = {
        kind: 'step' as const,
        workflowId,
        definitionHash: definition.definitionHash,
        definitionHashVersion: definition.definitionHashVersion,
        nodeDefinitionId: nodeId,
        nodeInstanceId: nodeId,
        attemptNumber: 1,
        fencingToken: '1',
        input,
        maxAttempts,
        timeoutMs,
        leaseExpiresAt: '2026-11-19T00:00:00Z',
        retryFeedback: '',
        runId: '11111111-1111-4111-8111-111111111111',
        userId: playbackTarget.userId,
        workerId: 'worker',
        stepPolicies: {
          [nodeId]: { config: definition.executionDefaults, maxAttempts, timeoutMs },
        },
        stepPoliciesVersion: 1 as const,
      };
      const result = await runWorkflowStepClaim({
        claim,
        registry,
        store,
        services: {
          preparePlayback,
          generateScene: generateLessonScene,
          now: () => '2026-11-18T00:00:00Z',
        },
      });
      expect(result.status, JSON.stringify(result)).toBe('checkpointed');
      expect(comparisonChoices.at(-1)).toBe(comparison);
      expect(checkpointStep.mock.lastCall?.[0].output).toMatchObject(
        captioned
          ? { block: { prepared: { scene: { type } } } }
          : { visual: { render: { kind: 'scene', scene: { type } } } }
      );
    }
  },
  DURABLE_SCENE_TEST_TIMEOUT_MS
);

const repeatedStudioCue = 'Ora confrontiamo questi valori.';
const repeatedStudioNarration = `Partiamo da [3, 4]. ${repeatedStudioCue} ${repeatedStudioCue}`;

test.each([
  {
    name: 'heap construction',
    narration: 'Costruiamo un max heap con [4, 3]. La struttura finale rimane sullo schermo.',
    draft: {
      type: 'algorithm',
      studio: 'heap',
      spec: { input: [4, 3], operation: 'build', beats: [{ at: 1, event: 'heapified' }] },
    },
    detail: { studio: { spec: { operation: 'build' } } },
  },
  ...([0, 1] as const).map(occurrence => ({
    name: `repeated cue occurrence ${occurrence}`,
    narration: repeatedStudioNarration,
    draft: {
      ...bubbleDraft,
      operandsAt: 1,
      spec: {
        ...bubbleDraft.spec,
        input: [3, 4],
        callouts: [{ at: 2 + occurrence, event: 'compare#1' }],
      },
    },
    detail: { studioCues: [{ anchor: repeatedStudioCue, occurrence }] },
  })),
])(
  'the deployed v18 checkpoint preserves $name',
  async ({ narration, draft, detail }) => {
    const registry = readProductionRegistry();
    const workflowId = 'lesson-generation';
    const v18 = workflowContracts
      .find(entry => entry.version === 18)
      ?.current.find(boundary => boundary.workflowId === workflowId);
    if (!v18) throw new Error('Expected deployed workflow v18');
    const checkpointStep = vi.fn<WorkflowStepRunnerStore['checkpointStep']>(async () => ({
      status: 'checkpointed',
      transientEvents: [],
    }));
    const store: WorkflowStepRunnerStore = {
      checkpointStep,
      cancellation: { releaseClaim: vi.fn() },
      recordAiUsage: vi.fn(),
      providerEffects: { getResult: vi.fn(), recordResult: vi.fn(async ({ output }) => output) },
      steps: {
        heartbeat: vi.fn(async () => ({
          status: 'renewed',
          leaseExpiresAt: '2026-11-19T00:00:00Z',
        })),
        recordDefinitionUnavailable: vi.fn(),
        recordFailure: vi.fn(async () => ({ status: 'failed', transientEvents: [] })),
      },
    };
    const definition = registry.resolve(workflowId, v18.definitionHash);
    if (!definition) throw new Error('Expected a registered lesson workflow');
    generateStructuredOutputMock.mockResolvedValueOnce(draft).mockResolvedValue(null);
    const nodeId = [...indexWorkflowNodes(definition)].find(
      ([, { node }]) => node.id === 'render-scene'
    )?.[0];
    if (!nodeId) throw new Error('Expected the pending scene step');
    const { maxAttempts, timeoutMs } = definition.executionDefaults;
    const result = await runWorkflowStepClaim({
      registry,
      store,
      services: { generateScene: generateLessonScene, now: () => '2026-11-18T00:00:00Z' },
      claim: {
        kind: 'step',
        workflowId,
        definitionHash: definition.definitionHash,
        definitionHashVersion: definition.definitionHashVersion,
        nodeDefinitionId: nodeId,
        nodeInstanceId: nodeId,
        attemptNumber: 1,
        fencingToken: '1',
        maxAttempts,
        timeoutMs,
        leaseExpiresAt: '2026-11-19T00:00:00Z',
        retryFeedback: '',
        runId: '11111111-1111-4111-8111-111111111111',
        userId: 'learner',
        workerId: 'worker',
        stepPolicies: {
          [nodeId]: { config: definition.executionDefaults, maxAttempts, timeoutMs },
        },
        stepPoliciesVersion: 1,
        input: {
          userId: 'learner',
          projectId: 'project',
          sectionId: 'lesson',
          contextFingerprint: 'b'.repeat(64),
          lessonMarkdown: narration,
          studioNarration: narration,
          studioLanguage: 'it-IT',
          sectionTitle: 'Passaggi',
          sectionDescription: '',
          plan: {
            slotId: 'studio',
            visualType: 'lesson_scene',
            complexity: 'simple',
            title: 'Passaggi',
            interactionLevel: 'none',
            requiresDepiction: false,
            concept: 'Trace',
            anchorHeading: '',
            pedagogicalGoal: 'Follow the steps',
            altText: 'Values',
            visualDirection: 'Show the trace',
            reason: 'Show the order',
            factualRequirements: [],
            coverage: 'complete_synthesis',
            coverageRationale: 'Covered in full',
          },
        },
      },
    });
    expect(result.status, JSON.stringify(result)).toBe('checkpointed');
    expect(checkpointStep.mock.lastCall?.[0].output).toMatchObject({
      visual: {
        render: {
          kind: 'scene',
          scene: { type: 'algorithm', ...detail },
        },
      },
    });
  },
  DURABLE_SCENE_TEST_TIMEOUT_MS
);

test.each([
  2, 6, 8,
])('keeps all %i ordered stages and their icon slots, owners and results', async count => {
  const draft = orderedDraft(count);
  const input = { ...unplannedInput(draft.evidence), narration: draft.evidence };
  const items = draft.items.map(({ label, detail }) => ({ label, detail, icon: '' }));
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  expect(await generateLessonScene(input)).toMatchObject({
    kind: 'scene',
    scene: { type: 'process', items },
  });
  expect(chooseIconsMock).toHaveBeenCalledWith(
    expect.objectContaining({
      entries: items.map(({ label, detail }, item) => ({
        queries,
        slot: { item, kind: 'item' },
        text: `${label} — ${detail}`,
      })),
    })
  );
});

test('keeps the compact list and process distinct on generation and retries, with a diagram for explicit links', async () => {
  const process = orderedDraft(2);
  const source = process.evidence;
  const steps = { ...process, type: 'steps' as const };
  const journey = {
    ...process,
    type: 'journey' as const,
    items: [],
    diagram: {
      nodes: process.items.map(({ label }, index) => ({ id: `s${index}`, label, kind: 'step' })),
      edges: [{ from: 's0', to: 's1', label: 'After collection', kind: 'event', evidence: source }],
    },
  };
  const input = unplannedInput(source);
  for (const request of [
    input,
    {
      ...input,
      allowedSceneTypes: LessonSceneSchema.shape.type.options,
      retryFeedback: 'Preserve both stages.',
    },
  ]) {
    generateStructuredOutputMock.mockResolvedValueOnce(journey);
    expect(await generateLessonScene(request)).toMatchObject({
      kind: 'invalid',
      diagnostic: { errorStage: 'schema' },
    });
    const flowchart = { ...journey, type: 'flowchart' };
    generateStructuredOutputMock.mockResolvedValueOnce({ ...process, diagram: journey.diagram });
    expect(await generateLessonScene(request)).toMatchObject({
      kind: 'invalid',
      problems: [expect.stringContaining('visible connections')],
    });
    const stack = { ...process, type: 'stack' };
    for (const draft of [process, steps, flowchart, stack]) {
      generateStructuredOutputMock.mockResolvedValueOnce(draft);
      expect(await generateLessonScene(request)).toMatchObject({
        kind: 'scene',
        scene: { type: draft.type },
      });
    }
  }
  for (const legacy of [steps, journey] as const) {
    generateStructuredOutputMock.mockResolvedValueOnce(legacy);
    expect(await generateLessonScene({ ...input, allowedSceneTypes: [legacy.type] })).toMatchObject(
      {
        kind: 'scene',
        scene: { type: legacy.type },
      }
    );
  }
  generateStructuredOutputMock.mockResolvedValueOnce(journey);
  expect(
    await generateLessonScene({
      ...input,
      allowedSceneTypes: HistoricalLessonSceneSchemas[2].shape.type.options,
      supportsConceptLayout: false,
      useOrderedSceneSelection: false,
      retryFeedback: 'Keep the two stops and the transition.',
    })
  ).toMatchObject({ kind: 'scene', scene: { type: 'journey', diagram: journey.diagram } });
});

test('a long scene uses the process card while generation keeps the compact-list limit', async () => {
  const draft = { ...orderedDraft(), type: 'steps' };
  const input = unplannedInput(draft.evidence);
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  expect(await generateLessonScene(input)).toMatchObject({
    kind: 'invalid',
    problems: [expect.stringContaining('at most 6')],
  });
});

test('prefers cards for a short ordered list and keeps deployed process generation valid', async () => {
  const draft = orderedDraft(2);
  const input = unplannedInput(draft.evidence);
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  await expect(
    generateLessonScene({ ...input, stackStageLimit: STACK_SCENE_MAX_STAGES_V29 })
  ).resolves.toMatchObject({ kind: 'invalid' });

  generateStructuredOutputMock.mockResolvedValueOnce({ ...draft, type: 'stack' });
  await expect(
    generateLessonScene({ ...input, stackStageLimit: STACK_SCENE_MAX_STAGES_V29 })
  ).resolves.toMatchObject({
    kind: 'scene',
    scene: {
      type: 'stack',
      items: draft.items.map(({ label, detail }) => expect.objectContaining({ label, detail })),
    },
  });

  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  await expect(generateLessonScene(input)).resolves.toMatchObject({
    kind: 'scene',
    scene: { type: 'process' },
  });
});

test('agrees on ordered stack stages across the v29 provider prompt and preserves v28 guidance', async () => {
  const draft = { ...orderedDraft(2), type: 'stack' };
  const input = unplannedInput(draft.evidence);
  const describeStack = async (stackStageLimit?: number) => {
    generateStructuredOutputMock.mockResolvedValueOnce(draft);
    await expect(generateLessonScene({ ...input, stackStageLimit })).resolves.toMatchObject({
      kind: 'scene',
      scene: { type: 'stack' },
    });
    const system = generateStructuredOutputMock.mock.lastCall?.[0].system;
    if (typeof system !== 'string') throw new Error('Expected a provider system prompt');
    return system
      .split('\nCATALOG\n')
      .map(section => section.split('\n').find(line => line.startsWith('- stack: ')));
  };

  const [rule, entry] = await describeStack(STACK_SCENE_MAX_STAGES_V29);
  expect(rule).toContain(`2–${STACK_SCENE_MAX_STAGES_V29} ordered stages or levels`);
  expect(entry).toBe(rule);
  await expect(describeStack()).resolves.toEqual([
    '- stack: 2–6 ordered levels, without implying that one level leads to the next or contains it.',
    '- stack: Livelli separati e ordinati, senza implicare contenimento.',
  ]);
});

test('keeps every stage of an ordered list that is too long for stack', async () => {
  const draft = orderedDraft(STACK_SCENE_MAX_STAGES_V29 + 1);
  const input = { ...unplannedInput(draft.evidence), stackStageLimit: STACK_SCENE_MAX_STAGES_V29 };
  generateStructuredOutputMock.mockResolvedValueOnce({ ...draft, type: 'stack' });
  await expect(generateLessonScene(input)).resolves.toMatchObject({ kind: 'invalid' });

  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  await expect(generateLessonScene(input)).resolves.toMatchObject({
    kind: 'scene',
    scene: {
      type: 'process',
      items: draft.items.map(({ label, detail }) => expect.objectContaining({ label, detail })),
    },
  });
});

test.each([
  'process',
  'steps',
  'stack',
])('requests a correction when a new %s would drop timed stages', async type => {
  const draft = {
    ...orderedDraft(2),
    type,
    autoplay: true,
    steps: guidedPathScene.steps,
  };
  const input = unplannedInput(draft.evidence);
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  expect(
    await generateLessonScene(
      type === 'stack' ? { ...input, stackStageLimit: STACK_SCENE_MAX_STAGES_V29 } : input
    )
  ).toMatchObject({
    kind: 'invalid',
    problems: [expect.stringContaining('guided-path')],
    diagnostic: { errorStage: 'domain' },
  });
});

test('requests a correction when a v29 stack would drop a visible connection', async () => {
  const stageDraft = orderedDraft(2);
  const draft = {
    ...stageDraft,
    type: 'stack',
    diagram: {
      nodes: stageDraft.items.map(({ label }, index) => ({
        id: `step-${index}`,
        kind: 'step',
        label,
      })),
      edges: [
        {
          from: 'step-0',
          to: 'step-1',
          label: 'Then',
          kind: 'event',
          evidence: stageDraft.evidence,
        },
      ],
    },
  };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  await expect(
    generateLessonScene({
      ...unplannedInput(draft.evidence),
      stackStageLimit: STACK_SCENE_MAX_STAGES_V29,
    })
  ).resolves.toMatchObject({
    kind: 'invalid',
    problems: [expect.stringContaining('visible connections')],
    diagnostic: { errorStage: 'domain' },
  });
});

test('a historical steps list longer than six survives domain validation and durable decoding', () => {
  const draft = orderedDraft();
  const saved = {
    title: draft.title,
    type: 'steps',
    body: '',
    note: '',
    quote: '',
    groups: [],
    items: draft.items.map(({ label, detail }) => ({ label, detail, icon: 'check' })),
  };
  const current = LessonSceneSchema.parse(saved);
  expect(isLessonScene(current)).toBe(true);
  expect(current.items).toEqual(saved.items);
  for (const schema of HistoricalLessonSceneSchemas) expect(schema.parse(saved)).toEqual(current);
});

test('generates a two-station loop without a center and retains cycle for a frozen catalog', async () => {
  const source = 'Open for exposure, close for readout, then open for the next exposure.';
  const draft = sceneDraft(source);
  const items = [
    { ...draft.items[0], label: 'Open', detail: 'During exposure' },
    { ...draft.items[1], label: 'Close', detail: 'During readout' },
  ];
  const input = { ...unplannedInput(source), narration: source };
  const cycle = { ...draft, title: 'Shutter operation', type: 'cycle', items };
  generateStructuredOutputMock.mockResolvedValueOnce({ ...cycle, type: 'flywheel' });
  expect(await generateLessonScene(input)).toMatchObject({
    kind: 'scene',
    scene: {
      type: 'flywheel',
      items: [
        { label: 'Open', detail: 'During exposure' },
        { label: 'Close', detail: 'During readout' },
      ],
    },
  });
  generateStructuredOutputMock.mockResolvedValueOnce(cycle);
  expect(await generateLessonScene(input)).toMatchObject({
    kind: 'invalid',
    diagnostic: { errorStage: 'schema' },
  });
  generateStructuredOutputMock.mockResolvedValueOnce(cycle);
  expect(
    await generateLessonScene({ ...input, allowedSceneTypes: STATIC_LESSON_SCENE_TYPES })
  ).toMatchObject({ kind: 'scene', scene: { type: 'cycle' } });

  const v15 = { ...input, useClosedLoopSelection: false };
  generateStructuredOutputMock.mockResolvedValueOnce(cycle);
  expect(await generateLessonScene(v15)).toMatchObject({ kind: 'scene', scene: { type: 'cycle' } });
  expect(generateStructuredOutputMock.mock.lastCall?.[0].system).toContain(
    'flywheel: 3–6 ordered items and center'
  );
  generateStructuredOutputMock.mockResolvedValueOnce({ ...cycle, type: 'flywheel' });
  expect(await generateLessonScene(v15)).toMatchObject({
    kind: 'invalid',
    diagnostic: { errorStage: 'domain' },
  });
});

test.each([
  'parts',
  'claim',
  'source',
  'counterexample',
  'limits',
  'roles',
])('excludes %s from new generation but completes a frozen request that admits it', async type => {
  const source = 'A field guide identifies the tracks by shape.';
  const input = unplannedInput(source);
  generateStructuredOutputMock.mockResolvedValue({ ...sceneDraft(source), type });
  expect(await generateLessonScene(input)).toMatchObject({
    kind: 'invalid',
    diagnostic: { errorStage: 'schema' },
  });
  expect(
    await generateLessonScene({
      ...input,
      allowedSceneTypes: STATIC_LESSON_SCENE_TYPES,
      supportsConceptLayout: false,
    })
  ).toMatchObject({ kind: 'scene', scene: { type } });
});

test('keeps an authored person and responsibility together in captioned concepts', async () => {
  const source = 'The coordinator books the room. The host welcomes guests.';
  const items = [
    { label: 'Coordinator', detail: 'Books the room' },
    { label: 'Host', detail: 'Welcomes guests' },
  ];
  generateStructuredOutputMock.mockResolvedValue({
    ...sceneDraft(source),
    type: 'concepts',
    conceptLayout: 'roles',
    items: items.map(item => ({ ...item, time: null, value: null, iconQueries: queries })),
  });
  const input = { ...unplannedInput(source), narration: source };
  expect(await generateLessonScene(input)).toMatchObject({
    kind: 'scene',
    scene: { type: 'concepts', conceptLayout: 'roles', items },
  });
  expect(await generateLessonScene({ ...input, supportsConceptLayout: false })).toMatchObject({
    kind: 'invalid',
    diagnostic: { errorStage: 'schema' },
  });
});

test('corrects a flat hierarchy to a tree with child details and still generates for a frozen catalog', async () => {
  const source = 'A telescope has a lens that gathers light and a mount that holds it steady.';
  const input = { ...unplannedInput(source), narration: source };
  const draft = sceneDraft(source);
  const children = [
    { ...draft.items[0], label: 'Lens', detail: 'Gathers light' },
    { ...draft.items[1], label: 'Mount', detail: 'Holds the telescope steady' },
  ];
  const hierarchy = { ...draft, title: 'Telescope', type: 'hierarchy', items: children };
  generateStructuredOutputMock.mockResolvedValueOnce(hierarchy);
  const rejected = await generateLessonScene(input);
  expect(rejected).toMatchObject({ kind: 'invalid', diagnostic: { errorStage: 'schema' } });
  expect(chooseIconsMock).not.toHaveBeenCalled();
  if (rejected.kind !== 'invalid') throw new Error('Expected a prompt correction');

  const root = { ...draft.items[0], id: 'telescope', label: 'Telescope', detail: '' };
  const branches = children.map(item => ({ ...item, id: item.label, parent: root.id }));
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...hierarchy,
    type: 'tree',
    items: [root, ...branches],
  });
  expect(
    await generateLessonScene({ ...input, retryFeedback: rejected.problems.join('\n') })
  ).toMatchObject({
    kind: 'scene',
    scene: {
      type: 'tree',
      items: [
        { id: 'telescope', label: 'Telescope' },
        { parent: 'telescope', label: 'Lens', detail: 'Gathers light' },
        { parent: 'telescope', label: 'Mount', detail: 'Holds the telescope steady' },
      ],
    },
  });

  generateStructuredOutputMock.mockResolvedValueOnce(hierarchy);
  expect(
    await generateLessonScene({ ...input, allowedSceneTypes: STATIC_LESSON_SCENE_TYPES })
  ).toMatchObject({
    kind: 'scene',
    scene: {
      type: 'hierarchy',
      items: [
        { label: 'Lens', detail: 'Gathers light' },
        { label: 'Mount', detail: 'Holds the telescope steady' },
      ],
    },
  });
});

test('generates both limits without offering a qualitative gradient, including on resume', async () => {
  const interpretations = [
    { label: 'Holes in a leaf', detail: 'They show damage.' },
    { label: 'Cause of damage', detail: 'Identifying the insect requires another observation.' },
  ];
  const source = interpretations.map(item => item.detail).join(' ');
  const draft = {
    ...sceneDraft(source),
    title: 'Reading leaf damage',
    items: interpretations.map(item => ({
      ...item,
      value: null,
      time: null,
      iconQueries: queries,
    })),
  };
  const continuum = { ...draft, type: 'continuum' };
  const input = unplannedInput(source);
  for (const request of [
    { ...input, supportsConceptLayout: true },
    { ...input, allowedSceneTypes: LessonSceneSchema.shape.type.options },
    {
      ...input,
      allowedSceneTypes: STATIC_LESSON_SCENE_TYPES,
      narration: source,
      supportsConceptLayout: false,
    },
  ]) {
    generateStructuredOutputMock.mockResolvedValueOnce(continuum);
    expect(await generateLessonScene(request)).toMatchObject({
      kind: 'invalid',
      diagnostic: { errorStage: 'schema' },
    });
    const { output } = generateStructuredOutputMock.mock.calls.at(-1)?.[0] ?? {};
    const schema = z.fromJSONSchema(output.schema);
    expect(schema.safeParse(continuum).success).toBe(false);
    const type = request.supportsConceptLayout === false ? 'limits' : 'concepts';
    generateStructuredOutputMock.mockResolvedValueOnce({ ...draft, type });
    expect(await generateLessonScene(request)).toMatchObject({
      kind: 'scene',
      scene: { type, items: interpretations },
    });
  }
});

test('generates a numeric interval with its bounds and estimate intact', async () => {
  const source =
    'The walk takes about 20 minutes, with a lower bound of 15 and an upper bound of 25.';
  const points = [
    { label: 'Minimum', value: 15 },
    { label: 'Estimate', value: 20 },
    { label: 'Maximum', value: 25 },
  ];
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...sceneDraft(source),
    title: 'Walking time',
    type: 'interval',
    unit: 'minutes',
    items: points.map(point => ({ ...point, detail: '', time: null, iconQueries: queries })),
  });
  expect(await generateLessonScene(unplannedInput(source))).toMatchObject({
    kind: 'scene',
    scene: { type: 'interval', unit: 'minutes', items: points },
  });
});

test.each([
  {
    label: 'a total offered as the scale',
    source:
      'Scale: 0–5 points. 10 points were awarded overall. Clarity earned 2, speed 3, and reliability 5.',
    wrongQuote: '10 points were awarded overall',
    actualQuote: 'Scale: 0–5 points',
    actual: 5,
  },
  {
    label: 'a scale that starts at one',
    source: 'Scale: 1–10 points. Clarity earned 2, speed 3, and reliability 5.',
    wrongQuote: 'Scale: 1–10 points',
    actualQuote: 'Scale: 1–10 points',
  },
] as const)('prepares exact values instead of $label', async example => {
  generateStructuredOutputMock.mockResolvedValue({
    plans: [{ chunk: 0, events: [], reason: 'Static scene' }],
  });
  const draft = (max: number) => ({
    ...sceneDraft(example.source),
    type: 'bars',
    items: ['Clarity', 'Speed', 'Reliability'].map((label, index) => ({
      detail: '',
      label: `${label} (out of ${max} points)`,
      value: [2, 3, 5][index],
      time: null,
      iconQueries: queries,
    })),
    max,
    unit: 'points',
  });
  const scale = (max: number, quote: string) => ({
    status: 'declared',
    scale: { quote, max, unit: 'points' },
    ranges: [{ id: 0, role: 'applies', quote: example.actualQuote, unit: 'points' }],
  });
  generateStructuredOutputMock
    .mockResolvedValueOnce(draft(10))
    .mockResolvedValueOnce(scale(10, example.wrongQuote));
  if ('actual' in example) {
    generateStructuredOutputMock
      .mockResolvedValueOnce(draft(example.actual))
      .mockResolvedValueOnce(scale(example.actual, example.actualQuote));
  } else {
    generateStructuredOutputMock.mockImplementation(async ({ output }) =>
      output.name === 'lesson_scene'
        ? draft(10)
        : { ...scale(10, example.wrongQuote), status: 'unclear', scale: null }
    );
  }
  const prepared = await prepareQuantitativePlayback(example.source);
  if ('actual' in example) {
    expect(prepared.scene).toMatchObject({
      type: 'bars',
      max: example.actual,
      unit: 'points',
      items: [
        { label: 'Clarity (out of 5 points)', value: 2 },
        { label: 'Speed (out of 5 points)', value: 3 },
        { label: 'Reliability (out of 5 points)', value: 5 },
      ],
    });
  } else {
    expect(prepared.scene).toBeUndefined();
    expect(prepared.textOnlyRanges).toEqual([{ start: 0, end: example.source.length }]);
  }
  expect(
    generateStructuredOutputMock.mock.calls.filter(([r]) => r.output.name === 'lesson_scene')
  ).toHaveLength('actual' in example ? 2 : 1);
});

test.each([
  { source: 'Scores are out of 10 points.', expected: 10 },
  { source: 'Overall the test awarded 10 points. Scores are out of 10 points.', expected: 10 },
  { source: 'Scale: 0–10 points. Scores are out of 10 points.', expected: 10 },
  {
    source: 'Scores are out of 10 points. Scale: 0–10 points.',
    citation: 'Scale: 0–10 points',
    expected: 10,
  },
  {
    source: 'Scale: 0–10 points, for all traits. Scores are out of 10 points for all traits.',
    citation: 'Scale: 0–10 points, for all traits',
    scaleQualifier: 'for all traits',
    rangeQualifiers: [', for all traits', 'for all traits'],
    expected: 10,
  },
  { source: 'Scores are out of 10 points. Scores are out of 5 points.', expected: undefined },
  { source: 'Scale: 0–5 points. Scores are out of 10 points.', expected: undefined },
  { source: 'Scale: 1–10 points. Scores are out of 10 points.', expected: undefined },
  {
    source: 'Scale: 0–10 points per week. Scores are out of 10 points.',
    rangeUnits: ['points per week', 'points'],
    expected: undefined,
  },
  {
    source: 'Scale: 0–10 points per week. Scores are out of 10 points.',
    rangeQualifiers: ['per week'],
    expected: undefined,
  },
])('prepares bars when the score scales agree in "$source"', async example => {
  const { source, expected, citation = 'Scores are out of 10 points', rangeUnits = [] } = example;
  const speech = `${source} Clarity earned 2, speed 3, and reliability 5.`;
  const items = ['Clarity', 'Speed', 'Reliability'].map((name, index) => ({
    label: `${name} (out of 10 points)`,
    value: [2, 3, 5][index],
    detail: '',
    time: null,
    iconQueries: queries,
  }));
  const draft = { ...sceneDraft(speech), type: 'bars', items, max: 10, unit: 'points' };
  generateStructuredOutputMock.mockImplementation(async ({ output, prompt }) => {
    if (output.name === 'lesson_scene') return draft;
    if (output.name !== 'bar_source_scale')
      return { plans: [{ chunk: 0, events: [], reason: 'Static scene' }] };
    const { possibleRanges } = JSON.parse(prompt) as {
      possibleRanges: { id: number; context: string }[];
    };
    return {
      status: 'declared',
      scale: { quote: citation, max: 10, unit: 'points', qualifier: example.scaleQualifier },
      ranges: possibleRanges.map(({ id, context }) => ({
        id,
        role: 'applies',
        quote: context,
        unit: rangeUnits[id] ?? 'points',
        qualifier: example.rangeQualifiers?.[id],
      })),
    };
  });
  const prepared = await prepareQuantitativePlayback(speech);
  if (expected) {
    expect(prepared.scene).toMatchObject({
      type: 'bars',
      max: expected,
      unit: 'points',
      items: items.map(({ label, value }) => ({ label, value })),
    });
  } else {
    expect(prepared.scene).toBeUndefined();
    expect(prepared.textOnlyRanges).toEqual([{ start: 0, end: speech.length }]);
  }
});

const falseMaximumExamples = [
  { source: 'Scale: 0–5 points. Overall the test awarded 10 points.', range: true },
  { source: 'Overall the test awarded 10 points. Scale: 0–5 points.', range: true },
  { source: 'Overall the test awarded 10 points.', range: false },
];

test.each(
  falseMaximumExamples.flatMap(example => [false, true].map(legacy => ({ ...example, legacy })))
)('preserves the numbers after "$source" (legacy: $legacy)', async ({ source, range, legacy }) => {
  const labels = ['Clarity', 'Speed', 'Reliability'];
  const values = [2, 3, 5];
  const speech = `${source} Clarity earned 2, speed 3, and reliability 5.`;
  const draft = {
    ...sceneDraft(speech),
    type: 'bars',
    max: 10,
    unit: 'points',
    items: labels.map((label, i) => ({
      label: `${label} (out of 10 points)`,
      detail: '',
      value: values[i],
      time: null,
      iconQueries: queries,
    })),
  };
  const rows = labels.map((label, index) => ({ label, values: [values[index]] }));
  let attempts = 0;
  generateStructuredOutputMock.mockImplementation(async ({ output }) => {
    if (output.name === 'lesson_scene') {
      attempts++;
      if (attempts === 1 || !legacy) return draft;
      return {
        ...sceneDraft(speech),
        type: 'matrix',
        variant: 'heatmap',
        items: [],
        columns: ['Points earned'],
        rows,
      };
    }
    if (output.name === 'bar_source_scale')
      return {
        status: 'declared',
        scale: { quote: 'Overall the test awarded 10 points', max: 10, unit: 'points' },
        ranges: range
          ? [{ id: 0, role: 'other-scope', quote: 'Scale: 0–5 points', unit: null }]
          : [],
      };
    return { plans: [{ chunk: 0, events: [], reason: 'Static scene' }] };
  });
  const frozenCatalog = HistoricalLessonSceneSchemas.at(-1);
  if (!frozenCatalog) throw new Error('Expected a deployed scene catalog.');
  const prepared = await prepareQuantitativePlayback(
    speech,
    legacy
      ? {
          supportsTextOnlyVisuals: false,
          useOrderedSceneSelection: true,
          allowedSceneTypes: frozenCatalog.shape.type.options,
        }
      : {}
  );
  expect(attempts).toBe(legacy ? 2 : 1);
  if (legacy) {
    expect(prepared.scene).toMatchObject({ type: 'heatmap', rows, columns: ['Points earned'] });
    expect(prepared.scene).not.toHaveProperty('max');
    expect(prepared.textOnlyRanges).toBeUndefined();
    const request = generateStructuredOutputMock.mock.calls.find(
      ([call]) => call.output.name === 'lesson_scene'
    )?.[0];
    expect(request.output.schema.properties.type.enum).not.toContain('text');
    expect(frozenCatalog.parse(prepared.scene)).toEqual(prepared.scene);
  } else {
    expect(prepared.scene).toBeUndefined();
    expect(prepared.textOnlyRanges).toEqual([{ start: 0, end: speech.length }]);
  }
});

test('keeps a lone number in prose and compares independent criteria with bars', async () => {
  const single = 'The jar contains 3 litres of water.';
  const observation = {
    label: 'Litres of water',
    value: 3,
    detail: '',
    time: null,
    iconQueries: queries,
  };
  const number = { ...sceneDraft(single), type: 'number', items: [observation] };
  generateStructuredOutputMock.mockResolvedValueOnce(number);
  expect(
    await generateLessonScene({
      ...unplannedInput(single),
      narration: single,
      allowTextFallback: true,
    })
  ).toMatchObject({ kind: 'invalid' });
  generateStructuredOutputMock.mockResolvedValueOnce({ ...number, type: 'text', items: [] });
  expect(
    await generateLessonScene({
      ...unplannedInput(single),
      narration: single,
      allowTextFallback: true,
    })
  ).toEqual({ kind: 'text' });

  const source =
    'Clarity scores 3/10 points. Speed scores 8/10 points. Reliability scores 6/10 points.';
  const criteria = [
    { label: 'Clarity (out of 10 points)', value: 3 },
    { label: 'Speed (out of 10 points)', value: 8 },
    { label: 'Reliability (out of 10 points)', value: 6 },
  ];
  const chart = {
    ...sceneDraft(source),
    title: 'Scores by criterion',
    items: criteria.map(criterion => ({ ...observation, ...criterion })),
    max: 10,
    unit: 'points',
  };
  const constrained = { ...unplannedInput(source), allowedSceneTypes: STATIC_LESSON_SCENE_TYPES };
  generateStructuredOutputMock.mockResolvedValueOnce({ ...chart, type: 'radar' });
  expect(await generateLessonScene(unplannedInput(source))).toMatchObject({ kind: 'invalid' });
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...chart,
    type: 'bars',
    items: chart.items.map(item => ({ ...item, label: item.label.replace('out of 10 ', '') })),
  });
  expect(await generateLessonScene(constrained)).toMatchObject({ kind: 'invalid' });
  generateStructuredOutputMock.mockResolvedValueOnce({ ...chart, type: 'bars' });
  generateStructuredOutputMock.mockResolvedValueOnce({
    status: 'declared',
    ranges: [],
    scale: { quote: 'Clarity scores 3/10 points', max: 10, unit: 'points' },
  });
  expect(await generateLessonScene(constrained)).toMatchObject({
    kind: 'scene',
    scene: { type: 'bars', items: criteria },
  });
});

test.each([
  {
    label: 'the full score scale',
    source: 'Scores are out of 10 points. Clarity is 3, speed is 4, and reliability is 5.',
    scale: { quote: 'Scores are out of 10 points', max: 10, unit: 'points' },
    candidate: { max: 10, unit: 'points' },
    expected: 'scene',
  },
  {
    label: 'a shared denominator in every score',
    source: 'Clarity got 3/10 points. Speed got 4/10 points. Reliability got 5/10 points.',
    scale: { quote: 'Clarity got 3/10 points', max: 10, unit: 'points' },
    candidate: { max: 10, unit: 'points' },
    expected: 'scene',
  },
  {
    label: 'a denominator written for only one of the scores',
    source: 'Clarity got 3/10 points. Speed got 4 points. Reliability got 5 points.',
    scale: { quote: 'Clarity got 3/10 points', max: 10, unit: 'points' },
    candidate: { max: 10, unit: 'points' },
    expected: 'invalid',
  },
  {
    label: 'an observed value as the maximum',
    source: 'Scores are out of 10 points. Clarity is 3, speed is 4, and reliability is 5.',
    scale: { quote: 'Scores are out of 10 points', max: 10, unit: 'points' },
    candidate: { max: 5, unit: 'points' },
    expected: 'invalid',
  },
  {
    label: 'a missing maximum when a scale is declared',
    source: 'Scores are out of 10 points. Clarity is 3, speed is 4, and reliability is 5.',
    scale: { quote: 'Scores are out of 10 points', max: 10, unit: 'points' },
    candidate: {},
    expected: 'invalid',
  },
  {
    label: 'a scale check with no visible quotation',
    source: 'Scores are out of 10 points. Clarity is 3, speed is 4, and reliability is 5.',
    scale: { quote: '', max: 10, unit: 'points' },
    candidate: { max: 10, unit: 'points' },
    expected: 'invalid',
  },
  {
    label: 'ordinary counts without a stated scale',
    source: 'Clarity received 3 votes, speed received 4, and reliability received 5.',
    scale: null,
    candidate: {},
    expected: 'scene',
  },
])('checks $label before accepting a bar chart', async ({ source, scale, candidate, expected }) => {
  const draft = {
    ...sceneDraft(source),
    title: 'Measurements by criterion',
    type: 'bars',
    items: ['Clarity', 'Speed', 'Reliability'].map((name, index) => ({
      detail: '',
      label: candidate.max ? `${name} (out of ${candidate.max} points)` : `${name} (votes)`,
      value: index + 3,
      time: null,
      iconQueries: queries,
    })),
    ...candidate,
  };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  generateStructuredOutputMock.mockImplementationOnce(async ({ prompt }) => {
    const { possibleRanges } = JSON.parse(prompt) as {
      possibleRanges: { id: number; context: string }[];
    };
    return {
      status: scale ? 'declared' : 'absent',
      ranges: possibleRanges.map(({ id, context }) => ({
        id,
        role: 'applies',
        quote: context,
        unit: 'points',
      })),
      scale,
    };
  });
  const result = await generateLessonScene(unplannedInput(source));
  expect(result.kind).toBe(expected);
  if (result.kind === 'scene') {
    expect(result.scene.max).toBe(candidate.max);
    expect(result.scene.items.map(item => item.value)).toEqual([3, 4, 5]);
  }
});

test('current and frozen workflow contracts can still read a saved continuum', () => {
  const saved = {
    title: 'Reading leaf damage',
    type: 'continuum',
    body: '',
    quote: '',
    note: '',
    groups: [],
    items: [
      { label: 'Damage', detail: 'The leaf has holes.', icon: '' },
      { label: 'Cause', detail: 'Observe the insect separately.', icon: '' },
    ],
  };
  expect(isLessonScene(saved)).toBe(true);
  for (const schema of [LessonSceneSchema, ...HistoricalLessonSceneSchemas]) {
    expect(schema.parse(saved)).toEqual(saved);
    expect(schema.safeParse({ ...saved, type: 'limits' }).success).toBe(true);
  }
});
test.each([
  'quote',
  'definition',
])('rejects retired %s output at the provider boundary', async type => {
  const source = 'Il client trova il controller tramite DNS.';
  const draft = sceneDraft(source);
  const retired = {
    ...draft,
    type,
    items: type === 'quote' ? [] : draft.items,
    quote: type === 'quote' ? source : '',
  };
  generateStructuredOutputMock.mockResolvedValueOnce(retired);
  expect(await generateLessonScene(unplannedInput(source))).toMatchObject({ kind: 'invalid' });
  const schema = z.fromJSONSchema(generateStructuredOutputMock.mock.calls[0][0].output.schema);
  expect(schema.safeParse(retired).success).toBe(false);
  generateStructuredOutputMock.mockResolvedValueOnce(sceneDraft(source));
  expect(await generateLessonScene(unplannedInput(source))).toMatchObject({
    kind: 'scene',
    scene: {
      type: 'concepts',
      items: [
        { label: 'Fonte', detail: source },
        { label: 'Riscontri', detail: '' },
      ],
    },
  });
});

test.each([
  'body',
  'note',
] as const)('rejects %s prose in captioned generation while preserving standalone scenes', async field => {
  const source = 'Il client invia una richiesta. Il server restituisce una risposta.';
  const draft = {
    ...sceneDraft(source),
    items: sceneDraft(source).items.map(item => ({ ...item, detail: '' })),
    [field]: source,
  };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  expect(await generateLessonScene(unplannedInput(source))).toMatchObject({ kind: 'scene' });
  const captioned = { ...unplannedInput(source), narration: source };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  expect(await generateLessonScene(captioned)).toMatchObject({ kind: 'invalid' });
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...sceneDraft(source),
    items: sceneDraft(source).items.map(item => ({ ...item, detail: '' })),
  });
  expect(await generateLessonScene(captioned)).toMatchObject({
    kind: 'scene',
    scene: { body: '', note: '' },
  });
});

test.each([
  { type: 'parts', supportsConceptLayout: false },
  { type: 'concepts', supportsConceptLayout: false },
] as const)('rejects glossary descriptions in captioned $type while retaining standalone details', async ({
  supportsConceptLayout,
  ...form
}) => {
  const source = 'Input and output are the two parts of the system.';
  const draft = { ...sceneDraft(source), ...form };
  const request = { ...unplannedInput(source), supportsConceptLayout };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  expect(await generateLessonScene(request)).toMatchObject({
    kind: 'scene',
    scene: {
      items: [
        { label: 'Fonte', detail: source },
        { label: 'Riscontri', detail: '' },
      ],
    },
  });
  const captioned = { ...request, narration: source };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  expect(await generateLessonScene(captioned)).toMatchObject({ kind: 'invalid' });
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...draft,
    items: draft.items.map(item => ({ ...item, detail: '' })),
  });
  expect(await generateLessonScene(captioned)).toMatchObject({
    kind: 'scene',
    scene: {
      ...form,
      items: [
        { label: 'Fonte', detail: '' },
        { label: 'Riscontri', detail: '' },
      ],
    },
  });
});

test('keeps item-specific details in a captioned adaptive grid', async () => {
  const source = 'Use a thermometer to measure temperature and a gauge to collect rainfall.';
  const items = [
    { label: 'Thermometer', detail: 'Air temperature' },
    { label: 'Rain gauge', detail: 'Rainfall collected' },
  ];
  generateStructuredOutputMock.mockResolvedValue({
    ...sceneDraft(source),
    conceptLayout: 'grid',
    items: items.map(item => ({ ...item, time: null, value: null, iconQueries: queries })),
  });
  expect(await generateLessonScene({ ...unplannedInput(source), narration: source })).toMatchObject(
    {
      kind: 'scene',
      scene: { type: 'concepts', conceptLayout: 'grid', items },
    }
  );
});

test('reserves boundary for a named inside and outside while a single scope uses concepts', async () => {
  const source = 'Members may borrow books. Visitors may only read them on site.';
  const input = unplannedInput(source);
  const singleScope = { ...sceneDraft(source), type: 'boundary' };
  generateStructuredOutputMock.mockResolvedValueOnce(singleScope);
  expect(await generateLessonScene(input)).toMatchObject({ kind: 'invalid' });
  generateStructuredOutputMock.mockResolvedValueOnce({ ...singleScope, type: 'concepts' });
  expect(await generateLessonScene(input)).toMatchObject({ kind: 'scene' });

  const groups = [
    { label: 'Members', items: ['Borrow books'] },
    { label: 'Visitors', items: ['Read on site'] },
  ];
  const groupDraft = {
    ...singleScope,
    title: 'Library membership',
    items: [],
    groups: groups.map(group => ({ ...group, iconQueries: [queries], verdict: 'none' })),
  };
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...groupDraft,
    groups: [
      { ...groupDraft.groups[0], label: 'Books' },
      { ...groupDraft.groups[1], label: 'Opening hours' },
    ],
  });
  expect(await generateLessonScene(input)).toMatchObject({ kind: 'invalid' });

  const [first, second] = groupDraft.groups;
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...groupDraft,
    groups: [
      { ...first, scopeSide: 'outside' },
      { ...second, scopeSide: 'inside' },
    ],
  });
  expect(await generateLessonScene(input)).toMatchObject({ kind: 'invalid' });

  generateStructuredOutputMock.mockResolvedValueOnce({
    ...groupDraft,
    scopeEvidence: source,
    groups: [
      { ...first, scopeSide: 'inside' },
      { ...second, scopeSide: 'outside' },
    ],
  });
  const scoped = await generateLessonScene(input);
  expect(scoped).toMatchObject({
    kind: 'scene',
    scene: { type: 'boundary', title: 'Library membership', groups },
  });
  expect(scoped).not.toHaveProperty('scene.scopeEvidence');
});

test('asks for a plain list when boundary markers have no quote for a shared scope', async () => {
  const source = 'The library has books on two floors. It opens at nine.';
  const draft = {
    ...sceneDraft(source),
    type: 'boundary',
    title: 'Library',
    items: [],
    groups: [
      {
        label: 'Books',
        items: ['On two floors'],
        iconQueries: [queries],
        verdict: 'none',
        scopeSide: 'inside',
      },
      {
        label: 'Hours',
        items: ['Opens at nine'],
        iconQueries: [queries],
        verdict: 'none',
        scopeSide: 'outside',
      },
    ],
  };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  const input = unplannedInput(source);
  const rejected = await generateLessonScene(input);
  expect(rejected).toMatchObject({
    kind: 'invalid',
    diagnostic: { errorStage: 'domain' },
    problems: [expect.stringContaining('plain concepts list')],
  });
  expect(chooseIconsMock).not.toHaveBeenCalled();
  if (rejected.kind !== 'invalid') throw new Error('Expected corrective feedback.');

  generateStructuredOutputMock.mockResolvedValueOnce({
    ...draft,
    scopeEvidence: 'Opening hours are outside the reading area.',
  });
  expect(await generateLessonScene(input)).toMatchObject({
    kind: 'invalid',
    diagnostic: { errorStage: 'domain' },
  });

  const items = [
    { label: 'Books', detail: 'On two floors', value: null, time: null, iconQueries: queries },
    { label: 'Hours', detail: 'Opens at nine', value: null, time: null, iconQueries: queries },
  ];
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...draft,
    type: 'concepts',
    groups: [],
    items,
  });
  expect(
    await generateLessonScene({ ...input, retryFeedback: rejected.problems.join('\n') })
  ).toMatchObject({
    kind: 'scene',
    scene: {
      type: 'concepts',
      groups: [],
      items: items.map(({ label, detail }) => ({ label, detail })),
    },
  });
  expect(generateStructuredOutputMock.mock.calls.at(-1)?.[0].prompt).toContain(
    'plain concepts list'
  );
});

test('offers a list-only boundary in the frozen generation catalog', async () => {
  const source = 'The pass covers local trains and city buses.';
  const draft = {
    ...sceneDraft(source),
    type: 'boundary',
    title: 'Pass coverage',
    items: ['Local trains', 'City buses'].map(label => ({
      label,
      detail: '',
      value: null,
      time: null,
      iconQueries: queries,
    })),
  };
  const input = {
    ...unplannedInput(source),
    allowedSceneTypes: ['boundary'] as const,
    supportsConceptLayout: false,
  };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  expect(await generateLessonScene(input)).toMatchObject({
    kind: 'scene',
    scene: {
      type: 'boundary',
      title: 'Pass coverage',
      items: [{ label: 'Local trains' }, { label: 'City buses' }],
    },
  });

  const request = generateStructuredOutputMock.mock.calls[0][0];
  expect(request.system.split('\nCATALOG\n')[1]).toContain(
    '- boundary: Name a scope and list at least two items it contains.'
  );
  expect(request.output.schema.properties).not.toHaveProperty('scopeEvidence');

  generateStructuredOutputMock.mockResolvedValueOnce({
    ...draft,
    items: [],
    groups: [
      { label: 'Trains', items: ['Local trains'], iconQueries: [queries], verdict: 'none' },
      { label: 'Buses', items: ['City buses'], iconQueries: [queries], verdict: 'none' },
    ],
  });
  expect(await generateLessonScene(input)).toMatchObject({ kind: 'invalid' });
});

test.each([
  String.raw`La relazione \(x^2\) costa \$5.`,
  String.raw`La relazione è \[x^2\].`,
])('preserves explicit math delimiters through structured scene generation: %s', async source => {
  generateStructuredOutputMock.mockResolvedValueOnce(
    JSON.parse(JSON.stringify(sceneDraft(source)))
  );
  expect(await generateLessonScene(unplannedInput(source))).toMatchObject({
    kind: 'scene',
    scene: { type: 'concepts', items: [{ detail: source }, { detail: '' }] },
  });
});

test('exposes a valid scene to independent preparation before icons and keeps invalid drafts private', async () => {
  const onValidatedScene = vi.fn();
  generateStructuredOutputMock.mockResolvedValueOnce(sceneDraft('Una domanda precisa.'));
  chooseIconsMock.mockImplementationOnce(async ({ scene }) => {
    expect(onValidatedScene).toHaveBeenCalledWith(scene);
    return scene;
  });
  expect(
    await generateLessonScene({ ...unplannedInput('Una domanda precisa.'), onValidatedScene })
  ).toMatchObject({ kind: 'scene' });
  onValidatedScene.mockClear();
  generateStructuredOutputMock.mockResolvedValueOnce(sceneDraft('Citazione estranea.'));
  expect(
    await generateLessonScene({ ...unplannedInput('Una domanda precisa.'), onValidatedScene })
  ).toMatchObject({ kind: 'invalid' });
  expect(onValidatedScene).not.toHaveBeenCalled();
});

test('generation honors the catalog admitted by a resumed static-scene workflow', async () => {
  const speech = proportionalScene.body;
  const draft = { ...sceneDraft(''), ...proportionalScene, intent: 'Contare.', evidence: speech };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  const input = {
    ...unplannedInput(speech),
    allowedSceneTypes: STATIC_LESSON_SCENE_TYPES,
    supportsConceptLayout: false,
  };
  expect(await generateLessonScene(input)).toMatchObject({ kind: 'invalid' });
  const request = generateStructuredOutputMock.mock.calls[0][0];
  const schema = z.fromJSONSchema(request.output.schema);
  expect(schema.safeParse(draft).success).toBe(false);
  const staticDraft = {
    ...sceneDraft(speech),
    type: 'parts',
    evidence: speech,
    intent: 'Leggere.',
  };
  expect(schema.safeParse(staticDraft).success).toBe(true);
  generateStructuredOutputMock.mockResolvedValueOnce(staticDraft);
  expect(await generateLessonScene(input)).toMatchObject({
    kind: 'scene',
    scene: { type: 'parts' },
  });
});

test.each([
  proportionalScene,
  guidedPathScene,
])('generates $type through the advertised data schema', async scene => {
  const speech =
    scene.narration ?? `${scene.body} Da 1 a 6 repliche, inizialmente 2, 128 MB ciascuna.`;
  const { items: _items, groups: _groups, ...data } = scene;
  const draft = {
    ...sceneDraft(''),
    ...data,
    intent: 'Seguire la visualizzazione.',
    evidence: speech,
    items: [],
    groups: [],
  };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  expect(await generateLessonScene(unplannedInput(speech))).toEqual({ kind: 'scene', scene });
  const request = generateStructuredOutputMock.mock.calls[0][0];
  const schema = z.fromJSONSchema(request.output.schema);
  expect(schema.safeParse(draft).success).toBe(true);
  expect(schema.safeParse({ ...draft, script: 'quantity * amountPerUnit' }).success).toBe(false);
  expect(chooseIconsMock.mock.calls[0][0].entries).toEqual([]);
});

test.each([
  proportionalScene,
  guidedPathScene,
])('rejects disabled autoplay in generated $type scenes', async scene => {
  const speech = scene.narration ?? 'Da 1 a 6 repliche, inizialmente 2, 128 MB ciascuna.';
  generateStructuredOutputMock.mockResolvedValue({
    ...sceneDraft(''),
    ...scene,
    autoplay: false,
    intent: 'Seguire.',
    evidence: speech,
  });
  expect(await generateLessonScene(unplannedInput(speech))).toMatchObject({ kind: 'invalid' });
  expect(chooseIconsMock).not.toHaveBeenCalled();
});

test('rejects invented per-unit amounts even with exact evidence', async () => {
  const speech = 'Da 1 a 6 repliche, inizialmente 2, 128 MB ciascuna.';
  generateStructuredOutputMock.mockResolvedValue({
    ...sceneDraft(''),
    ...proportionalScene,
    amountPerUnit: 256,
    intent: 'Contare.',
    evidence: speech,
  });
  expect(await generateLessonScene(unplannedInput(speech))).toMatchObject({ kind: 'invalid' });
  expect(chooseIconsMock).not.toHaveBeenCalled();
});

test.each([
  1, 2, 8, 9,
])('advertises and enforces the guided-path boundary for %i steps', async count => {
  const speech = 'The path follows these steps.';
  const draft = {
    ...sceneDraft(''),
    ...guidedPathScene,
    narration: undefined,
    evidence: speech,
    intent: 'Follow.',
    steps: Array.from({ length: count }, (_, index) => ({
      label: `Step ${index}`,
      detail: `Detail ${index}`,
    })),
  };
  generateStructuredOutputMock.mockResolvedValue(draft);
  const result = await generateLessonScene(unplannedInput(speech));
  const schema = z.fromJSONSchema(generateStructuredOutputMock.mock.calls[0][0].output.schema);
  const valid = count >= 2 && count <= 8;
  expect(schema.safeParse(draft).success).toBe(valid);
  expect(result.kind).toBe(valid ? 'scene' : 'invalid');
});

test('generates proportional quantities beyond the replica display limit', async () => {
  const scene = { ...proportionalScene, max: 1000000 };
  const speech = '1 to 1000000 units, initially 2, each requiring 128 MB.';
  const draft = { ...sceneDraft(''), ...scene, evidence: speech, intent: 'Count.' };
  generateStructuredOutputMock.mockResolvedValue(draft);
  expect(await generateLessonScene(unplannedInput(speech))).toEqual({ kind: 'scene', scene });
  expect(
    z.fromJSONSchema(generateStructuredOutputMock.mock.calls[0][0].output.schema).safeParse(draft)
      .success
  ).toBe(true);
});

test('generates a validated scene from speech without a visual plan', async () => {
  const speech = 'Quali fonti sostengono la tesi?';
  generateStructuredOutputMock.mockResolvedValueOnce(sceneDraft(speech));
  await expect(generateLessonScene(unplannedInput(speech))).resolves.toMatchObject({
    kind: 'scene',
    scene: {
      type: 'concepts',
      items: [
        { label: 'Fonte', detail: speech },
        { label: 'Riscontri', detail: '' },
      ],
    },
  });
});

test.each([
  false,
  true,
])('preserves independent computations after rejecting a disconnected diagram (planned: %s)', async planned => {
  const computations = [
    { label: 'Somma', detail: '2 + 3 = 5' },
    { label: 'Prodotto', detail: '4 × 6 = 24' },
  ];
  const lesson = 'Due calcoli indipendenti: la somma 2 + 3 = 5 e il prodotto 4 × 6 = 24.';
  const input = {
    ...unplannedInput(lesson),
    ...(planned
      ? {
          plan: {
            anchorHeading: '',
            complexity: 'simple' as const,
            concept: 'Due calcoli indipendenti',
            factualRequirements: computations.map(item => item.detail),
            coverage: 'all_elements' as const,
            coverageRationale: 'Ogni calcolo è indipendente e necessario.',
            interactionLevel: 'none' as const,
            pedagogicalGoal: 'Mostrare entrambi i calcoli.',
            title: 'Calcoli indipendenti',
            reason: 'Affiancare i due calcoli.',
            requiresDepiction: false,
            slotId: 'independent-computations',
            visualDirection: 'Un diagramma dei due calcoli.',
            visualType: 'lesson_scene' as const,
          },
        }
      : {}),
  };
  const draft = {
    ...sceneDraft(''),
    evidence: lesson,
    intent: 'Leggere entrambi i calcoli indipendenti.',
    title: 'Calcoli indipendenti',
  };
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...draft,
    type: 'flowchart',
    diagram: {
      nodes: computations.flatMap((item, index) => [
        { id: `input-${index}`, kind: 'step', label: item.label },
        { id: `result-${index}`, kind: 'end', label: item.detail },
      ]),
      edges: computations.map((item, index) => ({
        from: `input-${index}`,
        to: `result-${index}`,
        label: '',
        kind: 'call',
        evidence: item.detail,
      })),
    },
  });
  const rejected = await generateLessonScene(input);
  expect(rejected.kind).toBe('invalid');
  if (rejected.kind !== 'invalid') throw new Error('Expected a disconnected diagram rejection');
  expect(chooseIconsMock).not.toHaveBeenCalled();

  generateStructuredOutputMock.mockResolvedValueOnce({
    ...draft,
    type: 'concepts',
    conceptLayout: 'grid',
    items: computations.map(item => ({ ...item, time: null, value: null, iconQueries: queries })),
  });
  const result = await generateLessonScene({
    ...input,
    retryFeedback: rejected.problems.join('\n'),
  });
  expect(result.kind).toBe('scene');
  if (result.kind !== 'scene') throw new Error('Expected a non-graph scene');
  expect(result.scene).toMatchObject({ type: 'concepts', conceptLayout: 'grid' });
  expect(result.scene.items).toEqual(computations.map(item => ({ ...item, icon: '' })));
  expect(result.scene.diagram).toBeUndefined();
  expect(isLessonScene(result.scene)).toBe(true);
  expect(chooseIconsMock.mock.calls[0][0].entries).toHaveLength(computations.length);
});

test('validates against the excerpt actually sent, not the unseen tail of a long lesson', async () => {
  const unseenQuote = 'Quali fonti sostengono la tesi?';
  const input = unplannedInput(`${'x'.repeat(MAX_VISUAL_LESSON_CHARS)}${unseenQuote}`);
  generateStructuredOutputMock.mockResolvedValueOnce(sceneDraft(unseenQuote));
  const result = await generateLessonScene(input);
  expect(result).toMatchObject({ kind: 'invalid' });
  expect(chooseIconsMock).not.toHaveBeenCalled();
});

test.each([
  { kind: 'scene', note: '', quote: '' },
  { kind: 'scene', note: '', quote: 'la competenza è pertinente' },
  { kind: 'scene', note: 'La pertinenza dipende dalla richiesta.', quote: '' },
  {
    kind: 'invalid',
    note: 'La pertinenza dipende dalla richiesta.',
    quote: 'la competenza è pertinente',
  },
])('validates closing text before choosing icons: $kind', async ({ kind, note, quote }) => {
  generateStructuredOutputMock.mockResolvedValueOnce({
    body: '',
    criteria: [],
    diagram: null,
    evidence: 'la competenza è pertinente',
    groups: [],
    intent: 'Riconoscere i controlli da fare.',
    items: [
      { detail: '', iconQueries: queries, label: 'Pertinenza', time: null, value: null },
      { detail: '', iconQueries: queries, label: 'Riscontri', time: null, value: null },
    ],
    note,
    quote,
    relation: null,
    title: 'Valutare una fonte',
    type: 'checklist',
  });

  const outcome = await generateLessonScene({
    config: { artifact: { model: 'gpt-6-luna', provider: 'codex', reasoningEffort: 'low' } },
    lessonMarkdown: 'Una fonte è credibile quando la competenza è pertinente.',
    plan: { concept: 'Controlli', factualRequirements: [], visualType: 'lesson_scene' },
    sectionDescription: '',
    sectionTitle: 'Fonti',
    signal: new AbortController().signal,
  } as never);

  expect(outcome.kind).toBe(kind);
  expect(chooseIconsMock).toHaveBeenCalledTimes(kind === 'scene' ? 1 : 0);
  if (kind === 'invalid') {
    expect(outcome).toEqual({
      kind: 'invalid',
      diagnostic: expect.objectContaining({ type: 'Error' }),
      problems: [
        'Use either an essential closing question or a necessary note, or leave both empty.',
      ],
    });
  } else {
    expect(outcome).toMatchObject({ scene: { note, quote } });
  }
});

test('generates scenes on the provider resolved for the run, with grounded content', async () => {
  generateStructuredOutputMock.mockResolvedValueOnce({
    body: '',
    criteria: [],
    diagram: null,
    evidence: 'la competenza è pertinente',
    groups: [],
    intent: 'Riconoscere i controlli da fare.',
    items: [
      { detail: '', iconQueries: queries, label: 'Pertinenza', time: null, value: null },
      { detail: '', iconQueries: queries, label: 'Riscontri', time: null, value: null },
    ],
    note: '',
    quote: '',
    relation: null,
    title: 'Valutare una fonte',
    type: 'checklist',
  });

  const outcome = await generateLessonScene({
    config: { artifact: { model: 'gpt-6-luna', provider: 'codex', reasoningEffort: 'low' } },
    lessonMarkdown: 'Una fonte è credibile quando la competenza è pertinente.',
    plan: { concept: 'Controlli', factualRequirements: [], visualType: 'lesson_scene' },
    sectionDescription: '',
    sectionTitle: 'Fonti',
    signal: new AbortController().signal,
  } as never);

  expect(outcome).toMatchObject({ kind: 'scene', scene: { type: 'checklist' } });
  expect(generateStructuredOutputMock.mock.calls[0]?.[0]).toMatchObject({
    config: { aiProvider: 'codex' },
    slot: 'scene',
  });
  expect(chooseIconsMock.mock.calls[0]?.[0].config.aiProvider).toBe('codex');
});

test('grounds support quotations across source whitespace without changing scene text', async () => {
  const speech = 'The client sends a request;\nthe server returns a response.';
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...sceneDraft(speech),
    evidence: 'The client sends a request; the server returns a response.',
  });
  expect(await generateLessonScene(unplannedInput(speech))).toMatchObject({
    kind: 'scene',
    scene: {
      items: [
        { label: 'Fonte', detail: speech },
        { label: 'Riscontri', detail: '' },
      ],
    },
  });
});

test('reports ungrounded evidence as contract problems instead of a scene', async () => {
  generateStructuredOutputMock.mockResolvedValueOnce({
    body: '',
    criteria: [],
    diagram: null,
    evidence: 'una frase che la lezione non contiene',
    groups: [],
    intent: 'Riconoscere i controlli da fare.',
    items: [
      { detail: '', iconQueries: queries, label: 'Pertinenza', time: null, value: null },
      { detail: '', iconQueries: queries, label: 'Riscontri', time: null, value: null },
    ],
    note: '',
    quote: '',
    relation: null,
    title: 'Valutare una fonte',
    type: 'checklist',
  });

  await expect(
    generateLessonScene({
      config: {
        artifact: { model: 'openai/gpt-6-luna', provider: 'openrouter', reasoningEffort: 'low' },
      },
      lessonMarkdown: 'Una fonte è credibile quando la competenza è pertinente.',
      plan: { concept: 'Controlli', factualRequirements: [], visualType: 'lesson_scene' },
      sectionDescription: '',
      sectionTitle: 'Fonti',
      signal: new AbortController().signal,
    } as never)
  ).resolves.toEqual({
    kind: 'invalid',
    diagnostic: expect.objectContaining({ type: 'Error' }),
    problems: ['evidence must be an exact quotation from the lesson.'],
  });
});

test('reports a malformed answer as a contract problem instead of throwing', async () => {
  generateStructuredOutputMock.mockResolvedValueOnce({
    title: 'Valutare una fonte',
    type: 'matrix',
  });

  await expect(
    generateLessonScene({
      config: { artifact: { model: 'gpt-6-luna', provider: 'codex', reasoningEffort: 'low' } },
      lessonMarkdown: 'Una fonte è credibile quando la competenza è pertinente.',
      plan: { concept: 'Controlli', factualRequirements: [], visualType: 'lesson_scene' },
      sectionDescription: '',
      sectionTitle: 'Fonti',
      signal: new AbortController().signal,
    } as never)
  ).resolves.toEqual({
    kind: 'invalid',
    diagnostic: expect.objectContaining({ type: 'Error' }),
    problems: ['The answer must follow the requested JSON structure.'],
  });
});

test('reports an unparsable answer as a contract problem', async () => {
  generateStructuredOutputMock.mockRejectedValueOnce(
    new SyntaxError('Unexpected end of JSON input')
  );

  await expect(
    generateLessonScene({
      config: { artifact: { model: 'gpt-6-luna', provider: 'codex', reasoningEffort: 'low' } },
      lessonMarkdown: 'Una fonte è credibile quando la competenza è pertinente.',
      plan: { concept: 'Controlli', factualRequirements: [], visualType: 'lesson_scene' },
      sectionDescription: '',
      sectionTitle: 'Fonti',
      signal: new AbortController().signal,
    } as never)
  ).resolves.toEqual({
    kind: 'invalid',
    diagnostic: expect.objectContaining({ type: 'Error' }),
    problems: ['The answer must follow the requested JSON structure.'],
  });
});

test.each([
  proportionalScene,
  guidedPathScene,
])('rejects model-authored durations for $type', async scene => {
  const speech = scene.narration ?? '1 2 6 128';
  const draft = { ...sceneDraft(''), ...scene, evidence: speech, durationMs: 3600000 };
  generateStructuredOutputMock.mockResolvedValue(draft);
  expect(await generateLessonScene(unplannedInput(speech))).toMatchObject({ kind: 'invalid' });
  const schema = z.fromJSONSchema(generateStructuredOutputMock.mock.calls[0][0].output.schema);
  expect(schema.safeParse(draft).success).toBe(false);
  expect(chooseIconsMock).not.toHaveBeenCalled();
});

test('generation requires supplied narration to preserve source grounding and all stored anchors', async () => {
  const speech = guidedPathScene.narration as string;
  const draft = { ...sceneDraft(''), ...guidedPathScene, evidence: speech };
  for (const narration of [speech.split('.')[0], speech.replace('l’API', 'il controllo')]) {
    generateStructuredOutputMock.mockResolvedValue({ ...draft, narration });
    expect(await generateLessonScene(unplannedInput(speech))).toMatchObject({ kind: 'invalid' });
  }
  expect(chooseIconsMock).not.toHaveBeenCalled();
  generateStructuredOutputMock.mockResolvedValue(draft);
  const result = await generateLessonScene(unplannedInput(speech));
  expect(result.kind).toBe('scene');
  if (result.kind !== 'scene') throw new Error('Expected a generated scene');
  expect(isLessonScene(result.scene)).toBe(true);
});

test.each([
  ...LAB_QUICK_SCENES.filter(scene => scene.type !== 'radar'),
  LAB_COMPOSITION_SCENE,
])('generates the lab $type fields and all icon slots', async example => {
  const scaleEvidence =
    example.type === 'heatmap' ? `scale: 0–${example.max} ${example.unit}` : undefined;
  const source = `${LAB_COMPOSITION_SOURCE}\nExample data: ${JSON.stringify(example, null, 2)}${scaleEvidence ? `\n${scaleEvidence}.` : ''}`;
  const { items, groups, ...fields } = example;
  const {
    icon: centerIcon,
    panels,
    ...content
  } = fields as typeof fields & { icon?: string; panels?: typeof LAB_COMPOSITION_SCENE.panels };
  const draft = {
    ...sceneDraft(''),
    ...content,
    ...(scaleEvidence ? { scaleEvidence } : {}),
    ...(example.type === 'proportional-static'
      ? { type: 'proportional', variant: example.type }
      : {}),
    ...(example.type === 'heatmap' || example.type === 'security'
      ? { type: 'matrix', variant: example.type }
      : {}),
    intent: 'Understand the example.',
    evidence: LAB_COMPOSITION_SOURCE,
    items: items.map(item => {
      const { icon: _icon, ...data } = item;
      return {
        ...data,
        value: 'value' in item ? item.value : null,
        time: null,
        iconQueries: queries,
      };
    }),
    groups: groups.map(group => {
      const { icons: _icons, icon, ...data } = group as typeof group & { icon?: string };
      return {
        ...data,
        verdict: 'none',
        iconQueries: group.items.map(() => queries),
        ...(icon ? { groupIconQueries: queries } : {}),
      };
    }),
    ...(centerIcon ? { iconQueries: queries } : {}),
    ...(panels
      ? {
          panels: panels.map(panel => ({
            ...panel,
            items: panel.items.map(({ icon: _icon, ...item }) => ({
              ...item,
              iconQueries: queries,
            })),
          })),
        }
      : {}),
  };
  generateStructuredOutputMock.mockResolvedValueOnce(draft);
  if (example.type === 'heatmap' && scaleEvidence && example.max && example.unit)
    confirmHeatmapScale(scaleEvidence, example.unit);
  const result = await generateLessonScene(unplannedInput(source));
  expect(result.kind).toBe('scene');
  if (result.kind !== 'scene') throw new Error(JSON.stringify(result.problems));
  const withoutIcons = (scene: typeof result.scene) => ({
    ...scene,
    ...(scene.icon !== undefined ? { icon: '' } : {}),
    items: scene.items.map(item => ({ ...item, icon: '' })),
    groups: scene.groups.map(group => ({
      ...group,
      icons: group.icons.map(() => ''),
      ...(group.icon !== undefined ? { icon: '' } : {}),
    })),
    ...(scene.panels
      ? {
          panels: scene.panels.map(panel => ({
            ...panel,
            items: panel.items.map(item => ({ ...item, icon: '' })),
          })),
        }
      : {}),
  });
  expect(result.scene).toEqual(withoutIcons(example));
  const expectedSlots = [
    ...items.map((_, item) => ({ kind: 'item', item })),
    ...groups.flatMap((group, groupIndex) =>
      group.items.map((_, entry) => ({ kind: 'group', group: groupIndex, entry }))
    ),
    ...groups.flatMap((group, groupIndex) =>
      'icon' in group ? [{ kind: 'group-icon', group: groupIndex }] : []
    ),
    ...(centerIcon ? [{ kind: 'center' }] : []),
    ...(panels ?? []).flatMap((panel, panelIndex) =>
      panel.items.map((_, item) => ({ kind: 'panel', panel: panelIndex, item }))
    ),
  ];
  expect(
    chooseIconsMock.mock.calls[0][0].entries.map((entry: { slot: unknown }) => entry.slot)
  ).toEqual(expectedSlots);
  const schema = z.fromJSONSchema(generateStructuredOutputMock.mock.calls[0][0].output.schema);
  expect(schema.safeParse(draft).success).toBe(true);
});

test('rejects invented quantitative quick data before icon selection', async () => {
  const source =
    'Mattina 4, pomeriggio 3, sera 5 e notte 4, su un massimo di 5 richieste. Poi torna mattina.';
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...sceneDraft(''),
    type: 'polar',
    title: 'Richieste nella giornata',
    evidence: source,
    max: 5,
    unit: 'richieste',
    items: [2, 3, 5, 4].map(value => ({
      label: 'Criterio',
      detail: '',
      value,
      time: null,
      iconQueries: queries,
    })),
  });
  expect(await generateLessonScene(unplannedInput(source))).toEqual({
    kind: 'invalid',
    diagnostic: expect.objectContaining({ type: 'Error' }),
    problems: ['Quantitative values must appear in the lesson.'],
  });
  expect(chooseIconsMock).not.toHaveBeenCalled();
});

test.each([
  undefined,
  '   ',
])('ignores center icon queries without a named center %#', async center => {
  const source = 'Una domanda esatta.';
  generateStructuredOutputMock.mockResolvedValueOnce({
    ...sceneDraft(source),
    center,
    iconQueries: queries,
  });
  const result = await generateLessonScene(unplannedInput(source));
  expect(result.kind).toBe('scene');
  if (result.kind !== 'scene') throw new Error('Expected a generated scene');
  expect(result.scene).not.toHaveProperty('icon');
  expect(chooseIconsMock.mock.calls[0][0].entries.map(entry => entry.slot.kind)).toEqual([
    'item',
    'item',
  ]);
});

test('reports schema paths and transport without retaining unknown model fields', async () => {
  generateStructuredOutputMock.mockImplementation(async request => {
    request.onOutputPath?.('json-envelope');
    return {
      ...sceneDraft('Source sentence.'),
      private_unexpected_field: 'private course content',
    };
  });
  const outcome = await generateLessonScene(unplannedInput('Source sentence.'));
  expect(outcome).toMatchObject({ kind: 'invalid' });
  if (outcome.kind !== 'invalid') throw new Error('Expected invalid scene');
  expect(JSON.parse(String(outcome.diagnostic?.originalMessage))).toEqual({
    outputPath: 'json-envelope',
    stage: 'schema',
    problems: [{ code: 'unrecognized_keys', path: [] }],
  });
  expect(JSON.stringify(outcome.diagnostic)).not.toContain('private');
});

test.each([
  { name: 'empty', source: 'A client sends a request.', evidence: '  ', outcome: 'empty' },
  {
    name: 'controlled paraphrase',
    source: 'A client sends a request.',
    evidence: 'The client issues a request.',
    outcome: 'absent',
  },
  {
    name: 'controlled Markdown representation mismatch',
    source: 'A **client** sends a request.',
    evidence: 'A client sends a request.',
    outcome: 'representation-mismatch',
  },
  {
    name: 'controlled math delimiter mismatch',
    source: 'The value is $x=1$.',
    evidence: 'The value is x=1.',
    outcome: 'representation-mismatch',
  },
  {
    name: 'outside the supplied excerpt',
    source: `${'x'.repeat(MAX_VISUAL_LESSON_CHARS)}A client sends a request.`,
    evidence: 'A client sends a request.',
    outcome: 'outside-excerpt',
  },
])('retains text-free comparison evidence for $name', async ({ source, evidence, outcome }) => {
  generateStructuredOutputMock.mockImplementation(async request => {
    request.onOutputPath?.('direct');
    return { ...sceneDraft(''), evidence };
  });
  const result = await generateLessonScene(unplannedInput(source));
  expect(result.kind).toBe('invalid');
  if (result.kind !== 'invalid') throw new Error('Expected invalid scene');
  expect(JSON.parse(String(result.diagnostic?.originalMessage))).toMatchObject({
    outputPath: 'direct',
    stage: 'domain',
    supportComparison: {
      outcome,
      sourceChars: source.length,
      excerptChars: Math.min(source.length, MAX_VISUAL_LESSON_CHARS),
      evidenceChars: evidence.length,
      normalizedEvidenceChars: evidence.trim().length,
    },
  });
  expect(JSON.stringify(result.diagnostic)).not.toContain('client');
  expect(chooseIconsMock).not.toHaveBeenCalled();
});

test('text fallback rejection retains the same comparison diagnostic', async () => {
  generateStructuredOutputMock.mockResolvedValue({
    ...sceneDraft(''),
    type: 'text',
    evidence: 'A different sentence.',
  });
  const result = await generateLessonScene({
    ...unplannedInput('Source sentence.'),
    allowTextFallback: true,
  });
  expect(result.kind).toBe('invalid');
  if (result.kind !== 'invalid') throw new Error('Expected invalid scene');
  expect(JSON.parse(String(result.diagnostic?.originalMessage))).toMatchObject({
    stage: 'domain',
    supportComparison: { outcome: 'absent' },
  });
});

import {
  FORMULA_SPOTLIGHT_MARKDOWN,
  FORMULA_SPOTLIGHT_SPEECH,
  formulaSpotlight,
} from '../../helpers/formulaSpotlight';

test('the model can choose a spotlight from authored math with canonical spoken anchors', async () => {
  generateStructuredOutputMock.mockResolvedValue({
    ...sceneDraft(''),
    ...formulaSpotlight,
    evidence: FORMULA_SPOTLIGHT_MARKDOWN,
    intent: 'Explain the symbols.',
  });
  const result = await generateLessonScene({
    ...unplannedInput(FORMULA_SPOTLIGHT_MARKDOWN),
    narration: FORMULA_SPOTLIGHT_SPEECH,
    allowTextFallback: true,
  });
  expect(result).toEqual({ kind: 'scene', scene: formulaSpotlight });
  expect(
    z.fromJSONSchema(generateStructuredOutputMock.mock.calls[0][0].output.schema).safeParse({
      ...sceneDraft(''),
      ...formulaSpotlight,
      evidence: FORMULA_SPOTLIGHT_MARKDOWN,
      intent: 'Explain.',
    }).success
  ).toBe(true);
});

test('explicit text fallback needs exact evidence and stays available to the model', async () => {
  generateStructuredOutputMock.mockResolvedValue({
    ...sceneDraft(''),
    type: 'text',
    evidence: 'Una frase.',
  });
  expect(
    await generateLessonScene({ ...unplannedInput('Una frase.'), allowTextFallback: true })
  ).toEqual({ kind: 'text' });
  expect(await generateLessonScene(unplannedInput('Una frase.'))).toMatchObject({
    kind: 'invalid',
  });
  expect(
    await generateLessonScene({ ...unplannedInput('Altra frase.'), allowTextFallback: true })
  ).toMatchObject({ kind: 'invalid' });
});

test('keeps a valid text-only recovery after an invalid playback studio response', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'graph');
  const speech = 'Questa spiegazione appartiene alle didascalie.';
  generateStructuredOutputMock
    .mockResolvedValue({ plans: [{ chunk: 0, events: [], reason: 'Static' }] })
    .mockResolvedValueOnce({ invalid: true })
    .mockResolvedValueOnce({
      ...sceneDraft(''),
      type: 'text',
      evidence: speech,
    });
  const result = await prepareQuantitativePlayback(speech, {
    studioLanguage: 'Italiano',
    allowedSceneTypes: ['geometry', 'concepts'],
  });
  expect(result?.scene).toBeUndefined();
  expect(result?.textOnlyRanges).toEqual([{ start: 0, end: speech.length }]);
});

test('preserves a catalog handoff across correction of a playback scene', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const speech = 'Ada consegna il modulo a Bruno. Carla consegna una copia a Bruno.';
  const draft = {
    ...sceneDraft(speech),
    type: 'flowchart',
    items: [],
    diagram: {
      nodes: ['Ada', 'Carla', 'Bruno'].map(label => ({
        id: label.toLowerCase(),
        label,
        kind: 'step',
      })),
      edges: [
        { from: 'ada', to: 'bruno', label: '', kind: 'call', evidence: 'il modulo a Bruno' },
        { from: 'carla', to: 'bruno', label: '', kind: 'call', evidence: 'una copia a Bruno' },
      ],
    },
  };
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({ route: 'other', reason: 'existing-form' })
    .mockResolvedValueOnce({ ...draft, diagram: null })
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({ route: 'other', reason: 'no-visual-value' })
    .mockResolvedValueOnce(draft)
    .mockResolvedValue({ plans: [{ chunk: 0, events: [], reason: 'Static' }] });

  const result = await prepareQuantitativePlayback(speech, {
    studioLanguage: 'Italiano',
    requireWhiteboardValue: true,
    allowedSceneTypes: ['concepts', 'flowchart', 'geometry'],
    allowedGeometryStudios: ['diagram'],
  });
  expect(result?.scene).toMatchObject({ type: 'flowchart' });
  expect(result?.textOnlyRanges).toBeUndefined();
});

test('preserves a catalog handoff when playback rejects an incomplete spotlight', async () => {
  vi.stubEnv('LESSON_STUDIOS_ENABLED', 'diagram');
  const markdown = `${FORMULA_SPOTLIGHT_MARKDOWN} Anche $e=mc^2$ è una formula.`;
  const sources = [{ type: 'markdown' as const, markdown }];
  const [block] = segmentLessonPlayback(sources);
  const catalogDraft = sceneDraft('La probabilità');
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({ route: 'other', reason: 'existing-form' })
    .mockResolvedValueOnce({ ...catalogDraft, ...formulaSpotlight })
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({ route: 'other', reason: 'no-visual-value' })
    .mockResolvedValueOnce(catalogDraft)
    .mockResolvedValue({ plans: [{ chunk: 0, events: [], reason: 'Static' }] });

  const result = await prepareQuantitativePlayback(block.speech, {
    block,
    lesson: { title: 'Formule', sources },
    studioLanguage: 'Italiano',
    supportsVisualSections: false,
    requireWhiteboardValue: true,
    allowedSceneTypes: ['concepts', 'formula-spotlight', 'geometry'],
    allowedGeometryStudios: ['diagram'],
  });
  expect(result?.scene).toMatchObject({ type: 'concepts' });
  expect(result?.textOnlyRanges).toBeUndefined();
});

test.each([
  'Una formula\nillustrata.',
  'Una formula  illustrata.',
])('accepts text evidence when source whitespace varies: %s', async source => {
  generateStructuredOutputMock.mockResolvedValue({
    ...sceneDraft(''),
    type: 'text',
    evidence: 'Una formula illustrata.',
  });
  expect(await generateLessonScene({ ...unplannedInput(source), allowTextFallback: true })).toEqual(
    { kind: 'text' }
  );
});

test.each([
  'guided-path',
  'proportional',
] as const)('validates %s cues against spoken math while grounding quantities in source text', async type => {
  const source =
    'Consideriamo $x$. Poi osserviamo $y$. Da 1 a 6 repliche, inizialmente 2, 128 MB ciascuna.';
  const narration =
    'Consideriamo ics. Poi osserviamo ipsilon. Da uno a sei repliche, inizialmente due, centoventotto megabyte ciascuna.';
  const sceneFor = (anchors: readonly string[]) =>
    type === 'guided-path'
      ? {
          ...guidedPathScene,
          body: '',
          narration: undefined,
          steps: [
            { label: 'Prima quantità', detail: 'Osserva la prima.', anchor: anchors[0] },
            { label: 'Seconda quantità', detail: 'Osserva la seconda.', anchor: anchors[1] },
          ],
        }
      : {
          ...proportionalScene,
          body: '',
          narration: undefined,
          cues: [
            { anchor: anchors[0], value: 2 },
            { anchor: anchors[1], value: 6 },
          ],
        };
  const scene = sceneFor(['Consideriamo ics', 'Poi osserviamo ipsilon']);
  const draft = { ...sceneDraft(''), ...scene, evidence: source, intent: 'Follow the quantities.' };
  const input = { ...unplannedInput(source), narration };
  generateStructuredOutputMock.mockResolvedValue(draft);
  expect(await generateLessonScene(input)).toMatchObject({ kind: 'scene', scene: { type } });
  const rawAnchors = { ...draft, ...sceneFor(['Consideriamo $x$', 'Poi osserviamo $y$']) };
  generateStructuredOutputMock.mockResolvedValue(rawAnchors);
  expect(await generateLessonScene(input)).toMatchObject({ kind: 'invalid' });
  if (type === 'proportional') {
    generateStructuredOutputMock.mockResolvedValue({ ...draft, amountPerUnit: 256 });
    expect(await generateLessonScene(input)).toMatchObject({ kind: 'invalid' });
  }
});

test('admits a spotlight only when the caller supplies canonical narration', async () => {
  const draft = {
    ...sceneDraft(''),
    ...formulaSpotlight,
    evidence: FORMULA_SPOTLIGHT_MARKDOWN,
    intent: 'Explain the symbols.',
  };
  generateStructuredOutputMock.mockResolvedValue(draft);
  expect(await generateLessonScene(unplannedInput(FORMULA_SPOTLIGHT_MARKDOWN))).toMatchObject({
    kind: 'invalid',
  });
  const schema = z.fromJSONSchema(generateStructuredOutputMock.mock.calls[0][0].output.schema);
  expect(schema.safeParse(draft).success).toBe(false);
});
test('keeps transcription provenance separate from the admissible scene passage', async () => {
  const speech = 'Quali fonti sostengono la tesi?';
  const sourceProvenance = {
    kind: 'vision-transcription' as const,
    sources: [{ title: 'Synthetic notes', transcribedPages: [7] }],
  };
  generateStructuredOutputMock.mockResolvedValueOnce(sceneDraft(speech));
  const request = { ...unplannedInput(speech), sourceProvenance };
  expect(await generateLessonScene(request)).toMatchObject({
    kind: 'scene',
    scene: {
      items: [
        { label: 'Fonte', detail: speech },
        { label: 'Riscontri', detail: '' },
      ],
    },
  });
  const prompt = generateStructuredOutputMock.mock.calls[0][0].prompt as string;
  const metadata = prompt.split('\n').find(line => line.startsWith('Source provenance: '));
  expect(JSON.parse(metadata?.slice('Source provenance: '.length) || 'null')).toEqual(
    sourceProvenance
  );
});
