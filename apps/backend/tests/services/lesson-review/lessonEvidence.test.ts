import assert from 'node:assert/strict';
import { describe, expect, test } from 'vitest';
import { getLessonReferenceAvailability } from '../../../src/services/lesson-generation/lessonGenerationPrompt.js';
import { encodeLessonPrimarySources } from '../../../src/services/lesson-generation/lessonPrimarySourceContext.js';
import {
  buildLessonEvidenceMaterials,
  formatLessonEvidence,
  resolveLessonEvidence,
} from '../../../src/services/lesson-review/lessonEvidence.js';

const sources = [
  {
    sourceId: 'video-source',
    title: 'Misure',
    url: 'https://www.youtube.com/watch?v=evidence',
    youtubeTranscript: {
      segments: [
        { startSeconds: 0.25, endSeconds: 2.75, text: 'Introduzione al canale.' },
        { startSeconds: 2.5, endSeconds: 5.8, text: 'La temperatura diminuisce.' },
        {
          startSeconds: 5.8,
          endSeconds: 8.125,
          text: 'Questo vale soltanto a pressione costante.',
        },
        { startSeconds: 9, endSeconds: 14, text: 'Iscrivetevi per altri video.' },
      ],
    },
  },
  {
    title: 'Ripetizione',
    youtubeTranscript: {
      segments: [
        { startSeconds: 0, endSeconds: 3, text: 'A pressione costante la temperatura diminuisce.' },
      ],
    },
  },
  { title: 'Tema estraneo', note: 'Storia della fotografia.' },
];
const materials = () =>
  buildLessonEvidenceMaterials({ sourceContext: '', researchContext: '', sources });
const selection = () => ({
  materials: [
    {
      materialId: 'source-0',
      reason: 'Mostra il fenomeno e la condizione.',
      passages: [
        { firstUnit: 1, lastUnit: 2, claims: ['La temperatura diminuisce a pressione costante.'] },
      ],
      overlaps: [],
    },
    {
      materialId: 'source-1',
      reason: 'Ripete il contenuto già sostenuto.',
      passages: [],
      overlaps: [
        {
          firstUnit: 0,
          lastUnit: 0,
          retainedMaterialId: 'source-0',
          retainedFirstUnit: 1,
          retainedLastUnit: 2,
          reason: 'Stessa affermazione e stessa condizione.',
        },
      ],
    },
    {
      materialId: 'source-2',
      reason: 'Non sostiene il fenomeno della lezione.',
      passages: [],
      overlaps: [],
    },
  ],
});

describe('lesson evidence references', () => {
  test('derives available reference roles from retained passages and preserves legacy inputs', () => {
    const input = { sourceContext: 'Omitted primary document', researchContext: '', sources };
    expect(getLessonReferenceAvailability(input)).toEqual({
      hasPrimaryMaterial: true,
      hasReferenceMaterial: true,
      isResearchOnly: false,
    });
    const evidencePacket = resolveLessonEvidence(materials(), selection());
    expect(getLessonReferenceAvailability({ ...input, evidencePacket })).toEqual({
      hasPrimaryMaterial: false,
      hasReferenceMaterial: true,
      isResearchOnly: true,
    });
    expect(
      getLessonReferenceAvailability({
        ...input,
        evidencePacket: { ...evidencePacket, passages: [] },
      })
    ).toEqual({
      hasPrimaryMaterial: false,
      hasReferenceMaterial: false,
      isResearchOnly: false,
    });
  });
  test('forwards selected web-note lines without repeating the full note in source identity', () => {
    const source = {
      title: 'Documentazione',
      url: 'https://example.org',
      note: 'Regola utile.\nDettagli estranei.',
    };
    const original = buildLessonEvidenceMaterials({
      sourceContext: '',
      researchContext: '',
      sources: [source],
    });
    const packet = resolveLessonEvidence(original, {
      materials: [
        {
          materialId: 'source-0',
          reason: 'Sostiene la regola.',
          overlaps: [],
          passages: [{ firstUnit: 0, lastUnit: 0, claims: ['Regola utile.'] }],
        },
      ],
    });
    expect(packet.passages[0]?.source).toEqual({ title: source.title, url: source.url });
    expect(packet.passages[0]?.units.map(unit => unit.text).join('')).toBe('Regola utile.\n');
    expect(source.note).toBe('Regola utile.\nDettagli estranei.');
  });
  test('accepts overlap citations narrowed to units inside a retained passage', () => {
    const response = selection();
    const overlap = response.materials[1]?.overlaps[0];
    assert(overlap);
    overlap.retainedLastUnit = 1;
    expect(resolveLessonEvidence(materials(), response).selection).toEqual(response);
    overlap.retainedFirstUnit = 2;
    expect(() => resolveLessonEvidence(materials(), response)).toThrow('invalid source references');
    overlap.retainedFirstUnit = 3;
    overlap.retainedLastUnit = 3;
    expect(() => resolveLessonEvidence(materials(), response)).toThrow('invalid source references');
  });
  test('retains each document identity when selecting content without its header', () => {
    const parts = ['source-a', 'source-b'].map(sourceId => ({
      source: {
        sourceId,
        title: `${sourceId}.pdf`,
        chunkIds: [`${sourceId}:chunk-1`],
        pageStart: 3,
      },
      text: `CHUNK ${sourceId}:chunk-1\nContenuto di ${sourceId}.`,
    }));
    const original = buildLessonEvidenceMaterials({
      sourceContext: encodeLessonPrimarySources(parts),
      researchContext: '',
      sources: [],
    });
    const packet = resolveLessonEvidence(original, {
      materials: [
        {
          materialId: 'primary',
          reason: 'Entrambi i documenti sostengono la lezione.',
          overlaps: [],
          passages: [1, 3].map(unit => ({
            firstUnit: unit,
            lastUnit: unit,
            claims: ['Affermazione pertinente.'],
          })),
        },
      ],
    });
    expect(packet.passages.map(passage => passage.units)).toEqual(
      parts.map(part => [
        {
          source: part.source,
          text: part.text.split('\n')[1],
          startOffset: part.text.indexOf('\n') + 1,
          endOffset: part.text.length,
        },
      ])
    );
    expect(
      JSON.parse(formatLessonEvidence(packet)).map(
        (passage: { primarySources: unknown }) => passage.primarySources
      )
    ).toEqual(
      parts.map((part, index) => [
        { source: part.source, firstUnit: index * 2 + 1, lastUnit: index * 2 + 1 },
      ])
    );

    const adjacent = resolveLessonEvidence(original, {
      materials: [
        {
          materialId: 'primary',
          reason: 'Both documents are relevant.',
          overlaps: [],
          passages: [{ firstUnit: 0, lastUnit: 3, claims: ['Both definitions.'] }],
        },
      ],
    });
    const [formatted] = JSON.parse(formatLessonEvidence(adjacent));
    expect(formatted.primarySources).toEqual(
      parts.map((part, index) => ({
        source: part.source,
        firstUnit: index * 2,
        lastUnit: index * 2 + 1,
      }))
    );
    expect(formatted.text).toBe(parts.map(part => part.text).join(''));
    expect(formatted).not.toHaveProperty('units');
  });
  test('keeps canonical text, overlapping timestamps, qualifier and source identity without mutating originals', () => {
    const original = structuredClone(sources);
    const packet = resolveLessonEvidence(materials(), selection());
    expect(packet.passages).toHaveLength(1);
    expect(packet.passages[0]).toMatchObject({
      sourceIndex: 0,
      source: { sourceId: 'video-source', url: sources[0].url },
      units: sources[0].youtubeTranscript?.segments.slice(1, 3),
    });
    expect(sources).toEqual(original);
    const selectedPassage = packet.passages[0];
    assert(selectedPassage);
    const { units, ...passage } = selectedPassage;
    expect(JSON.parse(formatLessonEvidence(packet))[0]).toEqual({
      ...passage,
      primarySources: [],
      segments: units.map(({ text, startSeconds, endSeconds }) => ({
        endSeconds,
        startSeconds,
        text,
      })),
    });
    expect(packet.selection.materials[2]?.passages).toEqual([]);
  });

  test('preserves exact primary-text offsets and removes duplicated dossier transcript expansion', () => {
    const primary = 'Prima riga.\r\nSeconda riga.\n';
    const result = buildLessonEvidenceMaterials({
      sourceContext: primary,
      researchContext: JSON.stringify({ factualSummary: 'Sintesi', sources }),
      sources,
    });
    assert(result[0] && result[1]);
    const units = result[0].units;
    expect(units.map(unit => primary.slice(unit.startOffset, unit.endOffset)).join('')).toBe(
      primary
    );
    expect(result[1].units.map(unit => unit.text).join('')).toBe(
      JSON.stringify({ factualSummary: 'Sintesi' }, null, 2)
    );
  });

  test.each([
    'unknown',
    'missing',
    'duplicate',
    'out-of-range',
    'reversed',
    'overlap',
    'unretained-duplicate',
  ] as const)('rejects %s references instead of inventing source support', defect => {
    const response = selection();
    const [first, second, third] = response.materials;
    assert(first && second && third && first.passages[0] && second.overlaps[0]);
    if (defect === 'unknown') first.materialId = 'source-99';
    if (defect === 'missing') response.materials.pop();
    if (defect === 'duplicate') third.materialId = 'source-0';
    if (defect === 'out-of-range') first.passages[0].lastUnit = 99;
    if (defect === 'reversed') first.passages[0].firstUnit = 3;
    if (defect === 'overlap')
      first.passages.push({ firstUnit: 2, lastUnit: 3, claims: ['Duplicato'] });
    if (defect === 'unretained-duplicate') second.overlaps[0].retainedFirstUnit = 0;
    expect(() => resolveLessonEvidence(materials(), response)).toThrow('invalid source references');
  });
});
