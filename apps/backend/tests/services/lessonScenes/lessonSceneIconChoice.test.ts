import { diagramViewports, renderDiagramFrame } from '@shared/lessonStudios/diagram';
import type { LessonScene } from '@shared/playback/lessonScene';
import { beforeEach, expect, test, vi } from 'vitest';

const { generateStructuredOutputMock } = vi.hoisted(() => ({
  generateStructuredOutputMock: vi.fn(),
}));

vi.mock('../../../src/services/providers/structuredGeneration.js', () => ({
  generateStructuredOutput: generateStructuredOutputMock,
}));

// Each query text embeds to a one-hot vector over a tiny catalog, so retrieval is predictable.
const ICONS = ['school', 'search', 'file-text', 'certificate', 'point', 'device-desktop'];
vi.mock('../../../src/services/lessonScenes/lessonSceneIcons.js', () => ({
  describeTablerIcon: (icon: { name: string }) => `${icon.name} [-: ]`,
  embedTexts: vi.fn(async (_model: string, texts: string[]) =>
    texts.map(text => Float32Array.from(ICONS, name => (text.includes(name) ? 1 : 0)))
  ),
  loadIconIndex: vi.fn(async () => ({
    icons: ICONS.map(name => ({ category: '', name, tags: [] })),
    vectors: ICONS.map((_, row) =>
      Float32Array.from(ICONS, (_, column) => (row === column ? 1 : 0))
    ),
  })),
  nearestIcons: (
    index: { icons: { name: string }[]; vectors: Float32Array[] },
    query: Float32Array,
    count: number
  ) =>
    index.vectors
      .map((vector, row) => ({
        row,
        score: vector.reduce((sum, value, i) => sum + value * (query[i] ?? 0), 0),
      }))
      .filter(({ score }) => score > 0)
      .sort((first, second) => second.score - first.score)
      .slice(0, count)
      .map(({ row }) => index.icons[row]),
}));

import { getGlobalModelConfig } from '../../../src/config/modelConfig.js';
import { selectLessonDiagram } from '../../../src/services/lessonScenes/lessonDiagramSelection.js';
import { chooseLessonSceneIcons } from '../../../src/services/lessonScenes/lessonSceneIconChoice.js';
import { embedTexts } from '../../../src/services/lessonScenes/lessonSceneIcons.js';
import { LAB_COMPOSITION_SCENE, LAB_QUICK_SCENES } from '../../helpers/lessonSceneLabExamples';

const scene: LessonScene = {
  body: '',
  groups: [],
  items: [
    { detail: '', icon: '', label: 'Competenza' },
    { detail: '', icon: '', label: 'Prove' },
  ],
  note: '',
  quote: '',
  title: 'Valutare una fonte',
  type: 'checklist',
};

const entries = [
  {
    queries: { action: 'study', concept: 'expertise', object: 'school' },
    slot: { item: 0, kind: 'item' as const },
    text: 'Competenza',
  },
  {
    queries: { action: 'search', concept: 'evidence from school', object: 'file-text' },
    slot: { item: 1, kind: 'item' as const },
    text: 'Prove',
  },
];

beforeEach(() => {
  generateStructuredOutputMock.mockReset();
});

test('keeps a semantic whiteboard match when a retry for another card fails', async () => {
  const workstationConcept = 'networked office workstations';
  let retried = false;
  generateStructuredOutputMock.mockImplementation(async ({ output }) => {
    switch (output.name) {
      case 'lesson_specialist_claim':
        return { studio: 'none', imageFit: false };
      case 'lesson_whiteboard_extraction':
        return {
          route: 'diagram',
          spec: {
            kind: 'whiteboard',
            title: 'Dipendenza di stampa',
            entities: [
              {
                id: 'workstations',
                label: 'Postazioni B',
                iconConcept: workstationConcept,
                anchor: 'postazioni B',
              },
              { id: 'printers', label: 'Stampanti B', iconConcept: 'point', anchor: 'stampanti B' },
              { id: 'network', label: 'Rete', anchor: 'rete' },
            ],
            relations: [
              { kind: 'arrow', from: 'workstations', to: 'printers', label: 'stampano su' },
              { kind: 'arrow', from: 'network', to: 'printers', label: 'collega' },
            ],
          },
        };
      case 'lesson_scene_icons':
        if (retried) throw new Error('Icon choice provider failed');
        retried = true;
        return {
          choices: [
            { slot: 'workstations', concept: 'postazione', icon: 'device-desktop' },
            { slot: 'printers', concept: 'stampa', icon: 'point' },
          ],
        };
      case 'lesson_whiteboard_source_review':
        return { supported: true };
      default:
        throw new Error(`Unexpected model call: ${output.name}`);
    }
  });
  vi.mocked(embedTexts).mockImplementationOnce(async (_model, texts) =>
    texts.map(text =>
      Float32Array.from(ICONS, name =>
        Number(text === workstationConcept ? name === 'device-desktop' : text === name)
      )
    )
  );
  const section = 'Le postazioni B stampano su stampanti B. La rete collega le stampanti.';
  const result = await selectLessonDiagram({
    section,
    narration: section,
    decisionId: 'test-diagram-icons',
    config: getGlobalModelConfig(),
    model: { provider: 'openrouter', model: 'openai/gpt-6-luna', reasoningEffort: 'none' },
    signal: new AbortController().signal,
    tryImage: async () => undefined,
  });
  if (
    result?.route !== 'scene' ||
    result.scene.type !== 'geometry' ||
    result.scene.geometryStudio.id !== 'diagram' ||
    result.scene.geometryStudio.spec.kind !== 'whiteboard'
  )
    throw new Error('Expected the whiteboard to play');
  expect(result.scene.geometryStudio.spec.nodes.map(({ label, icon }) => [label, icon])).toEqual([
    ['Postazioni B', 'device-desktop'],
    ['Stampanti B', undefined],
    ['Rete', undefined],
  ]);
});

test('omits a declined drawing glyph while its beat can still hide a shape', async () => {
  generateStructuredOutputMock
    .mockResolvedValueOnce({ studio: 'none', imageFit: false })
    .mockResolvedValueOnce({
      route: 'diagram',
      spec: {
        kind: 'drawing',
        title: 'Disegno',
        world: [12, 6],
        parts: [
          { id: 'mark', kind: 'point', at: [3, 3] },
          { id: 'accepted', kind: 'icon', keyword: 'device-desktop', at: [6, 3] },
          { id: 'declined', kind: 'icon', keyword: 'school', at: [9, 3] },
        ],
        beats: [{ show: ['mark'] }, { show: ['accepted'] }, { show: ['declined'], hide: ['mark'] }],
      },
    })
    .mockResolvedValueOnce({
      choices: [
        { slot: 'accepted', concept: 'computer', icon: 'device-desktop' },
        { slot: 'declined', concept: 'school', icon: '' },
      ],
    })
    .mockResolvedValueOnce({ supported: true });
  const section = 'Prima appare un punto. Poi appare una postazione di lavoro. Infine la pausa.';
  const result = await selectLessonDiagram({
    section,
    narration: section,
    decisionId: 'test-drawing-icons',
    config: getGlobalModelConfig(),
    model: { provider: 'openrouter', model: 'openai/gpt-6-luna', reasoningEffort: 'none' },
    signal: new AbortController().signal,
    tryImage: async () => undefined,
  });
  if (
    result?.route !== 'scene' ||
    result.scene.type !== 'geometry' ||
    result.scene.geometryStudio.id !== 'diagram' ||
    result.scene.geometryStudio.spec.kind !== 'drawing'
  )
    throw new Error('Expected the drawing to play');
  const spec = result.scene.geometryStudio.spec;
  const frame = renderDiagramFrame(spec, diagramViewports.briefPhone, 2, 1, {
    'device-desktop': [['path', { d: 'M 4 7 h 16' }]],
    point: [['circle', { cx: '12', cy: '12', r: '2' }]],
    school: [['path', { d: 'M 4 8 h 16' }]],
  });
  expect(frame.problems).toEqual([]);
  expect(frame.surface.children.map(child => child.tag)).toEqual(['g']);
  expect(frame.surface.children[0].children[0].attrs.d).toBe('M 4 7 h 16');
});

test('applies resolved icons to group headings, entities, centers, and composition items', async () => {
  const integration = LAB_QUICK_SCENES.find(scene => scene.type === 'integration');
  if (!integration) throw new Error('Missing integration example');
  const grouped = {
    ...integration,
    groups: integration.groups.map(group => ({ ...group, icon: '' })),
  };
  const slots = [
    { kind: 'center' as const },
    { kind: 'group-icon' as const, group: 0 },
    { kind: 'group' as const, group: 0, entry: 0 },
  ];
  generateStructuredOutputMock.mockResolvedValueOnce({
    choices: [
      { slot: 'center', concept: 'same meaning', icon: 'school' },
      { slot: 'groups.0.icon', concept: 'same meaning', icon: 'school' },
      { slot: 'groups.0.items.0', concept: 'same meaning', icon: 'school' },
    ],
  });
  const chosen = await chooseLessonSceneIcons({
    config: getGlobalModelConfig(),
    scene: grouped,
    signal: new AbortController().signal,
    entries: slots.map(slot => ({
      slot,
      text: 'school',
      queries: { action: 'school', object: 'school', concept: 'school' },
    })),
  });
  expect(chosen.icon).toBe('school');
  expect(chosen.groups[0].icon).toBe('school');
  expect(chosen.groups[0].icons[0]).toBe('school');
  generateStructuredOutputMock.mockResolvedValueOnce({
    choices: [{ slot: 'panels.0.items.0', concept: 'same meaning', icon: 'school' }],
  });
  const composition = await chooseLessonSceneIcons({
    config: getGlobalModelConfig(),
    scene: LAB_COMPOSITION_SCENE,
    signal: new AbortController().signal,
    entries: [
      {
        slot: { kind: 'panel', panel: 0, item: 0 },
        text: 'school',
        queries: { action: 'school', object: 'school', concept: 'school' },
      },
    ],
  });
  expect(composition.panels?.[0].items[0].icon).toBe('school');
  expect(composition.panels?.[1].items[0].icon).toBe('point');
});

test('chooses icons only among retrieved candidates and retries a reused icon', async () => {
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      choices: [
        { concept: 'competenza', icon: 'school', slot: 'items.0' },
        { concept: 'prove', icon: 'school', slot: 'items.1' },
      ],
    })
    .mockResolvedValueOnce({
      choices: [
        { concept: 'competenza', icon: 'school', slot: 'items.0' },
        { concept: 'prove', icon: 'file-text', slot: 'items.1' },
      ],
    });

  const chosen = await chooseLessonSceneIcons({
    config: getGlobalModelConfig(),
    entries,
    scene,
    signal: new AbortController().signal,
  });

  expect(chosen.items.map(item => item.icon)).toEqual(['school', 'file-text']);
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(2);
  expect(generateStructuredOutputMock.mock.calls[1]?.[0]).toMatchObject({ slot: 'sceneIcon' });
  expect(generateStructuredOutputMock.mock.calls[1]?.[0].prompt).toContain('(school)');
});

test('falls back to a neutral icon when the chooser never returns a valid candidate', async () => {
  generateStructuredOutputMock.mockResolvedValue({
    choices: [
      { concept: 'competenza', icon: 'rocket', slot: 'items.0' },
      { concept: 'prove', icon: 'search', slot: 'items.1' },
    ],
  });

  const chosen = await chooseLessonSceneIcons({
    config: getGlobalModelConfig(),
    entries,
    scene,
    signal: new AbortController().signal,
  });

  expect(chosen.items.map(item => item.icon)).toEqual(['point', 'search']);
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(3);
});

test('rejects a catalog icon that was not retrieved for that entry', async () => {
  generateStructuredOutputMock.mockResolvedValue({
    choices: [
      { concept: 'competenza', icon: 'file-text', slot: 'items.0' },
      { concept: 'prove', icon: 'file-text', slot: 'items.1' },
    ],
  });

  const chosen = await chooseLessonSceneIcons({
    config: getGlobalModelConfig(),
    entries,
    scene,
    signal: new AbortController().signal,
  });

  expect(chosen.items.map(item => item.icon)).toEqual(['point', 'file-text']);
});

test('drops a reused icon for a different meaning after the last attempt', async () => {
  generateStructuredOutputMock.mockResolvedValue({
    choices: [
      { concept: 'competenza', icon: 'school', slot: 'items.0' },
      { concept: 'prove', icon: 'school', slot: 'items.1' },
    ],
  });

  const chosen = await chooseLessonSceneIcons({
    config: getGlobalModelConfig(),
    entries,
    scene,
    signal: new AbortController().signal,
  });

  expect(chosen.items.map(item => item.icon)).toEqual(['school', 'point']);
});

test('keeps one icon repeated for the same meaning', async () => {
  generateStructuredOutputMock.mockResolvedValue({
    choices: [
      { concept: 'Scuola', icon: 'school', slot: 'items.0' },
      { concept: 'scuola', icon: 'school', slot: 'items.1' },
    ],
  });

  const chosen = await chooseLessonSceneIcons({
    config: getGlobalModelConfig(),
    entries,
    scene,
    signal: new AbortController().signal,
  });

  expect(chosen.items.map(item => item.icon)).toEqual(['school', 'school']);
  expect(generateStructuredOutputMock).toHaveBeenCalledOnce();
});

test('treats a malformed chooser answer as missing choices and retries', async () => {
  generateStructuredOutputMock.mockResolvedValueOnce({ choices: 'school' }).mockResolvedValueOnce({
    choices: [
      { concept: 'competenza', icon: 'school', slot: 'items.0' },
      { concept: 'prove', icon: 'file-text', slot: 'items.1' },
    ],
  });

  const chosen = await chooseLessonSceneIcons({
    config: getGlobalModelConfig(),
    entries,
    scene,
    signal: new AbortController().signal,
  });

  expect(chosen.items.map(item => item.icon)).toEqual(['school', 'file-text']);
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(2);
});

test('keeps the attempt with the fewest problems when a later answer is malformed', async () => {
  generateStructuredOutputMock
    .mockResolvedValueOnce({
      choices: [
        { concept: 'competenza', icon: 'school', slot: 'items.0' },
        { concept: 'prove', icon: 'school', slot: 'items.1' },
      ],
    })
    .mockResolvedValueOnce({
      choices: [{ concept: 'competenza', icon: 'rocket', slot: 'items.0' }],
    })
    .mockResolvedValueOnce({ choices: 'malformed' });

  const chosen = await chooseLessonSceneIcons({
    config: getGlobalModelConfig(),
    entries,
    scene,
    signal: new AbortController().signal,
  });

  expect(chosen.items.map(item => item.icon)).toEqual(['school', 'point']);
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(3);
});

test('keeps a validated scene with neutral icons when icon retrieval fails', async () => {
  vi.mocked(embedTexts).mockRejectedValueOnce(new Error('embedding provider unavailable'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  const chosen = await chooseLessonSceneIcons({
    config: getGlobalModelConfig(),
    entries,
    scene,
    signal: new AbortController().signal,
  });

  expect(chosen.items.map(item => item.icon)).toEqual(['point', 'point']);
  expect(generateStructuredOutputMock).not.toHaveBeenCalled();
  warn.mockRestore();
});
