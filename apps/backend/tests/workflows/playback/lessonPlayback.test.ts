import { createHash } from 'node:crypto';
import type { LessonScene } from '@shared/playback/lessonScene';
import { playbackVisualSections } from '@shared/playback/playbackVisualSections';
import {
  createProjectBackupArchive,
  decodeProjectBackupArchive,
  PROJECT_BACKUP_MAX_ENTRIES,
  PROJECT_BACKUP_MAX_MANIFEST_BYTES,
  PROJECT_BACKUP_MAX_TOTAL_ATTACHMENT_BYTES,
} from '@shared/project/projectBackupArchive';
import {
  collectProjectAssetReferences,
  remapProjectAssetReferences,
} from '@shared/project/projectBackupAssets';
import type { TransactionSql } from 'postgres';
import { describe, expect, test, vi } from 'vitest';

import {
  playbackPassageKey,
  readLessonPlayback,
} from '../../../src/projects/lessons/lessonPlayback.js';
import { normalizeProjectSnapshot } from '../../../src/projects/persistence/projectMeta.js';
import { applyProjectPatch } from '../../../src/projects/persistence/projectPatch.js';
import {
  buildLessonPlaybackCommitPatch,
  createLessonPlaybackPersistence,
} from '../../../src/workflows/playback/lessonPlaybackPersistence.js';
import { InMemoryProjectStore } from '../../helpers/inMemoryProjectStore.js';
import {
  playbackProject,
  playbackResult,
  playbackSection,
  preparedPlayback,
} from '../../helpers/lessonPlayback.js';
import { imageAnnotateGold } from '../../services/lessonScenes/imageAnnotateGold';

test.each([
  false,
  true,
])('persists a replacement once and preserves speech, recordings and other blocks (visual-only: %s)', visualOnly => {
  const section = playbackSection();
  section.playback = preparedPlayback(section);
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
  const blocks = section.playback.blocks;
  section.playback = {
    ...section.playback,
    blocks: blocks.map(block => ({
      ...block,
      prepared: { scene: { ...scene, type: 'quote', quote: block.speech }, motion: [] },
    })),
  };
  const before = playbackProject(section);
  const original = playbackResult(section);
  const result = {
    ...original,
    assetOwner: visualOnly ? undefined : original.assetOwner,
    target: { ...original.target, visualOnly },
    block: { ...original.block, prepared: { scene, motion: [] } },
  };
  const patch = buildLessonPlaybackCommitPatch(
    { snapshot: before, incarnationId: 'incarnation-1', revision: 1 },
    result
  );
  const saved = applyProjectPatch(before, patch ?? {}, before.updatedAt);
  const savedBlock = saved.learningPlan?.sections?.[0]?.playback?.blocks[0];
  expect(savedBlock?.prepared).toEqual({ scene, motion: [] });
  expect(savedBlock?.audio).toEqual(blocks[0].audio);
  expect(savedBlock?.speech).toBe('Prima frase.');
  expect(saved.learningPlan?.sections?.[0]?.playback?.blocks[1]).toEqual(
    section.playback.blocks[1]
  );
  const repeated = buildLessonPlaybackCommitPatch(
    { snapshot: saved, incarnationId: 'incarnation-1', revision: 2 },
    {
      ...result,
      block: {
        ...result.block,
        prepared: { scene: { ...scene, title: 'Competing result' }, motion: [] },
      },
    }
  );
  const reused = applyProjectPatch(saved, repeated ?? {}, saved.updatedAt);
  expect(reused.learningPlan?.sections?.[0]?.playback?.blocks[0]).toEqual(savedBlock);
});

describe('playback block commit', () => {
  test('removes a discarded bank panel from exports even without a new signature', () => {
    const section = playbackSection();
    const original = playbackResult(section);
    const asset = { id: 'e'.repeat(64), hash: 'f'.repeat(64), byteSize: 8, mediaType: 'image/png' };
    const panel = {
      id: 'bank-panel',
      slotId: 'bank-panel',
      createdAt: '2026-10-10T00:00:00Z',
      playbackPassage: { key: playbackPassageKey(original.block) },
      render: { kind: 'image' as const, asset },
    };
    const otherPanel = {
      ...panel,
      id: 'another-passage',
      playbackPassage: { key: 'a'.repeat(64) },
    };
    const snapshot = playbackProject({
      ...section,
      playback: preparedPlayback(section),
      generatedVisuals: [panel, otherPanel],
    });
    const patch = buildLessonPlaybackCommitPatch(
      { snapshot, incarnationId: 'incarnation-1', revision: 1 },
      {
        target: { ...original.target, visualOnly: true },
        replaceBankVisual: true,
        block: {
          ...original.block,
          prepared: {
            motion: [],
            textOnlyRanges: [{ start: 0, end: original.block.speech.length }],
          },
        },
      }
    );
    expect(patch?.section?.generatedVisuals).toEqual([otherPanel]);
  });

  test.each(['bank panel', 'Commons file'])('keeps a repeated %s off a later block', source => {
    const section = playbackSection();
    const playback = preparedPlayback(section);
    const [first, later] = playback.blocks;
    const spec = imageAnnotateGold[0];
    const asset = { id: 'e'.repeat(64), hash: 'f'.repeat(64), byteSize: 8, mediaType: 'image/png' };
    const scene: LessonScene = {
      type: 'geometry',
      title: spec.title,
      body: '',
      quote: '',
      note: '',
      items: [],
      groups: [],
      narration: first.speech,
      autoplay: false,
      studioCues: [],
      geometryStudio: {
        id: 'image-annotate',
        asset,
        spec: {
          ...spec,
          beats: [],
          image:
            source === 'bank panel'
              ? {
                  kind: 'generated',
                  provider: 'openai',
                  model: 'sunburst',
                  width: spec.image.width,
                  height: spec.image.height,
                }
              : spec.image,
        },
      },
    };
    const earlier = { ...first, prepared: { scene, motion: [] } };
    const before = playbackProject({
      ...section,
      playback: { ...playback, blocks: [earlier, later] },
    });
    const result = playbackResult(section);
    const laterScene = {
      ...scene,
      narration: later.speech,
      ...(source === 'Commons file' && {
        geometryStudio: {
          ...scene.geometryStudio,
          asset: { ...asset, id: '9'.repeat(64), hash: '8'.repeat(64) },
        },
      }),
    };
    const patch = buildLessonPlaybackCommitPatch(
      { snapshot: before, incarnationId: 'incarnation-1', revision: 1 },
      {
        ...result,
        ...(source === 'bank panel'
          ? { bankPanelAssetIds: [asset.id], replaceBankVisual: true }
          : { imageAssetIds: [laterScene.geometryStudio.asset.id] }),
        target: { ...result.target, blockId: later.id, visualOnly: true },
        block: { ...later, prepared: { scene: laterScene, motion: [] } },
      },
      true
    );
    const blocks = applyProjectPatch(before, patch ?? {}, before.updatedAt).learningPlan
      ?.sections?.[0]?.playback?.blocks;
    expect(blocks?.[0]).toEqual(earlier);
    expect(blocks?.[1]?.prepared?.scene).toBeUndefined();
    expect(blocks?.[1]?.prepared?.textOnlyRanges).toEqual([{ start: 0, end: later.speech.length }]);
    expect(blocks?.[1]?.audio).toEqual(later.audio);
  });

  test('restores a bank illustration at the current narration range after an archive round trip', async () => {
    const markdown =
      '> Consider $x^2$ in this illustration.\n>\n> - First decision.\n> - Second decision.';
    const sources = [{ type: 'markdown' as const, markdown }];
    const section = { ...playbackSection(), content: markdown, contentBlocks: sources };
    const result = playbackResult(section);
    const bytes = Uint8Array.of(1, 2, 3);
    const asset = {
      id: 'e'.repeat(64),
      hash: createHash('sha256').update(bytes).digest('hex'),
      byteSize: bytes.length,
      mediaType: 'image/png',
    };
    const spec = imageAnnotateGold[0];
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
      studioCues: [
        { anchor: 'Il viale' },
        { anchor: 'Le rette convergono' },
        { anchor: 'Le file' },
      ],
      geometryStudio: { id: 'image-annotate', asset, spec },
    };
    const narrated = {
      ...result.block,
      prepared: { motion: [], spokenMath: [{ formula: '$x^2$', spoken: 'the square of x' }] },
    };
    const [spokenIntro] = playbackVisualSections(narrated, sources);
    const [sourceIntro] = playbackVisualSections(result.block, sources);
    expect(spokenIntro.range.end).toBeGreaterThan(sourceIntro.range.end);
    const snapshot = playbackProject({
      ...section,
      playback: { ...readLessonPlayback(section), blocks: [narrated] },
    });
    const patch = buildLessonPlaybackCommitPatch(
      { snapshot, incarnationId: 'incarnation-1', revision: 1 },
      {
        ...result,
        assetOwner: undefined,
        bankPanelAssetIds: [asset.id],
        target: { ...result.target, visualOnly: true },
        block: {
          ...narrated,
          audio: [],
          prepared: { ...narrated.prepared, scene, sections: [{ ...spokenIntro, scene }] },
        },
      },
      true
    );
    const project = applyProjectPatch(snapshot, patch ?? {}, snapshot.updatedAt);
    expect(project.learningPlan?.sections?.[0]?.playback?.blocks[0]?.prepared?.sections).toEqual([
      { ...spokenIntro, scene },
    ]);
    const limits = {
      invalidArchiveMessage: 'Invalid project archive',
      maxEntries: PROJECT_BACKUP_MAX_ENTRIES,
      maxManifestBytes: PROJECT_BACKUP_MAX_MANIFEST_BYTES,
      maxTotalAttachmentBytes: PROJECT_BACKUP_MAX_TOTAL_ATTACHMENT_BYTES,
    };
    const archive = await createProjectBackupArchive(
      { project: normalizeProjectSnapshot(project), assets: [{ bytes, ref: asset }] },
      limits
    );
    const decoded = await decodeProjectBackupArchive(archive, limits);
    const remappedId = 'c'.repeat(64);
    const imported = remapProjectAssetReferences(
      decoded.project,
      new Map([[asset.id, remappedId]])
    );
    const restored = normalizeProjectSnapshot(imported, true).learningPlan?.sections?.[0];
    if (!restored) throw new Error('Missing imported lesson');
    expect(restored.playback).toBeUndefined();
    const restoredScene = {
      ...scene,
      geometryStudio: { id: 'image-annotate', asset: { ...asset, id: remappedId }, spec },
    };
    const playback = readLessonPlayback(restored);
    expect(playback.blocks[0].prepared?.sections).toEqual([
      { ...sourceIntro, scene: restoredScene },
    ]);

    const newlyNarrated = {
      ...narrated,
      prepared: { motion: [], spokenMath: [{ formula: '$x^2$', spoken: 'x squared' }] },
    };
    const [newIntro] = playbackVisualSections(newlyNarrated, sources);
    const importedSnapshot = playbackProject(restored);
    const recordingPatch = buildLessonPlaybackCommitPatch(
      { snapshot: importedSnapshot, incarnationId: 'incarnation-1', revision: 1 },
      {
        ...result,
        target: { ...result.target, lessonKey: playback.lessonKey },
        block: newlyNarrated,
      },
      true
    );
    const rebuilt = applyProjectPatch(importedSnapshot, recordingPatch ?? {}, snapshot.updatedAt)
      .learningPlan?.sections?.[0];
    if (!rebuilt) throw new Error('Missing rebuilt lesson');
    expect(readLessonPlayback(rebuilt).blocks[0].prepared?.sections).toEqual([
      { ...newIntro, scene: restoredScene },
    ]);
  });

  test('saves the narration used to synthesize audio despite a concurrent visual write', () => {
    const section = playbackSection();
    section.contentBlocks = [{ type: 'markdown', markdown: 'Il valore è $x$.' }];
    const result = playbackResult(section);
    if (!result.block.prepared) throw new Error('Expected recorded playback fixture');
    const spokenMath = [{ formula: '$x$', spoken: 'ics' }];
    result.block = { ...result.block, prepared: { motion: [], spokenMath } };
    const visualOnly = { ...result.block, audio: [], prepared: { motion: [] } };
    const original = preparedPlayback(section);
    section.playback = { ...original, blocks: [visualOnly, ...original.blocks.slice(1)] };
    const snapshot = playbackProject(section);
    const patch = buildLessonPlaybackCommitPatch(
      { snapshot, incarnationId: 'incarnation-1', revision: 1 },
      result,
      true
    );
    const saved = applyProjectPatch(snapshot, patch ?? {}, snapshot.updatedAt).learningPlan
      ?.sections?.[0]?.playback?.blocks[0];
    expect(saved?.prepared?.spokenMath).toEqual(spokenMath);
    expect(saved?.audio).toEqual(result.block.audio);
  });

  test('persists an intentional text-only result beside cached audio', () => {
    const section = playbackSection();
    section.playback = preparedPlayback(section);
    const result = playbackResult(section);
    result.target.visualOnly = true;
    result.assetOwner = undefined;
    const prepared = {
      motion: [],
      textOnlyRanges: [{ start: 0, end: result.block.speech.length }],
    };
    result.block = { ...result.block, audio: [], prepared };
    const snapshot = playbackProject(section);
    const patch = buildLessonPlaybackCommitPatch(
      { snapshot, incarnationId: 'incarnation-1', revision: 2 },
      result
    );
    const saved = applyProjectPatch(snapshot, patch ?? {}, snapshot.updatedAt).learningPlan
      ?.sections?.[0]?.playback?.blocks[0];
    expect(saved?.prepared).toEqual(prepared);
    expect(saved?.audio).toEqual(section.playback.blocks[0].audio);
  });

  test.each([
    undefined,
    true,
  ])('adopts sections and retains concurrent recordings (visual-only flag: %s)', visualOnly => {
    const section = playbackSection();
    section.contentBlocks = [
      { type: 'markdown', markdown: '1. First decision.\n2. Second decision.' },
    ];
    section.playback = preparedPlayback(section);
    const result = playbackResult(section);
    const scene = {
      type: 'parts' as const,
      title: 'Passi',
      body: '',
      note: '',
      quote: '',
      groups: [],
      items: [
        { label: 'Primo', detail: '', icon: '' },
        { label: 'Secondo', detail: '', icon: '' },
      ],
    };
    result.assetOwner = undefined;
    result.target.visualOnly = visualOnly;
    result.block = {
      ...result.block,
      audio: [],
      prepared: {
        motion: [],
        scene,
        sections: playbackVisualSections(result.block, section.contentBlocks).map(section => ({
          ...section,
          scene,
        })),
      },
    };
    const snapshot = playbackProject(section);
    const patch = buildLessonPlaybackCommitPatch(
      { snapshot, incarnationId: 'incarnation-1', revision: 2 },
      result
    );
    const saved = applyProjectPatch(snapshot, patch ?? {}, snapshot.updatedAt).learningPlan
      ?.sections?.[0];
    expect(saved?.playback?.blocks[0].prepared?.sections?.[0].scene.title).toBe('Passi');
    expect(saved?.playback?.blocks[0].audio).toEqual(section.playback.blocks[0].audio);
    expect(saved?.playback?.blocks[1]).toEqual(section.playback.blocks[1]);
    const savedSnapshot = applyProjectPatch(snapshot, patch ?? {}, snapshot.updatedAt);
    const competing = {
      ...result,
      block: {
        ...result.block,
        prepared: {
          ...result.block.prepared,
          scene: { ...scene, title: 'Competing list' },
          sections: result.block.prepared.sections.map(section => ({
            ...section,
            scene: { ...scene, title: 'Competing list' },
          })),
        },
      },
    };
    const repeated = buildLessonPlaybackCommitPatch(
      { snapshot: savedSnapshot, incarnationId: 'incarnation-1', revision: 3 },
      competing
    );
    expect(
      applyProjectPatch(savedSnapshot, repeated ?? {}, savedSnapshot.updatedAt).learningPlan
        ?.sections?.[0]?.playback?.blocks[0]
    ).toEqual(saved?.playback?.blocks[0]);
  });
  test('updates one block while preserving a concurrent note, voice and other block', () => {
    const section = playbackSection();
    const result = playbackResult(section);
    section.playback = preparedPlayback(section);
    section.playback = {
      ...section.playback,
      blocks: section.playback.blocks.map(block => ({
        ...block,
        audio: block.audio.map(audio => ({ ...audio, voice: 'Zephyr' })),
      })),
    };
    section.annotations = [{ id: 'concurrent-note', text: 'Appunto' }];
    const snapshot = playbackProject(section);
    const patch = buildLessonPlaybackCommitPatch(
      { incarnationId: 'incarnation-1', revision: 2, snapshot },
      result
    );
    const saved = applyProjectPatch(snapshot, patch ?? {}, snapshot.updatedAt);
    const savedSection = saved.learningPlan?.sections?.[0];
    expect(savedSection?.annotations).toEqual(section.annotations);
    expect(savedSection?.playback?.blocks[1]).toEqual(section.playback.blocks[1]);
    expect(savedSection?.playback?.blocks[0]?.audio.map(audio => audio.voice)).toEqual([
      'Zephyr',
      'Kore',
    ]);
    const repeated = buildLessonPlaybackCommitPatch(
      { incarnationId: 'incarnation-1', revision: 3, snapshot: saved },
      result
    );
    expect(
      applyProjectPatch(saved, repeated ?? {}, saved.updatedAt).learningPlan?.sections?.[0]
        ?.playback?.blocks[0]?.audio
    ).toHaveLength(2);
  });
  test.each([
    'content',
    'generation',
    'incarnation',
  ])('rejects stale work after %s changes', change => {
    const section = playbackSection();
    const result = playbackResult(section);
    if (change === 'content')
      section.contentBlocks = [{ type: 'markdown', markdown: 'Testo nuovo' }];
    if (change === 'generation') section.lastGenerationRunId = 'generation-2';
    expect(() =>
      buildLessonPlaybackCommitPatch(
        {
          snapshot: playbackProject(section),
          revision: 1,
          incarnationId: change === 'incarnation' ? 'recreated' : 'incarnation-1',
        },
        result
      )
    ).toThrow();
  });
  test('adopts audio, patches the locked project and notifies in the checkpoint transaction', async () => {
    const transaction = {} as TransactionSql;
    const input = playbackResult();
    const adoptNodeAssets = vi.fn(async () => []);
    const appendRevision = vi.fn(async () => undefined);
    const patchProject = vi.fn(async (tx, request) => {
      expect(tx).toBe(transaction);
      expect(request.playbackWrite).toBe(true);
      const snapshot = playbackProject();
      const patch = request.buildPatch({ snapshot, revision: 5, incarnationId: 'incarnation-1' });
      return {
        meta: { id: snapshot.id, revision: 6 },
        snapshot: applyProjectPatch(snapshot, patch, snapshot.updatedAt),
        projectChanged: true,
      };
    });
    await createLessonPlaybackPersistence({
      assets: { adoptNodeAssets },
      patchProject: patchProject as never,
      appendRevision,
    })({
      transaction,
      input,
      output: input,
      execution: { runId: 'run-1', nodeInstanceId: 'root/persist-block' },
      config: { maxAttempts: 3, timeoutMs: 60_000 },
      services: {} as never,
    });
    expect(adoptNodeAssets).toHaveBeenCalledWith(
      transaction,
      expect.objectContaining({
        nodeInstanceId: 'root/prepare-block',
        assetIds: [input.block.audio[0]?.asset.id],
        runId: 'run-1',
      })
    );
    expect(appendRevision).toHaveBeenCalledWith(
      transaction,
      expect.objectContaining({ revision: 6, projectId: 'project-1', runId: 'run-1' })
    );
  });
});

test.each([
  'legacy-key',
  'different-speech',
])('rejects incompatible checkpointed preparation at commit: %s', mismatch => {
  const markdown =
    'A system has <mark data-nous-annotation-id="note">boundaries</mark> and interactions.';
  const section = {
    ...playbackSection(),
    content: markdown,
    contentBlocks: [{ type: 'markdown' as const, markdown }],
  };
  const result = playbackResult(section);
  const stale = {
    ...result,
    target: {
      ...result.target,
      ...(mismatch === 'legacy-key'
        ? { lessonKey: 'e8489e83fbb9ff282833c647795465b5ee95f5a75253ea899ae6d5667958652f' }
        : {}),
    },
    block: { ...result.block, speech: markdown },
  };
  expect(() =>
    buildLessonPlaybackCommitPatch(
      { snapshot: playbackProject(section), revision: 1, incarnationId: 'incarnation-1' },
      stale
    )
  ).toThrow(
    expect.objectContaining({ failure: expect.objectContaining({ code: 'lesson_playback_stale' }) })
  );
});

test.each([
  'audio',
  'visual-only',
  'already-prepared',
] as const)('adopts only the annotated image that the playback revision retains (%s)', async mode => {
  const section = playbackSection();
  const visualOnly = mode !== 'audio';
  const image = { id: 'c'.repeat(64), hash: 'd'.repeat(64), byteSize: 7, mediaType: 'image/png' };
  const spec = imageAnnotateGold[0];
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
  const previous = preparedPlayback(section);
  section.playback =
    mode === 'already-prepared'
      ? {
          ...previous,
          blocks: previous.blocks.map(block => ({
            ...block,
            prepared: {
              motion: [],
              scene: {
                type: 'concepts',
                title: 'Riscontri',
                body: '',
                quote: '',
                note: '',
                groups: [],
                items: [
                  { label: 'Prima frase', detail: '', icon: '' },
                  { label: 'Seconda frase', detail: '', icon: '' },
                ],
              },
            },
          })),
        }
      : previous;
  const base = playbackResult(section);
  const store = new InMemoryProjectStore();
  const { userId, projectId } = base.target;
  store.seedProject(userId, playbackProject(section));
  const before = await store.loadProjectWithRevision(userId, projectId);
  if (!before) throw new Error('Expected a seeded project.');
  const input = {
    ...base,
    target: { ...base.target, incarnationId: before.incarnationId, visualOnly },
    imageAssetIds: [image.id],
    block: { ...base.block, prepared: { motion: [], scene } },
  };
  const transaction = {} as TransactionSql;
  const adoptNodeAssets = vi.fn(async () => {
    await Promise.resolve();
    expect(await store.loadProjectWithRevision(userId, projectId)).toEqual(before);
    return [];
  });
  await createLessonPlaybackPersistence({
    assets: { adoptNodeAssets },
    patchProject: store.patchProjectInTransaction,
    appendRevision: async () => undefined,
  })({
    transaction,
    input,
    output: input,
    execution: { runId: 'run-1', nodeInstanceId: 'root/persist-block' },
    config: { maxAttempts: 3, timeoutMs: 60_000 },
    services: {} as never,
  });
  const keepsImage = mode !== 'already-prepared';
  expect(adoptNodeAssets).toHaveBeenCalledExactlyOnceWith(
    transaction,
    expect.objectContaining({
      assetIds: [
        ...(visualOnly ? [] : [base.block.audio[0]?.asset.id]),
        ...(keepsImage ? [image.id] : []),
      ],
    })
  );
  const saved = await store.loadProjectWithRevision(userId, projectId);
  if (!saved) throw new Error('Expected a saved project.');
  expect(saved.revision).toBe(before.revision + 1);
  expect(collectProjectAssetReferences(saved.snapshot).some(asset => asset.id === image.id)).toBe(
    keepsImage
  );
});
