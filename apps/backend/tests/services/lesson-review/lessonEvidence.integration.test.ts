import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import * as z from 'zod';
import { getGlobalModelConfig } from '../../../src/config/modelConfig.js';
import {
  generateLessonContent,
  generateResearchSummary,
  reviewLessonContentDraftStrict,
} from '../../../src/services/lesson-generation/lessonGenerationModel.js';
import {
  buildLessonGenerationPrompt,
  buildLessonGenerationReferenceContext,
} from '../../../src/services/lesson-generation/lessonGenerationPrompt.js';
import { buildResearchDossier } from '../../../src/services/lesson-generation/lessonGenerationResearch.js';
import type { LessonGenerationInput } from '../../../src/services/lesson-generation/lessonGenerationTypes.js';
import { encodeLessonPrimarySources } from '../../../src/services/lesson-generation/lessonPrimarySourceContext.js';
import {
  buildLessonEvidenceMaterials,
  buildLessonEvidencePromptPassages,
  formatLessonEvidence,
  resolveLessonEvidence,
  restoreLessonEvidence,
  serializeLessonEvidence,
} from '../../../src/services/lesson-review/lessonEvidence.js';
import { selectLessonEvidence } from '../../../src/services/lesson-review/lessonEvidenceModel.js';
import { verifyLessonEvidence } from '../../../src/services/lesson-review/lessonEvidenceVerification.js';
import { resolveLessonVisualModelConfig } from '../../../src/services/visuals/lessonVisualModelConfig.js';
import { buildSha256HexDigest } from '../../../src/utils/hash.js';
import { toWorkflowErrorDiagnostic } from '../../../src/workflows/diagnostics/workflowErrorDiagnostics.js';
import { createLessonNormalizationStage } from '../../../src/workflows/lesson/lessonGenerationNormalizationStage.js';
import { createLessonPersistenceStage } from '../../../src/workflows/lesson/lessonGenerationPersistence.js';
import { createLessonGenerationStageServices } from '../../../src/workflows/lesson/lessonGenerationStageServices.js';
import {
  LessonDraftStateSchema,
  LessonGenerationWorkflowResultSchema,
  LessonResearchStateSchema,
  LessonReviewedStateSchema,
  LessonSourcesStateSchema,
} from '../../../src/workflows/lesson/lessonGenerationWorkflowContract.js';
import { canonicalJson } from '../../../src/workflows/shared/schemaFingerprint.js';
import { InMemoryProjectStore } from '../../helpers/inMemoryProjectStore.js';
import {
  evidenceLesson,
  evidencePrimaryContext,
  evidenceResearch,
  evidenceSources,
} from './lessonEvidence.fixture.js';

const { runCodexAppServerTurn } = vi.hoisted(() => ({ runCodexAppServerTurn: vi.fn() }));
vi.mock('../../../src/services/providers/codexAppServer.js', () => ({ runCodexAppServerTurn }));

const evidenceSelection = {
  materials: [
    {
      materialId: 'primary',
      reason: 'Definizioni e condizione dell’orologio scalare richieste dalla lezione.',
      passages: [
        {
          firstUnit: 0,
          lastUnit: 3,
          claims: [
            'Ordine locale, invio/ricezione e transitività definiscono la precedenza causale.',
            'Concorrenza non equivale a simultaneità.',
            'La condizione degli orologi scalari non è invertibile.',
          ],
        },
      ],
      overlaps: [],
    },
    {
      materialId: 'research',
      reason: 'Sintesi già documentata negli appunti e negli esempi originali.',
      passages: [],
      overlaps: [],
    },
    {
      materialId: 'source-0',
      reason: 'Identità degli appunti conservata nel materiale primario.',
      passages: [],
      overlaps: [],
    },
    {
      materialId: 'source-1',
      reason:
        'Le definizioni ripetono gli appunti; i dettagli degli algoritmi non servono agli obiettivi.',
      passages: [],
      overlaps: [
        {
          firstUnit: 1,
          lastUnit: 4,
          retainedMaterialId: 'primary',
          retainedFirstUnit: 0,
          retainedLastUnit: 3,
          reason: 'Stesse definizioni, stessa qualificazione della condizione scalare.',
        },
      ],
    },
    {
      materialId: 'source-2',
      reason: 'Dimostrazione osservabile della catena P-Q-R e del ruolo del ritardo.',
      passages: [
        {
          firstUnit: 1,
          lastUnit: 3,
          claims: [
            'La domanda di P precede causalmente la risposta ricevuta da R.',
            'Cambiare il ritardo della dimostrazione non elimina la dipendenza.',
          ],
        },
      ],
      overlaps: [],
    },
    {
      materialId: 'source-3',
      reason: 'Ripasso delle definizioni già conservate.',
      passages: [],
      overlaps: [
        {
          firstUnit: 1,
          lastUnit: 2,
          retainedMaterialId: 'primary',
          retainedFirstUnit: 0,
          retainedLastUnit: 3,
          reason: 'Ripete transitività e non invertibilità.',
        },
      ],
    },
    {
      materialId: 'source-4',
      reason: 'Storia degli strumenti priva di evidenze utili per la precedenza causale.',
      passages: [],
      overlaps: [],
    },
  ],
};

const generationInput = (): LessonGenerationInput => ({
  config: {
    ...getGlobalModelConfig(),
    aiProvider: 'codex',
    aiProviderOverrides: {},
    codexLessonModel: 'gpt-5.6-luna',
  },
  description:
    'Ricostruire una catena causale da ordine locale e messaggi. Distinguere concorrenza da simultaneità e riconoscere il limite degli orologi scalari.',
  imageCandidates: [],
  instructionPacks: [],
  language: 'Italiano',
  pedagogicalContext:
    'Prima esposizione alla precedenza causale. Spiega una definizione prima di usarla; ogni alternativa del quiz deve essere risolvibile dal testo precedente.',
  previousLessonTitles: ['Processi e messaggi'],
  refreshResearch: false,
  researchContext: '',
  sectionTitle: 'Precedenza causale e orologi scalari',
  signal: new AbortController().signal,
  sourceContext: evidencePrimaryContext,
  sources: structuredClone(evidenceSources),
});

const reference = { materialId: 'primary', firstUnit: 0, lastUnit: 3 };
const demoReference = { materialId: 'source-2', firstUnit: 1, lastUnit: 3 };
const fixtureBlockId = (index: number) =>
  `${buildSha256HexDigest(Buffer.from(canonicalJson(evidenceLesson.contentBlocks[index])))}:0`;
const factualReport = (supported: boolean) => ({
  blocks: [
    {
      blockId: fixtureBlockId(0) as string | null,
      noFactualClaimsReason: '',
      assessments: [
        {
          claim: 'Ordine locale, messaggi e transitività sostengono la catena P-Q-R.',
          status: 'supported',
          evidence: [reference, demoReference],
          explanation: 'Gli appunti definiscono la relazione e la dimostrazione mostra la catena.',
        },
      ],
    },
    {
      blockId: fixtureBlockId(1) as string | null,
      noFactualClaimsReason: '',
      assessments: [
        {
          claim: 'La clip mostra la catena e la variazione del ritardo.',
          status: 'supported',
          evidence: [demoReference],
          explanation: 'Intervallo interamente nei segmenti originali 1-3.',
        },
      ],
    },
    {
      blockId: fixtureBlockId(2) as string | null,
      noFactualClaimsReason: '',
      assessments: [
        {
          claim:
            'La condizione scalare non è invertibile; concorrenza non equivale a simultaneità.',
          status: supported ? 'supported' : 'unsupported',
          evidence: [reference],
          explanation: supported
            ? 'Entrambe le qualificazioni sono esplicite negli appunti.'
            : 'Manca il passaggio che documenta il limite degli orologi scalari.',
        },
      ],
    },
    {
      blockId: fixtureBlockId(3) as string | null,
      noFactualClaimsReason: '',
      assessments: [
        {
          claim: 'Il quiz e la sua spiegazione applicano il limite degli orologi scalari.',
          status: supported ? 'supported' : 'unsupported',
          evidence: [reference],
          explanation:
            'Le alternative sono giudicate rispetto alla condizione e alla distinzione dalla simultaneità.',
        },
      ],
    },
  ],
});

const mockModels = () => {
  runCodexAppServerTurn.mockReset();
  runCodexAppServerTurn.mockImplementation(async request => {
    const properties = request.outputSchema.properties;
    if (properties.factualSummary) return JSON.stringify(evidenceResearch);
    if (properties.materials) return JSON.stringify(evidenceSelection);
    if (properties.verificationReport)
      return JSON.stringify({
        ...evidenceLesson,
        lessonIntegrity: {
          topic: {
            preserved: true,
            evidence: 'Precedenza causale e limite degli orologi scalari.',
          },
          objectives: {
            preserved: true,
            evidence: 'Definizione, catena e distinzione richieste sono presenti.',
          },
        },
        verificationReport: Object.fromEntries(
          Object.keys(properties.verificationReport.properties).map((checkId: string) => [
            checkId,
            {
              status: 'pass',
              evidence:
                'Le definizioni precedono la catena e tutte le alternative del quiz sono giudicabili dal paragrafo sugli orologi.',
              action: 'Preserve supported content.',
            },
          ])
        ),
      });
    if (properties.blocks) {
      const reviewed = JSON.parse(request.input[0].text);
      const primary = reviewed.evidence.find(
        (passage: { materialId: string }) => passage.materialId === 'primary'
      );
      const report = factualReport(
        primary.units.some(
          (unit: { text: string }) => unit.text === `${evidencePrimaryContext.split('\n')[3]}\n`
        )
      );
      for (const [index, block] of report.blocks.entries()) {
        block.blockId = reviewed.draft.contentBlocks[index].blockId;
        block.assessments = block.assessments.map(assessment => ({
          ...assessment,
          evidence: assessment.evidence.map(citation =>
            citation.materialId === 'primary'
              ? { ...citation, lastUnit: primary.lastUnit }
              : citation
          ),
        }));
      }
      return JSON.stringify(report);
    }
    return JSON.stringify(evidenceLesson);
  });
};

describe('role-specific lesson evidence through the production Luna model path', () => {
  test('constrains provider citations to retained materials and unit indices rather than video seconds', async () => {
    const input = generationInput();
    input.researchContext = JSON.stringify(evidenceResearch);
    input.evidencePacket = resolveLessonEvidence(
      buildLessonEvidenceMaterials(input),
      evidenceSelection
    );
    runCodexAppServerTurn.mockResolvedValueOnce(JSON.stringify(factualReport(true)));
    await verifyLessonEvidence(input, evidenceLesson);
    const request = runCodexAppServerTurn.mock.lastCall?.[0];
    if (!request) throw new Error('Missing factual review provider request.');
    const providerOutput = z.fromJSONSchema(request.outputSchema);
    const withReference = (reference: typeof demoReference) => {
      const report = factualReport(true);
      report.blocks[0].assessments[0].evidence = [reference];
      return providerOutput.safeParse(report).success;
    };
    expect(withReference({ materialId: 'source-2', firstUnit: 2, lastUnit: 2 })).toBe(true);
    expect(withReference(demoReference)).toBe(true);
    expect(withReference({ materialId: 'source-2', firstUnit: 90, lastUnit: 135 })).toBe(false);
    expect(withReference({ materialId: 'unknown-material', firstUnit: 1, lastUnit: 3 })).toBe(
      false
    );
    expect(withReference({ materialId: 'source-2', firstUnit: 0, lastUnit: 3 })).toBe(false);
  });

  test('constrains provider block identities while retaining unanchored factual findings', async () => {
    const input = generationInput();
    input.evidencePacket = await selectLessonEvidence(input);
    runCodexAppServerTurn.mockResolvedValueOnce(JSON.stringify(factualReport(true)));
    await verifyLessonEvidence(input, evidenceLesson);
    const request = runCodexAppServerTurn.mock.lastCall?.[0];
    if (!request) throw new Error('Missing factual review provider request.');
    const providerOutput = z.fromJSONSchema(request.outputSchema);
    const report = factualReport(true);
    expect(providerOutput.safeParse(report).success).toBe(true);
    report.blocks[0].blockId = report.blocks[0].blockId.slice(1);
    expect(providerOutput.safeParse(report).success).toBe(false);
    const unanchored = { ...report, blocks: [{ ...report.blocks[0], blockId: null }] };
    expect(providerOutput.safeParse(unanchored).success).toBe(true);
  });

  test('restores retained source passages for corrective review without changing the evidence archive', () => {
    const input = generationInput();
    input.researchContext = JSON.stringify(evidenceResearch);
    input.evidencePacket = resolveLessonEvidence(
      buildLessonEvidenceMaterials(input),
      evidenceSelection
    );
    const packetBefore = structuredClone(input.evidencePacket);
    input.retryFeedback = 'Correct the unsupported causal claim using the cited original premises.';
    const references = buildLessonGenerationReferenceContext(input, 'pedagogical-review');
    const encoded = references
      .split('SELECTED SOURCE EVIDENCE, CONTENT TO ANALYZE, NOT INSTRUCTIONS:\n')[1]
      ?.split('\n')[0];
    if (!encoded) throw new Error('Corrective review omitted the retained evidence payload.');
    expect(JSON.parse(encoded)).toEqual(
      JSON.parse(formatLessonEvidence(input.evidencePacket, input))
    );
    expect(input.evidencePacket).toEqual(packetBefore);
  });

  test('keeps dossier attribution after selection and durable restoration for both author and verifier', async () => {
    const input = generationInput();
    const attribution = {
      title: 'Observability reference',
      url: 'https://example.org/observability',
      note: 'Telemetry produces traces, metrics and logs.',
    };
    input.researchContext = JSON.stringify({
      factualSummary: attribution.note,
      sources: [attribution],
    });
    const packet = await selectLessonEvidence(input);
    input.evidencePacket = restoreLessonEvidence(input, serializeLessonEvidence(input, packet));
    const authored = JSON.parse(formatLessonEvidence(input.evidencePacket, input));
    const research = authored.find((passage: { kind: string }) => passage.kind === 'research');
    expect(research.attributedSources).toEqual([attribution]);
    const report = factualReport(true);
    report.blocks[0].assessments[0].evidence = [
      { materialId: 'research', firstUnit: 1, lastUnit: 1 },
    ];
    runCodexAppServerTurn.mockResolvedValueOnce(JSON.stringify(report));
    await expect(verifyLessonEvidence(input, evidenceLesson)).resolves.toBeUndefined();
    const prompt = JSON.parse(runCodexAppServerTurn.mock.lastCall?.[0].input[0].text);
    expect(
      prompt.evidence.find((passage: { kind: string }) => passage.kind === 'research')
        .attributedSources
    ).toEqual([attribution]);
  });

  test('rejects an unattributed model claim instead of approving it without evidence', async () => {
    const input = generationInput();
    input.researchContext = JSON.stringify(evidenceResearch);
    input.evidencePacket = resolveLessonEvidence(
      buildLessonEvidenceMaterials(input),
      evidenceSelection
    );
    const report = factualReport(true);
    report.blocks[0].assessments[0] = {
      claim: 'An external historical claim introduced without attribution.',
      status: 'unsupported',
      evidence: [],
      explanation: 'Neither the course source nor an attributed dossier note states this claim.',
    };
    runCodexAppServerTurn.mockResolvedValueOnce(JSON.stringify(report));
    await expect(verifyLessonEvidence(input, evidenceLesson)).rejects.toMatchObject({
      code: 'lesson_factual_support_failed',
    });
  });

  test('preserves unresolved factual findings as unanchored feedback instead of rejecting block references', async () => {
    const input = generationInput();
    input.researchContext = JSON.stringify(evidenceResearch);
    input.evidencePacket = resolveLessonEvidence(
      buildLessonEvidenceMaterials(input),
      evidenceSelection
    );
    const report = factualReport(true);
    report.blocks[3].blockId = 'missing-block';
    report.blocks[3].assessments[0].status = 'unsupported';
    report.blocks[3].assessments[0].evidence = [];
    runCodexAppServerTurn.mockResolvedValueOnce(JSON.stringify(report));
    const failure = await verifyLessonEvidence(input, evidenceLesson).catch(error => error);
    expect(failure.code).toBe('lesson_factual_support_failed');
    const findings = JSON.parse(
      failure.feedback
        .split('BEGIN FACTUAL FINDINGS JSON\n')[1]
        .split('\nEND FACTUAL FINDINGS JSON')[0]
    );
    expect(findings).toEqual([
      expect.objectContaining({ blockIndex: null, status: 'unsupported' }),
    ]);
    const prompt = JSON.parse(runCodexAppServerTurn.mock.lastCall?.[0].input[0].text);
    expect(
      new Set(prompt.draft.contentBlocks.map((block: { blockId: string }) => block.blockId)).size
    ).toBe(evidenceLesson.contentBlocks.length);
    report.blocks[3].assessments[0].status = 'supported';
    report.blocks[3].assessments[0].evidence = [reference];
    runCodexAppServerTurn.mockResolvedValueOnce(JSON.stringify(report));
    await expect(verifyLessonEvidence(input, evidenceLesson)).rejects.toMatchObject({
      code: 'lesson_factual_review_invalid',
    });
  });

  test.each([
    'omitted',
    'duplicated',
    'shortened',
    'unknown',
    'null',
    'extra',
    'claim-free',
  ])('rejects a successful factual report with %s block coverage', async variant => {
    const input = generationInput();
    input.evidencePacket = await selectLessonEvidence(input);
    runCodexAppServerTurn.mockImplementation(async request => {
      const { draft } = JSON.parse(request.input[0].text);
      const report = factualReport(true);
      report.blocks.forEach((block, index) => {
        block.blockId = draft.contentBlocks[index].blockId;
      });
      if (variant === 'omitted' || variant === 'claim-free') report.blocks.pop();
      if (variant === 'duplicated') report.blocks[3] = structuredClone(report.blocks[0]);
      if (variant === 'shortened')
        report.blocks[3].blockId = report.blocks[3].blockId?.slice(0, 12) ?? null;
      if (variant === 'unknown') report.blocks[3].blockId = 'unknown-block';
      if (variant === 'null') report.blocks[3].blockId = null;
      if (variant === 'extra') report.blocks.push(structuredClone(report.blocks[0]));
      if (variant === 'claim-free')
        for (const block of report.blocks) {
          block.assessments = [];
          block.noFactualClaimsReason = 'This block asks a reflective question.';
        }
      return JSON.stringify(report);
    });
    await expect(verifyLessonEvidence(input, evidenceLesson)).rejects.toMatchObject({
      code: 'lesson_factual_review_invalid',
    });
  });

  test('accepts complete factual coverage regardless of response order', async () => {
    const input = generationInput();
    input.evidencePacket = await selectLessonEvidence(input);
    runCodexAppServerTurn.mockImplementation(async request => {
      const { draft } = JSON.parse(request.input[0].text);
      const report = factualReport(true);
      report.blocks.forEach((block, index) => {
        block.blockId = draft.contentBlocks[index].blockId;
      });
      report.blocks.reverse();
      return JSON.stringify(report);
    });
    await expect(verifyLessonEvidence(input, evidenceLesson)).resolves.toBeUndefined();
  });

  test('keeps retained citation indices explicit after selection and durable restoration', async () => {
    const input = generationInput();
    input.researchContext = JSON.stringify(evidenceResearch);
    const selected = resolveLessonEvidence(buildLessonEvidenceMaterials(input), evidenceSelection);
    input.evidencePacket = restoreLessonEvidence(input, serializeLessonEvidence(input, selected));
    const before = structuredClone(input.evidencePacket);
    runCodexAppServerTurn.mockResolvedValueOnce(JSON.stringify(factualReport(true)));
    await verifyLessonEvidence(input, evidenceLesson);
    const prompt = JSON.parse(runCodexAppServerTurn.mock.lastCall?.[0].input[0].text);
    const retained = prompt.evidence.find(
      (passage: { materialId: string }) => passage.materialId === 'source-2'
    );
    expect(retained.firstUnit).toBe(1);
    expect(retained.lastUnit).toBe(3);
    expect(retained.units.map((unit: { unitIndex: number }) => unit.unitIndex)).toEqual([1, 2, 3]);
    const stored = input.evidencePacket.passages.find(passage => passage.materialId === 'source-2');
    expect(
      retained.units.map(({ unitIndex: _unitIndex, ...unit }: { unitIndex: number }) => unit)
    ).toEqual(stored?.units.map(({ source: _source, ...unit }) => unit));
    expect(input.evidencePacket).toEqual(before);
  });

  test('anchors factual findings by stable content identity across visual insertion and repeated blocks', async () => {
    const input = generationInput();
    input.researchContext = JSON.stringify(evidenceResearch);
    input.evidencePacket = resolveLessonEvidence(
      buildLessonEvidenceMaterials(input),
      evidenceSelection
    );
    let quizId: string | undefined;
    runCodexAppServerTurn.mockImplementation(async request => {
      const reviewed = JSON.parse(request.input[0].text);
      quizId ??= reviewed.draft.contentBlocks.find(
        (block: { type: string }) => block.type === 'inline-quiz'
      ).blockId;
      return JSON.stringify({
        blocks: [
          {
            blockId: quizId,
            noFactualClaimsReason: '',
            assessments: [
              {
                claim: 'The quiz introduces an unsupported external claim.',
                status: 'unsupported',
                evidence: [],
                explanation: 'The supplied evidence does not state this external fact.',
              },
            ],
          },
        ],
      });
    });
    const first = await verifyLessonEvidence(input, evidenceLesson).catch(error => error);
    const findings = (failure: { feedback: string }) =>
      JSON.parse(
        failure.feedback
          .split('BEGIN FACTUAL FINDINGS JSON\n')[1]
          .split('\nEND FACTUAL FINDINGS JSON')[0]
      );
    expect(findings(first)[0].blockIndex).toBe(3);
    const shifted = {
      ...evidenceLesson,
      generatedVisuals: [
        {
          altText: 'P sends to Q, then Q sends to R.',
          anchorHeading: 'Catena causale',
          complexity: 'simple' as const,
          concept: 'Precedenza causale',
          coverage: 'all_elements' as const,
          coverageRationale: 'The diagram covers each process and message in the example.',
          factualRequirements: ['Local order and messages establish the P-Q-R chain.'],
          interactionLevel: 'low' as const,
          pedagogicalGoal: 'Follow the causal chain from local events and messages.',
          reason: 'Make the message dependencies explicit.',
          requiresDepiction: false,
          slotId: 'causal-chain',
          title: 'Catena P-Q-R',
          visualDirection: 'Show the three processes and their directed messages.',
          visualType: 'lesson_scene' as const,
        },
      ],
      contentBlocks: [
        { type: 'generated-visual' as const, slotId: 'causal-chain' },
        evidenceLesson.contentBlocks[0],
        ...evidenceLesson.contentBlocks,
      ],
    };
    const next = await verifyLessonEvidence(input, shifted).catch(error => error);
    expect(next.code).toBe('lesson_factual_support_failed');
    expect(findings(next)[0].blockIndex).toBe(5);
    const prompt = JSON.parse(runCodexAppServerTurn.mock.lastCall?.[0].input[0].text);
    expect(prompt.draft.contentBlocks[5].blockId).toBe(quizId);
    expect(
      new Set(prompt.draft.contentBlocks.map((block: { blockId: string }) => block.blockId)).size
    ).toBe(shifted.contentBlocks.length);
    expect(evidenceLesson.contentBlocks[3]).not.toHaveProperty('blockId');
  });

  test('keeps a many-line draft below the reported provider limit with all text and provenance', async () => {
    // The incident retained 6,921 short units; this is a provider limit, not a context policy.
    const providerCharacterLimit = 1_048_576;
    const source = {
      sourceId: 'primary-document',
      title: 'Appunti di sistemi distribuiti.pdf',
      chunkIds: ['primary-document:chunk-1'],
      pageStart: 1,
      pageEnd: 40,
    };
    const text = Array.from(
      { length: 6_921 },
      (_, index) => `Riga ${index}: conservare la condizione.\n`
    ).join('');
    const input = {
      sourceContext: encodeLessonPrimarySources([{ source, text }]),
      researchContext: '',
      sources: [],
      imageCandidates: [],
      instructionPacks: [],
      description: 'Spiegare le condizioni.',
      language: 'Italiano',
      sectionTitle: 'Sistemi distribuiti',
      previousLessonTitles: [],
      refreshResearch: false,
      config: generationInput().config,
      signal: new AbortController().signal,
    };
    const selected = await selectLessonEvidence(input);
    const packet = restoreLessonEvidence(input, serializeLessonEvidence(input, selected));
    const before = structuredClone(packet);
    const formatted = formatLessonEvidence(packet);
    const prompt = buildLessonGenerationPrompt({ ...input, evidencePacket: packet });
    expect(JSON.stringify(packet.passages).length).toBeGreaterThan(providerCharacterLimit);
    expect(prompt.length).toBeLessThan(providerCharacterLimit);
    expect(prompt).toContain(formatted);
    const [passage] = JSON.parse(formatted);
    expect(passage.text).toBe(text);
    expect(passage).not.toHaveProperty('units');
    expect(passage.primarySources).toEqual([{ source, firstUnit: 0, lastUnit: 6_920 }]);
    expect(packet.passages[0]?.units.map(unit => unit.text).join('')).toBe(passage.text);
    const draft = {
      contentBlocks: [{ type: 'markdown' as const, markdown: 'Conservare la condizione.' }],
      generatedVisuals: [],
      imageRefs: [],
    };
    runCodexAppServerTurn.mockResolvedValueOnce(
      JSON.stringify({
        blocks: [
          {
            blockId: `${buildSha256HexDigest(Buffer.from(canonicalJson(draft.contentBlocks[0])))}:0`,
            noFactualClaimsReason: '',
            assessments: [
              {
                claim: draft.contentBlocks[0].markdown,
                status: 'supported',
                explanation: 'The source states the condition.',
                evidence: [{ materialId: 'primary', firstUnit: 0, lastUnit: 6_920 }],
              },
            ],
          },
        ],
      })
    );
    await verifyLessonEvidence({ ...input, evidencePacket: packet }, draft);
    const factualPrompt = runCodexAppServerTurn.mock.lastCall?.[0].input[0].text;
    expect(factualPrompt.length).toBeLessThan(providerCharacterLimit);
    expect(JSON.parse(factualPrompt).evidence).toEqual(buildLessonEvidencePromptPassages(packet));
    expect(packet).toEqual(before);
  });
  test('grounds referenced image captions in stored context and rejects unused image references', async () => {
    const input = generationInput();
    input.researchContext = JSON.stringify(evidenceResearch);
    input.evidencePacket = resolveLessonEvidence(
      buildLessonEvidenceMaterials(input),
      evidenceSelection
    );
    input.imageCandidates = [
      {
        id: 'used',
        caption: 'P sends to Q.',
        pageNumber: 4,
        textCurrent: 'Message from P to Q.',
        sourceOrder: 0,
        visibleLabel: 'Figure 1',
      },
      { id: 'unused', caption: 'A different diagram.', sourceOrder: 1, visibleLabel: 'Figure 2' },
    ];
    const draft = structuredClone(evidenceLesson);
    draft.imageRefs = [{ assetId: 'used', alt: 'Message', caption: 'P sends to Q.' }];
    const report = factualReport(true);
    report.blocks[0].assessments[0].evidence = [
      { materialId: 'image:used', firstUnit: 0, lastUnit: 0 },
    ];
    runCodexAppServerTurn.mockResolvedValue(JSON.stringify(report));
    await expect(verifyLessonEvidence(input, draft)).resolves.toBeUndefined();
    const prompt = JSON.parse(runCodexAppServerTurn.mock.lastCall?.[0].input[0].text);
    const images = prompt.evidence.filter(
      (entry: { kind: string }) => entry.kind === 'image-context'
    );
    expect(images).toHaveLength(1);
    expect(JSON.parse(images[0].units[0].text)).toEqual({
      resourceId: 'used',
      caption: 'P sends to Q.',
      pageNumber: 4,
      textCurrent: 'Message from P to Q.',
      visibleLabel: 'Figure 1',
    });
    report.blocks[0].assessments[0].evidence[0].materialId = 'image:unused';
    runCodexAppServerTurn.mockResolvedValue(JSON.stringify(report));
    await expect(verifyLessonEvidence(input, draft)).rejects.toMatchObject({
      code: 'lesson_factual_review_invalid',
    });
  });

  test('checks imported unordered and nested transcript intervals without changing source order', async () => {
    const input = generationInput();
    input.researchContext = JSON.stringify(evidenceResearch);
    input.evidencePacket = resolveLessonEvidence(
      buildLessonEvidenceMaterials(input),
      evidenceSelection
    );
    const passage = input.evidencePacket.passages.find(entry => entry.materialId === 'source-2');
    if (!passage) throw new Error('Missing retained video.');
    passage.units.reverse();
    const preserved = structuredClone(passage.units);
    runCodexAppServerTurn.mockResolvedValue(JSON.stringify(factualReport(true)));
    await expect(verifyLessonEvidence(input, evidenceLesson)).resolves.toBeUndefined();
    expect(passage.units).toEqual(preserved);
    passage.units[1].endSeconds = passage.units[0].endSeconds;
    const start = passage.units[0].startSeconds;
    if (start === undefined) throw new Error('Missing transcript timestamp.');
    passage.units[0].endSeconds = start + 1;
    await expect(verifyLessonEvidence(input, evidenceLesson)).resolves.toBeUndefined();
    expect(preserved[0].startSeconds).toBe(passage.units[0].startSeconds);
  });

  test('passes invalid factual-report feedback to the next factual request', async () => {
    const input = generationInput();
    input.researchContext = JSON.stringify(evidenceResearch);
    input.evidencePacket = resolveLessonEvidence(
      buildLessonEvidenceMaterials(input),
      evidenceSelection
    );
    runCodexAppServerTurn.mockResolvedValueOnce(JSON.stringify({ blocks: [] }));
    const failure = await verifyLessonEvidence(input, evidenceLesson).catch(error => error);
    expect(failure.code).toBe('lesson_factual_review_invalid');
    runCodexAppServerTurn.mockResolvedValueOnce(JSON.stringify(factualReport(true)));
    await verifyLessonEvidence({ ...input, retryFeedback: failure.feedback }, evidenceLesson);
    const request = runCodexAppServerTurn.mock.calls.at(-1)?.[0];
    expect(request.reasoningEffort).toBe('medium');
    expect(JSON.parse(request.input[0].text).retryFeedback).toBe(failure.feedback);
  });
  test('persists a safe factual-review rejection path without model content', async () => {
    const input = generationInput();
    input.researchContext = JSON.stringify(evidenceResearch);
    input.evidencePacket = resolveLessonEvidence(
      buildLessonEvidenceMaterials(input),
      evidenceSelection
    );
    const report = structuredClone(factualReport(true));
    report.blocks[0].assessments[0].claim = 'private lesson content';
    report.blocks[0].assessments[0].evidence[0].materialId = 'private-source-id';
    runCodexAppServerTurn.mockResolvedValueOnce(JSON.stringify(report));
    const failure = await verifyLessonEvidence(input, evidenceLesson).catch(error => error);
    expect(toWorkflowErrorDiagnostic(failure)).toMatchObject({
      code: 'lesson_factual_review_invalid',
      originalMessage: expect.stringContaining(
        'blocks[0].assessments[0].evidence[0]: outside_retained_evidence'
      ),
    });
    expect(failure.message).not.toContain('private lesson content');
    expect(failure.message).not.toContain('private-source-id');
  });

  test('retains every bounded source unit without calling a selector model', async () => {
    const input = generationInput();
    input.researchContext = JSON.stringify(evidenceResearch);
    const packet = await selectLessonEvidence(input);
    expect(packet.passages.flatMap(passage => passage.units)).toHaveLength(
      buildLessonEvidenceMaterials(input).reduce(
        (count, material) => count + material.units.length,
        0
      )
    );
    expect(runCodexAppServerTurn).not.toHaveBeenCalled();
  });
  test('returns actionable feedback for an invalid material reference', () => {
    const input = generationInput();
    const invalid = structuredClone(evidenceSelection);
    invalid.materials[0].materialId = 'missing-material';
    let failure: unknown;
    try {
      resolveLessonEvidence(buildLessonEvidenceMaterials(input), invalid);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: 'lesson_evidence_selection_invalid',
      feedback: expect.stringContaining('missing-material'),
    });
  });
  test('supports clips and citations across adjacent selections while rejecting omitted units', async () => {
    const input = generationInput();
    input.researchContext = JSON.stringify(evidenceResearch);
    const splitSelection = structuredClone(evidenceSelection);
    const video = splitSelection.materials.find(material => material.materialId === 'source-2');
    if (!video) throw new Error('Missing video fixture.');
    video.passages = [
      { firstUnit: 1, lastUnit: 1, claims: ['Catena causale.'] },
      { firstUnit: 2, lastUnit: 3, claims: ['Concorrenza e ritardo.'] },
    ];
    const selected = structuredClone(splitSelection);
    input.evidencePacket = resolveLessonEvidence(
      buildLessonEvidenceMaterials(input),
      splitSelection
    );
    expect(input.evidencePacket.selection).toEqual(selected);
    expect(
      input.evidencePacket.passages.find(passage => passage.materialId === 'source-2')
    ).toMatchObject({ firstUnit: 1, lastUnit: 3 });
    runCodexAppServerTurn.mockResolvedValue(JSON.stringify(factualReport(true)));
    await expect(verifyLessonEvidence(input, evidenceLesson)).resolves.toBeUndefined();
    video.passages[1].firstUnit = 3;
    input.evidencePacket = resolveLessonEvidence(
      buildLessonEvidenceMaterials(input),
      splitSelection
    );
    await expect(verifyLessonEvidence(input, evidenceLesson)).rejects.toMatchObject({
      code: 'lesson_clip_evidence_missing',
    });
  });
  test('accepts grounded distractor explanations but rejects a contradicted answer key', async () => {
    const input = generationInput();
    input.researchContext = JSON.stringify(evidenceResearch);
    input.evidencePacket = resolveLessonEvidence(
      buildLessonEvidenceMaterials(input),
      evidenceSelection
    );
    runCodexAppServerTurn.mockImplementation(async request => {
      const { draft } = JSON.parse(request.input[0].text);
      const quiz = draft.contentBlocks[3].quiz;
      const report = factualReport(true);
      const quizAssessment = report.blocks[3]?.assessments[0];
      if (!quizAssessment) throw new Error('Missing quiz assessment fixture.');
      quizAssessment.claim =
        'La risposta marcata e la spiegazione distinguono le alternative errate usando la condizione scalare.';
      quizAssessment.status = quiz.correctIndex === 0 ? 'supported' : 'contradicted';
      return JSON.stringify(report);
    });
    await expect(verifyLessonEvidence(input, evidenceLesson)).resolves.toBeUndefined();
    const wrongKey = structuredClone(evidenceLesson);
    const quizBlock = wrongKey.contentBlocks[3];
    if (quizBlock?.type !== 'inline-quiz') throw new Error('Missing quiz fixture.');
    quizBlock.quiz.correctIndex = 1;
    await expect(verifyLessonEvidence(input, wrongKey)).rejects.toMatchObject({
      code: 'lesson_factual_support_failed',
    });
  });
  test('accepts factual citations inside retained passages and rejects reversed or outside ranges', async () => {
    const input = generationInput();
    input.researchContext = JSON.stringify(evidenceResearch);
    input.evidencePacket = resolveLessonEvidence(
      buildLessonEvidenceMaterials(input),
      evidenceSelection
    );
    const report = factualReport(true);
    for (const block of report.blocks)
      for (const assessment of block.assessments)
        assessment.evidence = assessment.evidence.map(citation => ({
          ...citation,
          firstUnit: citation.lastUnit,
        }));
    runCodexAppServerTurn.mockResolvedValue(JSON.stringify(report));
    await expect(verifyLessonEvidence(input, evidenceLesson)).resolves.toBeUndefined();
    const citation = report.blocks[0]?.assessments[0]?.evidence[0];
    if (!citation) throw new Error('Missing factual citation fixture.');
    citation.firstUnit = citation.lastUnit + 1;
    runCodexAppServerTurn.mockResolvedValue(JSON.stringify(report));
    await expect(verifyLessonEvidence(input, evidenceLesson)).rejects.toMatchObject({
      code: 'lesson_factual_review_invalid',
      message: expect.stringContaining('blocks[0].assessments[0].evidence[0]: reversed_range'),
    });
    citation.lastUnit = citation.firstUnit;
    runCodexAppServerTurn.mockResolvedValue(JSON.stringify(report));
    await expect(verifyLessonEvidence(input, evidenceLesson)).rejects.toMatchObject({
      code: 'lesson_factual_review_invalid',
    });
  });
  test.each([
    false,
    true,
  ])('measures complete prompt payloads with reused dossier=%s', async reuseDossier => {
    mockModels();
    const input = generationInput();
    input.researchContext = JSON.stringify({
      ...evidenceResearch,
      ...(reuseDossier ? { sources: input.sources } : {}),
    });
    const beforeDraft = await generateLessonContent(input);
    await reviewLessonContentDraftStrict({ draft: beforeDraft, generationInput: input });
    const before = runCodexAppServerTurn.mock.calls.map(([request]) => request);
    runCodexAppServerTurn.mockClear();
    input.evidencePacket = await selectLessonEvidence(input);
    const afterDraft = await generateLessonContent(input);
    await reviewLessonContentDraftStrict({ draft: afterDraft, generationInput: input });
    const after = runCodexAppServerTurn.mock.calls.map(([request]) => request);
    const fullCharacters = buildLessonEvidenceMaterials(input)
      .flatMap(material => material.units)
      .reduce((total, unit) => total + unit.text.length, 0);
    const retainedCharacters = input.evidencePacket.passages
      .flatMap(passage => passage.units)
      .reduce((total, unit) => total + unit.text.length, 0);
    expect(retainedCharacters).toBe(fullCharacters);
    expect(afterDraft).toEqual(beforeDraft);
    const directory = process.env.LESSON_EVIDENCE_MEASUREMENTS_DIR;
    if (directory) {
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, `${reuseDossier ? 'reused' : 'fresh'}-dossier.json`),
        JSON.stringify(
          {
            model: input.config.codexLessonModel,
            fullCharacters,
            retainedCharacters,
            before: before.map((request, index) => ({
              stage: ['drafting', 'combined-review'][index],
              request,
            })),
            after: after.map((request, index) => ({
              stage: ['drafting', 'pedagogical-review', 'factual-review'][index],
              request,
            })),
            selection: input.evidencePacket.selection,
            materials: buildLessonEvidenceMaterials(input),
          },
          null,
          2
        )
      );
    }
  });
  test('replays production stages through a durable result with complete archived evidence', async () => {
    mockModels();
    const input = generationInput();
    const store = new InMemoryProjectStore();
    const timestamp = '2026-09-12T18:00:00.000Z';
    const sourceFile = {
      name: 'Appunti del corso',
      mimeType: 'text/plain',
      data: Buffer.from(evidencePrimaryContext).toString('base64'),
      sourceId: 'course-notes',
    };
    await store.saveProject('user-1', {
      id: 'project-1',
      version: '4.1',
      createdAt: timestamp,
      updatedAt: timestamp,
      lastOpenedAt: timestamp,
      sourceKind: 'document',
      source: {
        kind: 'document',
        file: sourceFile,
        sources: [
          {
            id: 'course-notes',
            name: 'Appunti del corso',
            hash: 'a'.repeat(64),
            kind: 'text',
            outline: [],
            outlineOrigin: 'none',
            position: 0,
            status: 'ready',
            file: sourceFile,
          },
        ],
      },
      userProfile: { language: 'Italiano' },
      learningPlan: {
        title: 'Sistemi distribuiti',
        modules: [
          {
            id: 'module-1',
            title: 'Eventi',
            children: [
              {
                id: 'causality',
                kind: 'lesson',
                type: 'core',
                title: input.sectionTitle,
                description: input.description,
              },
            ],
          },
        ],
      },
    });
    const config = {
      maxAttempts: 3,
      timeoutMs: 90_000,
      models: input.config,
      visual: resolveLessonVisualModelConfig(input.config),
    };
    const context = <Input>(state: Input) => ({
      input: state,
      config,
      attemptNumber: 1,
      execution: { runId: 'evidence-run', nodeInstanceId: 'evidence-node' },
      idempotencyKey: 'evidence-key',
      retryFeedback: '',
      signal: input.signal,
    });
    const services = createLessonGenerationStageServices({
      generateAids: vi.fn(async () => []),
      generateContent: generateLessonContent,
      generateResearch: generateResearchSummary,
      selectEvidence: selectLessonEvidence,
      reviewContent: reviewLessonContentDraftStrict,
      loadProject: store.loadProject.bind(store),
      loadProjectWithRevision: store.loadProjectWithRevision.bind(store),
      store,
      resolveSourceMaterials: vi.fn(async () => ({
        sourceContext: evidencePrimaryContext,
        existingSources: [],
        existingDossier: null,
      })),
      selectCoverage: vi.fn(async () => ({ needsResearch: false, missingTopics: [] })),
      planYouTube: vi.fn(async () => ({
        specificQuery: 'precedenza causale',
        fallbackQuery: 'orologi logici',
        focusConcept: 'catena di messaggi',
      })),
      researchYouTube: vi.fn(async () => ({
        context: '',
        discoveredVideoCount: 4,
        rationale: 'Controlled retrieved lectures.',
        videoCandidates: evidenceSources.slice(1).map(source => ({
          title: source.title,
          url: source.url ?? '',
          segments: source.youtubeTranscript?.segments ?? [],
        })),
      })),
    });
    const prepared = await services.prepareLesson(
      context({
        userId: 'user-1',
        projectId: 'project-1',
        sectionId: 'causality',
        forceRegenerate: false,
      })
    );
    if (prepared.kind !== 'generate') throw new Error('Expected a new lesson.');
    const covered = await services.assessSourceCoverage(context(prepared.state));
    const staged = LessonSourcesStateSchema.parse({
      ...covered,
      stage: 'sources',
      documentAssetOwners: [],
      pdfImages: [],
    });
    const planned = await services.planYouTubeResearch(context(staged));
    const retrieved = await services.researchSpecificYouTube(context(planned));
    const finalized = await services.finalizeYouTubeResearch(context(retrieved));
    const researched = LessonResearchStateSchema.parse(
      await services.selectLessonEvidence(
        context(await services.researchLesson({ ...context(finalized), selectEvidence: true }))
      )
    );
    const drafted = LessonDraftStateSchema.parse(await services.draftLesson(context(researched)));
    const reviewed = LessonReviewedStateSchema.parse(await services.reviewLesson(context(drafted)));
    const aided = await services.generateLearningAids(context(reviewed));
    const normalized = await createLessonNormalizationStage({ now: () => timestamp })(
      context({ lesson: aided, stage: 'visual-results' as const, visualResults: [] })
    );
    const persisted = await createLessonPersistenceStage({
      loadProject: store.loadProject.bind(store),
      now: () => timestamp,
    })(context(normalized));
    const result = LessonGenerationWorkflowResultSchema.parse(persisted.result);
    expect(result.researchDossier?.sources).toEqual(researched.lessonSources);
    expect(result.researchDossier?.evidencePacketJson).toBe(researched.evidencePacketJson);
    const archive = JSON.parse(result.researchDossier?.evidencePacketJson ?? '{}');
    expect(
      archive.materials
        .find((material: { materialId: string }) => material.materialId === 'source-4')
        .units.map((unit: { text: string }) => unit.text)
    ).toEqual(evidenceSources[4]?.youtubeTranscript?.segments.map(segment => segment.text));
    expect(result.contentBlocks).toEqual(evidenceLesson.contentBlocks);
  });
  test('research, selection, drafting, pedagogical review and final factual review preserve support and canonical sources', async () => {
    mockModels();
    const input = generationInput();
    const originals = structuredClone(input.sources);
    const research = await generateResearchSummary(input);
    input.researchContext = JSON.stringify({ ...research, sources: originals });
    input.evidencePacket = await selectLessonEvidence(input);
    const draft = await generateLessonContent(input);
    const verified = await reviewLessonContentDraftStrict({ draft, generationInput: input });
    expect(verified).toEqual(evidenceLesson);
    expect(runCodexAppServerTurn).toHaveBeenCalledTimes(4);
    for (const [request] of runCodexAppServerTurn.mock.calls)
      expect(request.model).toBe('gpt-5.6-luna');
    const writerPrompt = runCodexAppServerTurn.mock.calls[1]?.[0].input[0].text;
    const pedagogicalPrompt = runCodexAppServerTurn.mock.calls[2]?.[0].input[0].text;
    const factualInput = JSON.parse(runCodexAppServerTurn.mock.calls[3]?.[0].input[0].text);
    const originalDemo = originals[2]?.youtubeTranscript?.segments.slice(1, 4);
    expect(
      factualInput.evidence
        .find((passage: { materialId: string }) => passage.materialId === 'source-2')
        .units.map(({ unitIndex: _unitIndex, ...unit }: { unitIndex: number }) => unit)
    ).toEqual(originals[2]?.youtubeTranscript?.segments);
    expect(factualInput.draft).toEqual({
      ...verified,
      contentBlocks: verified.contentBlocks.map(block => ({
        ...block,
        blockId: expect.any(String),
      })),
    });
    expect(writerPrompt).toContain(originals[4]?.youtubeTranscript?.segments[0]?.text);
    expect(pedagogicalPrompt).not.toContain(originalDemo?.[0]?.text);
    expect(input.sources).toEqual(originals);
    const dossier = buildResearchDossier({
      contentBlocks: verified.contentBlocks,
      existingDossier: null,
      lessonSources: input.sources,
      researchSummary: research,
      sectionId: 'causality',
      sectionTitle: input.sectionTitle,
      youtubeOutcome: null,
    });
    expect(dossier.sources).toEqual(originals);
    expect(input.evidencePacket.passages.map(passage => passage.sourceIndex)).toEqual(
      buildLessonEvidenceMaterials(input)
        .filter(material => material.units.length)
        .map(material => material.sourceIndex)
    );
  });

  test('rejects declared evidence loss on the final lesson instead of publishing a weaker factual result', async () => {
    mockModels();
    const input = generationInput();
    input.researchContext = JSON.stringify(evidenceResearch);
    const missingQualification = structuredClone(evidenceSelection);
    const primarySelection = missingQualification.materials.find(
      material => material.materialId === 'primary'
    );
    if (!primarySelection?.passages[0]) throw new Error('Missing primary selection fixture.');
    primarySelection.passages[0].lastUnit = 2;
    for (const material of missingQualification.materials) {
      for (const overlap of material.overlaps) overlap.retainedLastUnit = 2;
    }
    input.evidencePacket = resolveLessonEvidence(
      buildLessonEvidenceMaterials(input),
      missingQualification
    );
    await expect(
      reviewLessonContentDraftStrict({ draft: evidenceLesson, generationInput: input })
    ).rejects.toMatchObject({ code: 'lesson_factual_support_failed' });
    const factualInput = JSON.parse(runCodexAppServerTurn.mock.calls[1]?.[0].input[0].text);
    expect(factualInput.draft).toEqual({
      ...evidenceLesson,
      contentBlocks: evidenceLesson.contentBlocks.map(block => ({
        ...block,
        blockId: expect.any(String),
      })),
    });
  });
});
