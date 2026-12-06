import { MAX_TTS_TEXT_CHARS } from '@shared/lesson/lessonGenerationPolicy';
import {
  appendStudioSpeech,
  hasOmittedPlaybackMath,
  segmentLessonPlayback,
} from '@shared/playback/lessonPlayback';
import {
  collectProjectAssetReferences,
  remapProjectAssetReferences,
} from '@shared/project/projectBackupAssets';
import { canonicalizeLessonNodeContent } from '@shared/project/projectSnapshotWire';
import type { TransactionSql } from 'postgres';
import { describe, expect, test, vi } from 'vitest';
import { reconcileProjectAssets } from '../../../src/projects/assets/projectAssetReconciliation.js';
import {
  buildLessonPlaybackKey,
  readLessonPlayback,
  reconcileLessonPlayback,
} from '../../../src/projects/lessons/lessonPlayback.js';
import { planStudioScene } from '../../../src/services/lessonScenes/studioBeatPlanning.js';
import {
  buildLessonGenerationSourceFingerprint,
  snapshotLessonGenerationTarget,
} from '../../../src/workflows/lesson/lessonGenerationAuthority.js';
import {
  playbackAsset,
  playbackProject,
  playbackSection,
  preparedPlayback,
} from '../../helpers/lessonPlayback.js';

describe('playback persistence and assets', () => {
  test('uses the first eligible module lesson ahead of later module and top-level duplicates', () => {
    const lesson = playbackSection();
    const { playback: _playback, ...incoming } = lesson;
    const stored = { ...incoming, playback: preparedPlayback(incoming) };
    const other = { ...incoming, content: 'Unrelated content', contentBlocks: [] };
    const previous = playbackProject(other);
    previous.learningPlan = {
      ...previous.learningPlan,
      modules: [
        { id: 'm1', children: [{ ...other, kind: 'exercise' }, stored] },
        { id: 'm2', children: [other] },
      ],
    };
    const snapshot = playbackProject(incoming);
    reconcileLessonPlayback(snapshot, previous);
    expect(snapshot.learningPlan?.sections?.[0].playback).toEqual(stored.playback);
  });

  test('keeps complete studio narration and its visual when the shared block reaches the TTS limit', () => {
    const scene = (input: number[]) =>
      planStudioScene({
        type: 'algorithm',
        studio: 'array-algorithm',
        spec: { algorithm: 'bubble', input },
        operandSources: [],
      });
    const first = scene([4, 3]);
    const second = scene([8, 7]);
    if (!first || !second) throw new Error('Expected two playable studio scenes');
    const authored = 'x'.repeat(MAX_TTS_TEXT_CHARS - first.narration.length - 1);
    const [original] = segmentLessonPlayback([{ type: 'markdown', markdown: authored }]);
    const visuals = ['first', 'second', 'catalog'].map(visualId => ({
      kind: 'generated-visual' as const,
      visualId,
    }));
    const block = appendStudioSpeech({ ...original, visuals }, id =>
      id === 'first' ? first : id === 'second' ? second : undefined
    );

    expect(block.speech).toBe(`${authored} ${first.narration}`);
    expect(block.spans.at(-1)?.speech.end).toBe(MAX_TTS_TEXT_CHARS);
    expect(block.visuals).toEqual([visuals[0], visuals[2]]);
  });

  test('reads the authored passage then the saved engine sentences for its studio', () => {
    const section = playbackSection();
    const speech = 'Il bubble sort confronta elementi vicini.';
    const scene = planStudioScene({
      type: 'algorithm',
      studio: 'array-algorithm',
      spec: { algorithm: 'bubble', input: [4, 3] },
      operandSources: [],
    });
    if (!scene) throw new Error('Expected a planned studio scene');
    section.contentBlocks = [
      { type: 'markdown', markdown: speech },
      { type: 'generated-visual', visualId: 'array-example' },
    ];
    section.generatedVisuals = [
      {
        id: 'array-example',
        title: scene.title,
        render: { kind: 'scene', scene },
        createdAt: 'now',
      },
    ];
    const [block] = readLessonPlayback(section).blocks;
    expect(block.speech).toBe(`${speech} ${scene.narration}`);
    expect(block.spans.at(-1)?.speech.end).toBe(block.speech.length);
    expect(readLessonPlayback(section).blocks[0].speech).toBe(block.speech);
  });

  test('saving and removing a playback artifact preserves the prepared narration', () => {
    const original = playbackSection();
    original.playback = preparedPlayback(original);
    const section = {
      ...original,
      generatedVisuals: [
        {
          id: 'visual-draft-playback',
          kind: 'scene',
          title: 'Tema',
          code: '',
          createdAt: 'now',
          scene: {
            type: 'quote',
            title: 'Tema',
            quote: 'Prima frase.',
            body: '',
            items: [],
            groups: [],
            note: '',
          },
        },
      ],
      annotations: [
        {
          id: 'passage',
          anchor: {
            kind: 'selection',
            selector: { exact: 'Prima frase.', start: 0, end: 12, prefix: '', suffix: '' },
          },
        },
      ],
    };
    const saved = playbackProject(section);
    reconcileLessonPlayback(saved, playbackProject(original));
    expect(readLessonPlayback(section)).toEqual(original.playback);
    expect(saved.learningPlan?.sections?.[0].playback).toEqual(original.playback);
    section.generatedVisuals = [];
    expect(readLessonPlayback(section)).toEqual(original.playback);
  });
  test('literal visual references in table code do not depend on stored visuals', () => {
    const section = playbackSection();
    section.contentBlocks = [
      {
        type: 'markdown',
        markdown: 'Introduction.\n\n| Code |\n| --- |\n| `{{VISUAL_EXAMPLE:old-visual}}` |',
      },
    ];
    const key = buildLessonPlaybackKey(section);
    section.generatedVisuals = [
      { id: 'old-visual', kind: 'svg', code: '<svg />', title: 'Unused', createdAt: 'now' },
    ];
    expect(buildLessonPlaybackKey(section)).toBe(key);
  });
  test.each([
    'Introduction.\n\n{{VISUAL_EXAMPLE:old-visual}}',
    'Introduction.\n\n| Diagram |\n| --- |\n| {{VISUAL_EXAMPLE:old-visual}} |',
  ])('historical Markdown visual references include their stored content in playback identity: %s', markdown => {
    const section = playbackSection();
    section.contentBlocks = [{ type: 'markdown', markdown }];
    section.generatedVisuals = [
      { id: 'old-visual', kind: 'svg', code: '<svg />', title: 'Diagram', createdAt: 'now' },
    ];
    const key = buildLessonPlaybackKey(section);
    const blocks = readLessonPlayback(section).blocks;
    expect(blocks[0].speech).toBe('Introduction.');
    expect(blocks[0].visuals.filter(visual => visual.kind === 'generated-visual')).toEqual([
      { kind: 'generated-visual', visualId: 'old-visual' },
    ]);
    section.generatedVisuals = [
      { ...section.generatedVisuals[0], code: '<svg><title>Updated</title></svg>' },
    ];
    expect(buildLessonPlaybackKey(section)).not.toBe(key);
  });
  test('ordinary saves preserve server playback and their concurrent annotations', () => {
    const original = playbackSection();
    original.playback = preparedPlayback(original);
    const saved = playbackProject({ ...playbackSection(), annotations: [{ id: 'new-note' }] });
    reconcileLessonPlayback(saved, playbackProject(original));
    expect(saved.learningPlan?.sections?.[0]).toMatchObject({
      playback: original.playback,
      annotations: [{ id: 'new-note' }],
    });
  });
  test.each([
    null,
    'without the section',
  ])('ordinary writes drop client playback on a new project or section (%s)', previousCase => {
    const section = playbackSection();
    section.playback = preparedPlayback(section);
    const created = playbackProject(section);
    const previous =
      previousCase === null ? null : playbackProject({ ...playbackSection(), id: 'other' });
    reconcileLessonPlayback(created, previous);
    expect(created.learningPlan?.sections?.[0]).not.toHaveProperty('playback');
  });
  test('replacing all spoken text invalidates playback and queues its audio', async () => {
    const original = playbackSection();
    original.playback = preparedPlayback(original);
    const before = playbackProject(original);
    const after = playbackProject({
      ...original,
      contentBlocks: [{ type: 'markdown', markdown: 'Nuova lezione.' }],
    });
    reconcileLessonPlayback(after, before);
    expect(after.learningPlan?.sections?.[0]).not.toHaveProperty('playback');
    const queued: unknown[] = [];
    const transaction = vi.fn((strings, ...values) => {
      if (
        Array.isArray(strings) &&
        typeof strings[0] === 'string' &&
        strings[0].includes('update public.project_assets')
      ) {
        queued.push(...values.at(-1));
        return Promise.resolve([{ id: playbackAsset.id }]);
      }
      return strings;
    }) as unknown as TransactionSql;
    expect(
      await reconcileProjectAssets(transaction, {
        previousSnapshot: before,
        snapshot: after,
        projectId: after.id,
        userId: 'local-user',
      })
    ).toBe(1);
    expect(queued).toEqual([playbackAsset.id]);
  });
  test('same-content saves discard stale client playback in favor of server data', () => {
    const original = playbackSection();
    original.playback = preparedPlayback(original);
    const candidate = playbackProject({
      ...original,
      playback: { ...original.playback, blocks: [] },
    });
    reconcileLessonPlayback(candidate, playbackProject(original));
    expect(candidate.learningPlan?.sections?.[0]?.playback).toEqual(original.playback);
  });
  test('keys ignore notes and unused visuals but include referenced visual changes', () => {
    const section = playbackSection();
    const key = buildLessonPlaybackKey(section);
    expect(
      buildLessonPlaybackKey({
        ...section,
        annotations: [{ id: 'note' }],
        generatedVisuals: [{ id: 'unused' }],
      })
    ).toBe(key);
    const visual = {
      id: 'visual-1',
      slotId: 'slot',
      createdAt: 'now',
      render: { kind: 'image', asset: { ...playbackAsset, mediaType: 'image/png' } },
    };
    section.contentBlocks = [
      ...(section.contentBlocks as unknown[]),
      { type: 'generated-visual', slotId: 'slot', visualId: visual.id },
    ];
    section.generatedVisuals = [visual];
    const referencedKey = buildLessonPlaybackKey(section);
    section.generatedVisuals = [
      {
        ...visual,
        render: { ...visual.render, asset: { ...visual.render.asset, hash: 'c'.repeat(64) } },
      },
    ];
    expect(buildLessonPlaybackKey(section)).not.toBe(referencedKey);
  });
  test.each([
    'html',
    'image',
    'mermaid',
    'svg',
  ])('reads preserved historical %s visuals and hashes their content', kind => {
    const section = playbackSection();
    const visual = {
      id: 'historical-visual',
      title: 'Visuale storica',
      createdAt: '2026-08-28T12:00:00Z',
      kind,
      code: 'Contenuto storico',
    };
    section.generatedVisuals = [visual];
    section.contentBlocks = [
      { type: 'markdown', markdown: 'Introduzione.' },
      { type: 'generated-visual', slotId: 'historical-slot', visualId: visual.id },
    ];
    const canonical = canonicalizeLessonNodeContent(section);
    const key = buildLessonPlaybackKey(canonical);
    expect(readLessonPlayback(canonical)).toMatchObject({
      lessonKey: key,
      blocks: [
        { speech: 'Introduzione.', visuals: [{ kind: 'generated-visual', visualId: visual.id }] },
      ],
    });
    expect(canonical.generatedVisuals).toEqual([visual]);
    expect(
      buildLessonPlaybackKey({
        ...canonical,
        generatedVisuals: [{ ...visual, code: 'Modificato' }],
      })
    ).not.toBe(key);
  });
  test.each([
    true,
    false,
  ])('backup collection and import remap audio without requiring visuals (modules: %s)', modules => {
    const section = playbackSection();
    section.playback = preparedPlayback(section);
    const project = playbackProject(section);
    if (modules) project.learningPlan = { modules: [{ id: 'module', children: [section] }] };
    expect(collectProjectAssetReferences(project)).toEqual([playbackAsset]);
    const imported = remapProjectAssetReferences(
      project,
      new Map([[playbackAsset.id, 'd'.repeat(64)]]),
      'imported'
    );
    expect(collectProjectAssetReferences(imported)).toEqual([
      { ...playbackAsset, id: 'd'.repeat(64) },
    ]);
    expect(collectProjectAssetReferences(project)).toEqual([playbackAsset]);
  });

  test('remapping preserves newer playback metadata at every nesting level', () => {
    const section = playbackSection();
    const saved = preparedPlayback(section);
    const playback = {
      ...saved,
      futurePlayback: 'retain',
      blocks: saved.blocks.map(block => ({
        ...block,
        futureBlock: 'retain',
        prepared: { ...block.prepared, futureScene: 'retain' },
        audio: block.audio.map(audio => ({ ...audio, futureAudio: 'retain' })),
      })),
    };
    section.playback = playback;
    const imported = remapProjectAssetReferences(
      playbackProject(section),
      new Map([[playbackAsset.id, 'd'.repeat(64)]])
    );
    expect(imported.learningPlan?.sections?.[0]?.playback).toEqual({
      ...playback,
      blocks: playback.blocks.map(block => ({
        ...block,
        audio: block.audio.map(audio => ({
          ...audio,
          asset: { ...audio.asset, id: 'd'.repeat(64) },
        })),
      })),
    });
    expect(section.playback).toBe(playback);
  });

  test.each([
    { title: 'Titolo corretto' },
    { description: 'Contesto corretto' },
    { lastGenerationRunId: 'generation-2' },
  ])('preserves audio while invalidating visual preparation when lesson context changes: %j', change => {
    const original = playbackSection();
    const saved = preparedPlayback(original);
    original.playback = {
      ...saved,
      blocks: saved.blocks.map(block => ({
        ...block,
        prepared: {
          ...block.prepared,
          textOnlyRanges: [{ start: 0, end: block.speech.length }],
        },
      })),
    };
    const changed = { ...original, ...change };
    const after = playbackProject(changed);
    expect(buildLessonPlaybackKey(changed)).not.toBe(original.playback.lessonKey);
    reconcileLessonPlayback(after, playbackProject(original));
    const stored = after.learningPlan?.sections?.[0]?.playback;
    expect(stored?.lessonKey).toBe(buildLessonPlaybackKey(changed));
    expect(stored?.blocks.map(block => block.audio)).toEqual(
      original.playback.blocks.map(block => block.audio)
    );
    expect(stored?.blocks.map(block => block.prepared)).toEqual(
      original.playback.blocks.map(() => ({ motion: [] }))
    );
    expect(collectProjectAssetReferences(after)).toEqual([playbackAsset]);
  });

  test('keeps a legacy recording without preparation after a title edit', () => {
    const section = playbackSection();
    const saved = preparedPlayback(section);
    section.playback = {
      ...saved,
      blocks: saved.blocks.map(({ prepared: _prepared, ...block }) => block),
    };
    const renamed = { ...section, title: 'Updated lesson title' };
    const after = playbackProject(renamed);
    reconcileLessonPlayback(after, playbackProject(section));
    const updated = after.learningPlan?.sections?.[0];
    expect(updated?.playback?.blocks.map(block => block.audio)).toEqual(
      saved.blocks.map(block => block.audio)
    );
    expect(collectProjectAssetReferences(after)).toEqual([playbackAsset]);
  });

  test('keeps moved recordings and alignment when only one passage changes', () => {
    const section = playbackSection();
    const content = (markdown: string) => [{ type: 'markdown', markdown }];
    section.contentBlocks = content('## First\n\nAlpha starts.\n\n## Second\n\nBeta remains.');
    const distinctAsset = { ...playbackAsset, id: 'c'.repeat(64) };
    const original = preparedPlayback(section);
    section.playback = {
      ...original,
      blocks: original.blocks.map((block, index) => ({
        ...block,
        ...(index === 0
          ? {}
          : {
              audio: block.audio.map(audio => ({
                ...audio,
                asset: distinctAsset,
                wordAlignment: { status: 'aligned', onsets: [0, 0.3, 0.8] },
              })),
            }),
      })),
    };
    const changed = {
      ...section,
      contentBlocks: content('## Second\n\nBeta remains.\n\n## First\n\nAlpha changed.'),
    };
    const played = readLessonPlayback(changed);
    expect(played.blocks).toHaveLength(2);
    expect(played.blocks.map(block => block.audio)).toEqual([section.playback.blocks[1].audio, []]);
    const after = playbackProject(changed);
    reconcileLessonPlayback(after, playbackProject(section));
    expect(collectProjectAssetReferences(after)).toEqual([distinctAsset]);
  });

  test('preserves the recording of each repeated passage when both positions shift', () => {
    const section = playbackSection();
    const repeated = '## Repeated\n\nSame sentence.\n\n## Repeated\n\nSame sentence.';
    section.contentBlocks = [{ type: 'markdown', markdown: repeated }];
    const distinctAsset = { ...playbackAsset, id: 'c'.repeat(64) };
    const saved = preparedPlayback(section);
    section.playback = {
      ...saved,
      blocks: saved.blocks.map((block, index) => ({
        ...block,
        audio:
          index === 0
            ? block.audio
            : block.audio.map(audio => ({ ...audio, asset: distinctAsset })),
      })),
    };
    const after = playbackProject({
      ...section,
      contentBlocks: [{ type: 'markdown', markdown: `## Inserted\n\nNew passage.\n\n${repeated}` }],
    });
    reconcileLessonPlayback(after, playbackProject(section));
    expect(
      after.learningPlan?.sections?.[0]?.playback?.blocks.map(block => block.audio[0]?.asset)
    ).toEqual([undefined, playbackAsset, distinctAsset]);
  });

  test('rejects imported recordings whose word end precedes its onset', () => {
    const section = playbackSection();
    const saved = preparedPlayback(section);
    section.playback = {
      ...saved,
      blocks: saved.blocks.map(block => ({
        ...block,
        audio: block.audio.map(audio => ({
          ...audio,
          wordAlignment: { status: 'aligned', onsets: [0.2, 0.8], ends: [0.1, 1.5] },
        })),
      })),
    };
    expect(() => canonicalizeLessonNodeContent(section)).toThrow();
  });
  test('imported images retain the lesson key while audio and image IDs are remapped', () => {
    const section = playbackSection();
    const image = { ...playbackAsset, id: 'e'.repeat(64), mediaType: 'image/png' };
    section.generatedVisuals = [
      { id: 'visual', slotId: 'slot', createdAt: 'now', render: { kind: 'image', asset: image } },
    ];
    section.contentBlocks = [
      ...(section.contentBlocks as unknown[]),
      { type: 'generated-visual', slotId: 'slot', visualId: 'visual' },
    ];
    section.playback = preparedPlayback(section);
    const imported = remapProjectAssetReferences(
      playbackProject(section),
      new Map([
        [playbackAsset.id, 'd'.repeat(64)],
        [image.id, 'f'.repeat(64)],
      ])
    );
    const importedSection = imported.learningPlan?.sections?.[0];
    if (!importedSection) throw new Error('Missing imported lesson');
    expect(readLessonPlayback(importedSection).blocks[0]?.audio[0]?.asset.id).toBe('d'.repeat(64));
  });
  test('playback changes neither generation inputs nor rollback snapshots', () => {
    const section = playbackSection();
    const before = playbackProject(section);
    const after = playbackProject({ ...section, playback: preparedPlayback(section) });
    expect(buildLessonGenerationSourceFingerprint(after, 'section-1')).toBe(
      buildLessonGenerationSourceFingerprint(before, 'section-1')
    );
    expect(snapshotLessonGenerationTarget(after, 'section-1')).toEqual(
      snapshotLessonGenerationTarget(before, 'section-1')
    );
  });
  test('wire validation accepts playback and rejects malformed audio even on legacy content', () => {
    const section = playbackSection();
    section.playback = preparedPlayback(section);
    expect(canonicalizeLessonNodeContent(section).playback).toEqual(section.playback);
    expect(() =>
      canonicalizeLessonNodeContent({
        ...section,
        contentBlocks: undefined,
        playback: {
          ...section.playback,
          blocks: [{ ...section.playback.blocks[0], audio: [{ asset: {} }] }],
        },
      })
    ).toThrow();
  });

  test.each([
    'image/png',
    'audio/wav',
    'audio/ogg',
    'audio/mp3',
  ])('rejects imported playback assets outside canonical MP3: %s', mediaType => {
    const section = playbackSection();
    const playback = preparedPlayback(section);
    playback.blocks[0].audio[0].asset = { ...playbackAsset, mediaType };
    section.playback = playback;
    expect(() => canonicalizeLessonNodeContent(section)).toThrow();
    expect(() => collectProjectAssetReferences(playbackProject(section))).toThrow();
    expect(() => remapProjectAssetReferences(playbackProject(section), new Map())).toThrow();
  });

  test.each([
    (saved: ReturnType<typeof preparedPlayback>) => {
      Object.assign(saved.blocks[0], {
        spans: [{ ...saved.blocks[0].spans[0], speech: { start: 10, end: 2 } }],
      });
    },
    (saved: ReturnType<typeof preparedPlayback>) => {
      Object.assign(saved.blocks[0], {
        spans: [{ ...saved.blocks[0].spans[0], source: { start: 10, end: 2 } }],
      });
    },
    (saved: ReturnType<typeof preparedPlayback>) => {
      saved.blocks[0].audio[0].asset = { ...playbackAsset, id: 'z'.repeat(64) };
    },
    (saved: ReturnType<typeof preparedPlayback>) => {
      saved.blocks[0].audio[0].asset = { ...playbackAsset, hash: 'z'.repeat(64) };
    },
    (saved: ReturnType<typeof preparedPlayback>) => {
      saved.blocks[0].audio[0].asset = { ...playbackAsset, byteSize: Number.MAX_SAFE_INTEGER + 1 };
    },
    (saved: ReturnType<typeof preparedPlayback>) => {
      saved.blocks[0].audio[0].asset = { ...playbackAsset, mediaType: ' ; charset=utf8' };
    },
    (saved: ReturnType<typeof preparedPlayback>) => {
      Object.assign(saved.blocks[0].prepared, {
        scene: {
          type: 'comparison',
          title: 'Esempio',
          body: '',
          note: '',
          quote: '',
          items: [],
          groups: [
            { label: 'A', items: [' '], icons: [''] },
            { label: 'B', items: ['Due'], icons: [''] },
          ],
        },
      });
    },
    (saved: ReturnType<typeof preparedPlayback>) => {
      Object.assign(saved.blocks[0], {
        visuals: [
          {
            kind: 'scene',
            scene: {
              type: 'comparison',
              title: 'Esempio',
              body: '',
              note: '',
              quote: '',
              items: [],
              groups: [
                { label: 'A', items: [''], icons: [''] },
                { label: 'B', items: ['Due'], icons: [''] },
              ],
            },
          },
        ],
      });
    },
  ])('project and backup boundaries reject malformed playback invariants', corrupt => {
    const section = playbackSection();
    section.playback = preparedPlayback(section);
    corrupt(section.playback as ReturnType<typeof preparedPlayback>);
    expect(() => canonicalizeLessonNodeContent(section)).toThrow();
    expect(() => collectProjectAssetReferences(playbackProject(section))).toThrow();
  });
});

test('does not reuse saved scene or audio when spoken projection has changed', () => {
  const markdown =
    'A system has <mark data-nous-annotation-id="note">boundaries</mark> and interactions.';
  const section = {
    ...playbackSection(),
    content: markdown,
    contentBlocks: [{ type: 'markdown' as const, markdown }],
  };
  const saved = preparedPlayback(section);
  const legacy = { ...saved, blocks: saved.blocks.map(block => ({ ...block, speech: markdown })) };
  const current = readLessonPlayback({ ...section, playback: legacy });
  expect(current.blocks[0].speech).toBe('A system has boundaries and interactions.');
  expect(current.blocks[0].audio).toEqual([]);
  expect(current.blocks[0]).not.toHaveProperty('prepared');
  expect(section.content).toBe(markdown);
});

// Captured from origin/main 3724874 before the annotation projection identity change.
const LEGACY_UNANNOTATED_KEY = '8f8e203c1724abd815a2b5ae308df626f57a0b18d32f43fd1288335471424bab';
const annotatedSection = (markdown: string) => ({
  ...playbackSection(),
  content: markdown,
  contentBlocks: [{ type: 'markdown' as const, markdown }],
});

test('keeps the main-branch key for unannotated lessons', () => {
  expect(buildLessonPlaybackKey(playbackSection())).toBe(LEGACY_UNANNOTATED_KEY);
});

test('annotation edits preserve the projected speech identity rather than annotation ids or ranges', () => {
  const first = annotatedSection(
    'A system has <mark data-nous-annotation-id="note">boundaries</mark> and interactions.'
  );
  const edited = annotatedSection(
    '<mark data-nous-annotation-id="other">A system</mark> has boundaries and <mark title="updated">interactions</mark>.'
  );
  const legacyKey = 'e8489e83fbb9ff282833c647795465b5ee95f5a75253ea899ae6d5667958652f';
  expect(buildLessonPlaybackKey(first)).not.toBe(legacyKey);
  expect(buildLessonPlaybackKey(edited)).toBe(buildLessonPlaybackKey(first));
  first.playback = preparedPlayback(first);
  expect(readLessonPlayback({ ...edited, playback: first.playback }).blocks[0].audio).toEqual(
    first.playback.blocks[0].audio
  );
});

test('removing the final wrapper returns to the valid unannotated key and cache', () => {
  const plain = playbackSection();
  const legacy = preparedPlayback(plain);
  const annotated = {
    ...plain,
    contentBlocks: [
      { type: 'markdown' as const, markdown: '<mark>Prima frase.</mark>\n\nSeconda frase.' },
    ],
  };
  expect(buildLessonPlaybackKey(annotated)).not.toBe(LEGACY_UNANNOTATED_KEY);
  expect(buildLessonPlaybackKey({ ...plain, playback: legacy })).toBe(LEGACY_UNANNOTATED_KEY);
  expect(readLessonPlayback({ ...plain, playback: legacy }).blocks[0].audio).toEqual(
    legacy.blocks[0].audio
  );
});

test('annotated identity distinguishes speech when wrapper placement changes Markdown parsing', () => {
  const first = annotatedSection('a_<mark>b</mark>_');
  const second = annotatedSection('a<mark>_b_</mark>');
  expect(readLessonPlayback(first).blocks[0].speech).toBe('a_b_');
  expect(readLessonPlayback(second).blocks[0].speech).toBe('ab');
  expect(buildLessonPlaybackKey(first)).not.toBe(buildLessonPlaybackKey(second));
});

test('multiline annotations gain a stable visible speech identity', () => {
  const first = annotatedSection(
    '<mark data-nous-annotation-id="first">\nPassage visible.\n</mark>'
  );
  const edited = annotatedSection(
    '<mark title="updated" data-nous-annotation-id="second">\nPassage visible.\n</mark>'
  );
  expect(readLessonPlayback(first).blocks[0].speech).toBe('\nPassage visible.\n');
  expect(buildLessonPlaybackKey(first)).toBe(buildLessonPlaybackKey(edited));
  expect(buildLessonPlaybackKey(first)).not.toBe(
    buildLessonPlaybackKey(annotatedSection('\nPassage visible.\n'))
  );
});

test('refreshes contextual math visuals while reusing matching stored speech and audio', () => {
  const section = {
    ...playbackSection(),
    contentBlocks: [{ type: 'markdown', markdown: 'Read $x$ as the input; $y$ as the output.' }],
  };
  const current = readLessonPlayback(section);
  const audio = [{ model: 'tts', voice: 'Kore', asset: playbackAsset, durationSeconds: 12 }];
  const saved = {
    ...section,
    playback: {
      ...current,
      blocks: current.blocks.map(block => ({
        ...block,
        visuals: [
          { kind: 'markdown' as const, markdown: '$x$' },
          { kind: 'markdown' as const, markdown: '$y$' },
        ],
        prepared: { motion: [] },
        audio,
      })),
    },
  };
  const restored = readLessonPlayback(saved);
  expect(restored.lessonKey).toBe(current.lessonKey);
  expect(restored.blocks[0].visuals).toEqual([
    { kind: 'markdown', markdown: section.contentBlocks[0].markdown },
  ]);
  expect(restored.blocks[0].speech).toBe(current.blocks[0].speech);
  expect(restored.blocks[0].audio).toEqual(audio);
  expect(restored.blocks[0].prepared).toEqual({ motion: [] });
});

test('quiz learner state preserves prepared playback for annotated lessons', () => {
  const section = annotatedSection(
    'A <mark data-nous-annotation-id="note">system</mark> has boundaries.'
  );
  const playback = preparedPlayback(section);
  const answered = { ...section, playback, quizState: { answers: [1], isSubmitted: true } };
  expect(buildLessonPlaybackKey(answered)).toBe(buildLessonPlaybackKey(section));
  expect(readLessonPlayback(answered).blocks[0].audio).toEqual(playback.blocks[0].audio);
});

test('reading source math identifies legacy silent audio while preserving its saved preparation', () => {
  const section = playbackSection();
  section.contentBlocks = [{ type: 'markdown', markdown: 'Consideriamo $x^2$. Poi proseguiamo.' }];
  const saved = preparedPlayback(section);
  // The old writer had no inline-math markers; source projection must recover them on read.
  section.playback = {
    ...saved,
    blocks: saved.blocks.map(block => ({
      ...block,
      spans: block.spans.filter(span => !span.math),
    })),
  };
  const actual = readLessonPlayback(section).blocks[0];
  expect(hasOmittedPlaybackMath(actual)).toBe(true);
  expect(actual.audio).toEqual(saved.blocks[0].audio);
  expect(actual.prepared).toBe(saved.blocks[0].prepared);
  expect(readLessonPlayback(section).lessonKey).toBe(saved.lessonKey);

  const renamed = { ...section, title: 'Math title' };
  expect(readLessonPlayback(renamed).blocks[0].audio).toEqual(saved.blocks[0].audio);
  const after = playbackProject(renamed);
  reconcileLessonPlayback(after, playbackProject(section));
  expect(collectProjectAssetReferences(after)).toEqual([playbackAsset]);
});

test('reprepares ambiguous historical fences once and then reuses the classified recording', () => {
  const section = annotatedSection(
    'Introduction.\n\n```text\nAn ordered pair has two components.\n```'
  );
  const saved = preparedPlayback(section);
  const historical = readLessonPlayback({ ...section, playback: saved });
  expect(historical.blocks[0].audio).toEqual([]);
  expect(historical.blocks[0].prepared).toBeUndefined();
  const classified = {
    ...saved,
    blocks: saved.blocks.map(block => ({
      ...block,
      prepared: {
        motion: [],
        spokenMath: [],
        fencedCode: [
          { visualIndex: 0, kind: 'prose' as const, spoken: 'An ordered pair has two components.' },
        ],
      },
    })),
  };
  const restored = readLessonPlayback({ ...section, playback: classified });
  expect(restored.blocks[0].audio).toEqual(classified.blocks[0].audio);
  expect(restored.blocks[0].prepared).toEqual(classified.blocks[0].prepared);
  const renamed = readLessonPlayback({ ...section, title: 'Updated title', playback: classified });
  expect(renamed.blocks[0].audio).toEqual(classified.blocks[0].audio);
  expect(renamed.blocks[0].prepared).toEqual(classified.blocks[0].prepared);
  const edited = annotatedSection('Introduction.\n\n```text\nAn ordered pair has entries.\n```');
  expect(readLessonPlayback({ ...edited, playback: classified }).blocks[0].audio).toEqual([]);
  expect(section.content).toBe(
    'Introduction.\n\n```text\nAn ordered pair has two components.\n```'
  );
});

test('keeps recorded inline pronunciations and audio when display math gains a source marker', () => {
  const section = playbackSection();
  section.contentBlocks = [
    {
      type: 'markdown',
      markdown: 'Consideriamo $x$.\n\n$$x = 2$$\n\nPoi proseguiamo.'.replaceAll('\\n', '\n'),
    },
  ];
  const saved = preparedPlayback(section);
  const first = saved.blocks[0];
  const prepared = {
    ...first.prepared,
    motion: [],
    spokenMath: [{ formula: '$x$', spoken: 'ics' }],
  };
  section.playback = {
    ...saved,
    blocks: [
      { ...first, spans: first.spans.filter(span => !span.math?.startsWith('$$')), prepared },
      ...saved.blocks.slice(1),
    ],
  };
  const restored = readLessonPlayback(section).blocks[0];
  expect(restored.audio).toEqual(first.audio);
  expect(restored.prepared).toBe(prepared);
  expect(restored.spans.flatMap(span => (span.math ? [span.math] : []))).toEqual(['$x$']);
  const renamed = readLessonPlayback({ ...section, description: 'Updated context' }).blocks[0];
  expect(renamed.audio).toEqual(first.audio);
  expect(renamed.spans.flatMap(span => (span.math ? [span.math] : []))).toEqual(['$x$']);
  const changed = readLessonPlayback({
    ...section,
    contentBlocks: [
      { type: 'markdown', markdown: 'Consideriamo $y$.\n\n$$x = 2$$\n\nPoi proseguiamo.' },
    ],
  });
  expect(changed.blocks[0].audio).toEqual([]);
});

test('preserves current annotation offsets when reusing a recording with silent display mathematics', () => {
  const section = annotatedSection(
    '<mark>Consideriamo</mark> $x$.\n\n$$x = 2$$'.replaceAll('\\n', '\n')
  );
  const saved = preparedPlayback(section);
  const first = saved.blocks[0];
  const prepared = {
    ...first.prepared,
    motion: [],
    spokenMath: [{ formula: '$x$', spoken: 'ics' }],
  };
  const oldPlayback = {
    ...saved,
    blocks: [
      { ...first, spans: first.spans.filter(span => !span.math?.startsWith('$$')), prepared },
    ],
  };
  const edited = {
    ...section,
    contentBlocks: [
      {
        type: 'markdown' as const,
        markdown: section.contentBlocks[0].markdown.replace('<mark>', '<mark title="nota">'),
      },
    ],
    playback: oldPlayback,
  };
  expect(buildLessonPlaybackKey(edited)).toBe(saved.lessonKey);
  const current = readLessonPlayback(edited).blocks[0];
  const math = current.spans.find(span => span.math === '$x$');
  expect(edited.contentBlocks[0].markdown.slice(math?.source.start, math?.source.end)).toBe('$x$');
  expect(current.audio).toEqual(first.audio);
});
