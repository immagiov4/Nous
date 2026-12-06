import { AlgorithmStudioSchema, algorithmStudioTitle } from '@shared/lessonStudios/algorithm';
import {
  checkAlgorithmGeometry,
  loadMusicStaff,
  needsMusicStaff,
} from '@shared/lessonStudios/algorithmLayout';
import { arrayCopy } from '@shared/lessonStudios/array-algorithm.copy.it';
import { ArraySpecSchema } from '@shared/lessonStudios/arrayAlgorithm';
import { readerStudioViewports } from '@shared/lessonStudios/chartDimensions';
import { functionPlotModelGuide, functionPlotTitle } from '@shared/lessonStudios/functionPlot';
import {
  GeometrySelectionSchema,
  PrePrimGeometrySelectionSchema,
} from '@shared/lessonStudios/geometry';
import { graphModelGuide } from '@shared/lessonStudios/graph';
import type { GraphSpec } from '@shared/lessonStudios/graphSpec';
import { HEAP_MAX_BEATS, HeapSpecSchema } from '@shared/lessonStudios/heap';
import type { StudioCheck } from '@shared/lessonStudios/layoutValidation';
import { musicModelGuide } from '@shared/lessonStudios/musicSpec';
import { planeModelGuide } from '@shared/lessonStudios/plane';
import { space3dModelGuide } from '@shared/lessonStudios/space3dSpec';
import { namesLabel } from '@shared/lessonStudios/studioBeatSync';
import { trajectoriesModelGuide } from '@shared/lessonStudios/trajectories';
import {
  type AlgorithmLessonScene,
  findLessonSceneProblems,
  type GeometryLessonScene,
  type LessonSceneType,
  type StudioLessonScene,
} from '@shared/playback/lessonScene';
import { type StudioNarrationCue, studioCueOffset } from '@shared/playback/lessonSceneAnimation';
import * as z from 'zod';
import { toWorkflowErrorDiagnostic } from '../../workflows/diagnostics/workflowErrorDiagnostics.js';
import {
  ALGORITHM_EXTRACTION_RULE,
  AlgorithmExtractionSchema,
  engineGeometryGuide,
  engineGeometryGuides,
  extractedPlaneMechanism,
  geometryExtractionSchemas,
  isEngineStudio,
  isGroundedQuadraticScale,
  StudioExampleSchema,
} from './studioBeatPlanning.js';
import {
  finalStatedCompoundYears,
  hasNonannualCompounding,
  hasQuantifiedDemandShift,
  hasStatedArrayInput,
  hasStatedGraphOperands,
  hasStatedPerspectiveDimensions,
  hasStatedPlaneInputs,
  hasStatedScaleOperands,
  hasStatedStudioSearchTarget,
  heapOperationFromNarration,
  isAffirmativeStudioCitation,
  isCompleteOperandSpan,
  matchesCitedStudioText,
  matchesQuadraticScaleFormula,
  matchesSectionStudioOperands,
  matchesSectionStudioSearchTarget,
  matchesStatedDemandIncrease,
  matchesStatedGraphAlgorithm,
  matchesStatedGraphEndpoint,
  matchesStatedGraphLink,
  matchesStatedPlaneOperand,
  matchesStatedScaleValue,
  matchesStatedSecantSteps,
  matchesStatedStudioOperands,
  matchesStatedStudioSearchTarget,
  musicEvidenceConflict,
  musicOperandChecks,
  planeLayerOperands,
  polynomialCoefficients,
  type StudioOperandSyntax,
  sectionOperandSpan,
  statedKruskalEdgeOrder,
  statedMarketCoefficients,
  statedPlaneOperands,
  statedScaleValues,
  statedSecantSteps,
  statedStudioOperandLists,
  studioOperandSyntax,
  undirectedQualification,
} from './studioOperandGrounding.js';
import type { PlaneMechanism } from './studioPlaneBeatPlan.js';

const MIN_PHRASE_WORDS = 4;
const MAX_PHRASE_WORDS = 14;
const holdLabel = z.string().min(1).regex(/\S/u);
const beatId = z.strictObject({
  at: z.number().int().positive(),
  event: z.string(),
  hold: holdLabel.optional(),
});
const operandCitation = z.object({
  operandsAt: z.number().int().positive().optional(),
  operandSources: z
    .array(
      z.strictObject({
        field: z.string().min(1),
        quote: z.string().min(1),
      })
    )
    .optional(),
});
const draftBase = { type: z.literal('algorithm'), ...operandCitation.shape };
const arrayDraft = z.strictObject({
  ...draftBase,
  studio: z.literal('array-algorithm'),
  spec: z.strictObject({
    ...ArraySpecSchema.shape,
    callouts: z.array(beatId),
  }),
});
const heapDraft = z.strictObject({
  ...draftBase,
  studio: z.literal('heap'),
  spec: z.strictObject({
    ...HeapSpecSchema.shape,
    operation: HeapSpecSchema.shape.operation.unwrap(),
    beats: z.array(beatId).max(HEAP_MAX_BEATS),
  }),
});

const StudioSelectionDraftSchema = z.discriminatedUnion('studio', [arrayDraft, heapDraft]);
const GeometrySelectionDraftSchema = z.strictObject({
  type: z.literal('geometry'),
  ...operandCitation.shape,
  geometryStudio: GeometrySelectionSchema,
  holds: z.array(z.strictObject({ at: z.number().int().positive(), label: holdLabel })).optional(),
});

type GeometrySelectionId = z.infer<typeof GeometrySelectionSchema>['id'];

const studioFallbackKinds: Readonly<Record<string, LessonSceneType>> = {
  'array-algorithm': 'beforeafter',
  heap: 'beforeafter',
  graph: 'flowchart',
  'function-plot': 'beforeafter',
  plane: 'concepts',
  music: 'concepts',
  'space-3d': 'concepts',
  trajectories: 'timeline',
  'image-annotate': 'concepts',
};

export const studioFallback = (id: string | undefined) =>
  id && Object.hasOwn(studioFallbackKinds, id) ? studioFallbackKinds[id] : undefined;

export const STUDIO_SOURCE_RULE =
  'For evidence from LESSON TEXT, add operandSources entries {field,quote} using one unique verbatim span per field.';

export const STUDIO_OPERAND_RULE = `Require the complete operand list in spec order, in digits using the lesson language's separators or exact English or Italian number words in lessons in those languages. Cite the initial list with operandsAt (a numbered phrase ID), or use an existing beat citation. Cite each change at its own beat. ${STUDIO_SOURCE_RULE} Use the complete field path, e.g. spec.input, geometryStudio.spec.edges.weight, geometryStudio.spec.keyframes.0.params, geometryStudio.spec.parameters, geometryStudio.spec.layers.0, or geometryStudio.spec.beats.0.set. Cite whole lists, rows or equations. Missing, inferred, or reordered values require the catalog.`;

export const TRACE_SELECTION_RULE =
  'Prefer a trace studio when the numbered passage explains a mechanism that benefits from visible changes. Definitions use the catalog. Use the whole passage only if the studio can explain it.';

export const STUDIO_BEAT_SYNC_RULE =
  'Plan each narrated step before writing its beat. At the first numbered phrase that names a drawable element or action, introduce it on stage with the engine controls. Keep later elements hidden until they are named. If the phrase explains an existing element without changing the mechanism, use a hold with the exact visible label from the current numbered phrase. A hold highlights that label for the phrase. Use the catalog if the engine cannot illustrate the narrated changes.';

const algorithmGuides = {
  'array-algorithm':
    'Use studio array-algorithm for bubble, insertion (adjacent swaps), selection, or binary-search. Supply 1–10 input numbers. Use the catalog if the cited list states a result. Binary search requires ascending input and an explicitly stated numeric target in a cited phrase. Callout events: compare#N, swap#N, pass-end#N, no-swap-pass, found, not-found, done.',
  heap: 'Use studio heap with operation build for max-heap construction or sort for heapsort. Both operations support start, sift#N and heapified. Only sort supports extract#N and done.',
};

const geometryGuides = {
  graph: `Ground graph weights in edge order. Give every Dijkstra edge an explicit weight.\n${graphModelGuide}`,
  'function-plot': `Ground function parameters in keyframe order (m,b; a,b,c; amplitude,frequency,phase; or base,scale). Axis ranges frame the drawing.\n${functionPlotModelGuide}`,
  plane: `Ground plane layer operands and parameter values. Axis ranges frame the drawing.\n${planeModelGuide}`,
  trajectories: trajectoriesModelGuide,
  'space-3d': space3dModelGuide,
  music: musicModelGuide,
} satisfies Record<GeometrySelectionId, string>;

export function algorithmSelection(allowed: (id: string) => boolean, planBeats: boolean) {
  const options = StudioSelectionDraftSchema.options.filter(option =>
    allowed(option.shape.studio.value)
  );
  if (!options.length) return undefined;
  const ids = options.map(option => option.shape.studio.value);
  const authored = ids.filter(id => !planBeats || !isEngineStudio(id));
  const engine = authored.length < ids.length;
  return {
    ids,
    schema: z.union(
      options.map(option =>
        engine && option.shape.studio.value === 'array-algorithm'
          ? AlgorithmExtractionSchema
          : option
      )
    ),
    hasAuthored: authored.length > 0,
    hasEngine: engine,
    guide: [
      ...(authored.length
        ? [
            'Use type algorithm. N is 1-based. Each beat has a strictly increasing integer at identifying a phrase ID. Name only events the trace computes. Omit narration and visible labels.',
            'For algorithm use hold on the beat.',
            ...authored.map(id => algorithmGuides[id]),
          ]
        : []),
      ...(engine ? [ALGORITHM_EXTRACTION_RULE] : []),
    ].join('\n'),
  };
}

export function geometrySelection(
  allowed: (id: GeometrySelectionId) => boolean,
  planBeats: boolean,
  expanded = true
) {
  const modelSchema = expanded ? GeometrySelectionSchema : PrePrimGeometrySelectionSchema;
  const options = modelSchema.options.filter(option => allowed(option.shape.id.value));
  if (!options.length) return undefined;
  const ids = options.map(option => option.shape.id.value);
  const authored = options.filter(option => {
    const id = option.shape.id.value;
    return !planBeats || !isEngineStudio(id) || id === 'plane';
  });
  const engineIds = new Set<string>(ids.filter(id => planBeats && isEngineStudio(id)));
  const schemas = geometryExtractionSchemas(id => engineIds.has(id), expanded);
  if (authored.length)
    schemas.push(GeometrySelectionDraftSchema.extend({ geometryStudio: z.union(authored) }));
  return {
    ids,
    schema: schemas.length === 1 ? schemas[0] : z.union(schemas),
    hasAuthored: authored.length > 0,
    hasEngine: engineIds.size > 0,
    guide: [
      ...(authored.length
        ? [
            'Use type geometry with geometryStudio {id,spec}. Use b1, b2 and so on for numbered phrases in strictly increasing order. Omit anchor. Labels must come from the explanation.',
            'For geometry use the top-level holds array [{at: number, label: string}] referencing only geometry beat phrase IDs.',
            ...authored.map(option => geometryGuides[option.shape.id.value]),
          ]
        : []),
      ...Array.from(engineIds)
        .filter(id => id in engineGeometryGuides)
        .map(id => engineGeometryGuide(id as keyof typeof engineGeometryGuides, expanded)),
    ].join('\n'),
  };
}

function breakPriority(word: string, gap: string) {
  if (gap.includes('\n') || /[.!?][”"»')\]]*$/u.test(word)) return 2;
  if (/[,;:–—][”"»')\]]*$/u.test(word)) return 1;
  return 0;
}

function preferredPhraseCut(
  narration: string,
  words: readonly RegExpExecArray[],
  start: number,
  maxCut: number,
  canCutAt: (cut: number) => boolean
): number {
  let cut = maxCut;
  let best = 0;
  const latestBreak = Math.min(maxCut, words.length - MIN_PHRASE_WORDS);
  for (let end = start + MIN_PHRASE_WORDS; end <= latestBreak; end++) {
    if (!canCutAt(end)) continue;
    const last = words[end - 1];
    const score = breakPriority(
      last[0],
      narration.slice(last.index + last[0].length, words[end].index)
    );
    if (score > best) {
      cut = end;
      best = score;
    }
  }
  return cut;
}

/** Segment the authored narration for phrase IDs without cutting through operand lists. */
export function segmentStudioPhrases(narration: string, language?: string): string[] {
  const words = [...narration.matchAll(/\S+/gu)];
  if (words.length < MIN_PHRASE_WORDS) return [];
  const lists = statedStudioOperandLists(narration, studioOperandSyntax(language));
  const canCutAt = (cut: number) => {
    const word = words[cut - 1];
    const offset = word.index + word[0].length;
    return !lists.some(list => list.index < offset && offset < list.end);
  };
  const phrases: string[] = [];
  for (let start = 0; start < words.length; ) {
    let cut = Math.min(start + MAX_PHRASE_WORDS, words.length);
    if (words.length - cut < MIN_PHRASE_WORDS && cut < words.length)
      cut = words.length - MIN_PHRASE_WORDS;
    cut = preferredPhraseCut(narration, words, start, cut, canCutAt);
    while (cut < words.length && !canCutAt(cut)) cut++;
    if (words.length - cut < MIN_PHRASE_WORDS) cut = words.length;
    const last = words[cut - 1];
    phrases.push(narration.slice(words[start].index, last.index + last[0].length));
    start = cut;
  }
  return phrases;
}

export function studioCueAtOffset(
  narration: string,
  anchor: string,
  start: number
): StudioNarrationCue {
  let first = narration.indexOf(anchor);
  if (first === start && !narration.includes(anchor, start + 1)) return { anchor };
  let occurrence = 0;
  while (first < start) {
    first = narration.indexOf(anchor, first + 1);
    occurrence++;
  }
  return { anchor, occurrence };
}

export function addressStudioPhrases(narration: string, phrases: readonly string[]) {
  let end = 0;
  return phrases.map((anchor): StudioNarrationCue | undefined => {
    const start = narration.indexOf(anchor, end);
    if (start < 0) return undefined;
    end = start + anchor.length;
    return studioCueAtOffset(narration, anchor, start);
  });
}

function resolveStudioAnchors(
  ids: number[],
  narration: string,
  phrases: readonly string[],
  holds?: ReadonlyMap<number, string>
) {
  const addresses = addressStudioPhrases(narration, phrases);
  let previous = 0;
  const cues: StudioNarrationCue[] = [];
  for (const id of ids) {
    const cue = addresses[id - 1];
    if (id <= previous || cue === undefined) return undefined;
    const hold = holds?.get(id);
    cues.push(hold === undefined ? cue : { ...cue, hold });
    previous = id;
  }
  return cues;
}

export function decodeStudioDraft(
  value: unknown,
  narration: string,
  phrases: readonly string[]
): AlgorithmLessonScene | undefined {
  const draft = StudioSelectionDraftSchema.safeParse(value);
  if (!draft.success) return undefined;
  const { data } = draft;
  const beats = data.studio === 'heap' ? data.spec.beats : data.spec.callouts;
  const studioCues = resolveStudioAnchors(
    beats.map(({ at }) => at),
    narration,
    phrases,
    new Map(beats.flatMap(({ at, hold }) => (hold === undefined ? [] : [[at, hold]])))
  );
  if (!studioCues) return undefined;
  const events = beats.map(({ event }) => ({ event }));
  const studio = AlgorithmStudioSchema.safeParse({
    id: data.studio,
    spec:
      data.studio === 'heap' ? { ...data.spec, beats: events } : { ...data.spec, callouts: events },
  });
  if (!studio.success) return undefined;
  const scene = {
    type: 'algorithm' as const,
    title: algorithmStudioTitle(studio.data),
    body: '',
    groups: [],
    items: [],
    note: '',
    quote: '',
    autoplay: true,
    narration,
    studio: studio.data,
    studioCues,
  };
  return findLessonSceneProblems(scene, undefined, narration).length ? undefined : scene;
}

export function decodeGeometryStudioDraft(
  value: unknown,
  narration: string,
  phrases: readonly string[]
): GeometryLessonScene | undefined {
  const parsed = GeometrySelectionDraftSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const { geometryStudio, holds = [] } = parsed.data;
  const beats =
    geometryStudio.id === 'function-plot'
      ? geometryStudio.spec.keyframes
      : geometryStudio.spec.beats;
  const holdsByPhrase = new Map(holds.map(({ at, label }) => [at, label]));
  const beatIds = beats.map(({ at }) => Number(at?.slice(1)));
  if (holdsByPhrase.size !== holds.length || holds.some(({ at }) => !beatIds.includes(at)))
    return undefined;
  const studioCues = resolveStudioAnchors(beatIds, narration, phrases, holdsByPhrase);
  if (!studioCues) return undefined;
  const scene = {
    type: 'geometry' as const,
    title:
      geometryStudio.id === 'function-plot'
        ? functionPlotTitle(geometryStudio.spec)
        : geometryStudio.spec.title,
    body: '',
    groups: [],
    items: [],
    note: '',
    quote: '',
    autoplay: true,
    narration,
    geometryStudio,
    studioCues,
  };
  return findLessonSceneProblems(scene, undefined, narration).length ? undefined : scene;
}

type OperandEvidence = {
  field: string;
  source: 'section' | 'narration';
  start: number;
  end: number;
};

type OperandCheck = {
  readonly field: string;
  readonly cues: readonly StudioNarrationCue[];
} & (
  | {
      readonly values: readonly number[];
      readonly initial?: boolean;
      readonly target?: boolean;
      readonly formula?: 'coefficients' | 'literals';
      readonly labels?: readonly string[];
      readonly conflictingLabels?: readonly string[];
      readonly link?: { from: string; to: string; directed: boolean; weight?: number };
      readonly affirmativeQualification?: RegExp;
      readonly requireAffirmativeSentence?: boolean;
      readonly endpoint?: { role: 'node' | 'start' | 'target'; label: string };
      readonly scale?: 'formula' | 'assignment';
    }
  | { readonly matchesText: (text: string) => boolean; readonly sectionOnly?: boolean }
);
type CheckOperands = (check: OperandCheck) => boolean;

function matchesNarrationOperand(
  check: OperandCheck,
  narration: string,
  cue: StudioNarrationCue,
  start: number,
  syntax: StudioOperandSyntax
) {
  if ('matchesText' in check)
    return matchesCitedStudioText(check.matchesText, narration, {
      start,
      end: start + cue.anchor.length,
    });
  return check.target
    ? matchesStatedStudioSearchTarget(check.values[0], cue.anchor, syntax)
    : matchesStatedStudioOperands(check.values, cue.anchor, check.initial, {
        text: narration,
        start,
        syntax,
      });
}

function narrationOperandEvidence(
  check: OperandCheck,
  { narration, syntax }: OperandSource
): OperandEvidence | undefined {
  const { field, cues } = check;
  if (
    'values' in check &&
    check.target &&
    !matchesStatedStudioSearchTarget(check.values[0], narration, syntax)
  )
    return undefined;
  for (const cue of cues) {
    const start = studioCueOffset(narration, cue);
    if (start < 0) continue;
    if (!matchesNarrationOperand(check, narration, cue, start, syntax)) continue;
    const end = start + cue.anchor.length;
    if (isCompleteOperandSpan(narration, start, end, syntax))
      return { field, source: 'narration', start, end };
  }
  return undefined;
}

type OperandSource = {
  narration: string;
  section: string;
  syntax: StudioOperandSyntax;
  quotes: readonly { field: string; quote: string }[];
  requireCitations: boolean;
};

function findOperandEvidence(
  check: OperandCheck,
  source: OperandSource
): OperandEvidence | undefined {
  const { field } = check;
  const quotes = source.quotes.filter(citation => citation.field === field);
  if (!quotes.length)
    return source.requireCitations ? undefined : narrationOperandEvidence(check, source);
  if (quotes.length !== 1) return undefined;
  const { quote } = quotes[0];
  if ('matchesText' in check) return textOperandEvidence(check, source, quote);
  const span = sectionOperandSpan(source.section, quote, source.syntax);
  if (!span) return undefined;
  const grounded = matchesCitedOperand(check, source, quote, span);
  return grounded ? { field, source: 'section', ...span } : undefined;
}

function textOperandEvidence(
  check: Extract<OperandCheck, { readonly matchesText: (text: string) => boolean }>,
  source: OperandSource,
  quote: string
): OperandEvidence | undefined {
  const { field } = check;
  const lessonSpan = sectionOperandSpan(source.section, quote, source.syntax);
  if (check.sectionOnly) {
    return lessonSpan &&
      isAffirmativeStudioCitation(source.section, lessonSpan) &&
      check.matchesText(quote)
      ? { field, source: 'section', ...lessonSpan }
      : undefined;
  }
  const provenance = lessonSpan ? 'section' : 'narration';
  const text = source[provenance];
  const span = lessonSpan ?? sectionOperandSpan(text, quote, source.syntax);
  return span && matchesCitedStudioText(check.matchesText, text, span)
    ? { field, source: provenance, ...span }
    : undefined;
}

function matchesCitedOperand(
  check: Extract<OperandCheck, { readonly values: readonly number[] }>,
  { section: source, syntax }: OperandSource,
  quote: string,
  span: { start: number; end: number }
) {
  const { labels, conflictingLabels, link, endpoint, scale, formula, values, target } = check;
  if (
    check.requireAffirmativeSentence !== false &&
    (labels || link || endpoint || scale || formula) &&
    !isAffirmativeStudioCitation(source, span, check.affirmativeQualification)
  )
    return false;
  if (scale === 'formula') return matchesQuadraticScaleFormula(quote);
  if (scale === 'assignment') return matchesStatedScaleValue(quote, values[0]);
  if (labels)
    return conflictingLabels
      ? matchesStatedGraphAlgorithm(source, span, labels, conflictingLabels)
      : labels.some(label => namesLabel(quote, label));
  if (link) {
    const qualification = check.affirmativeQualification;
    return matchesStatedGraphLink(
      qualification ? quote.replaceAll(qualification, '') : quote,
      link
    );
  }
  if (endpoint) return matchesStatedGraphEndpoint(source, span, endpoint.role, endpoint.label);
  return target
    ? matchesSectionStudioSearchTarget(values[0], source, span, syntax)
    : matchesSectionStudioOperands(values, source, quote, span, { ...check, syntax });
}

const arrayAlgorithmAliases = {
  bubble: ['bubble sort'],
  insertion: ['insertion sort'],
  selection: ['selection sort'],
  'binary-search': ['binary search'],
};

function arrayAlgorithmLabels(algorithm: keyof typeof arrayAlgorithmAliases) {
  return [arrayCopy.titles[algorithm], ...arrayAlgorithmAliases[algorithm]];
}

function rejectedAlgorithmOperandField(
  scene: AlgorithmLessonScene,
  cues: readonly StudioNarrationCue[],
  matches: CheckOperands,
  requireCitations: boolean
): string | undefined {
  const { studio } = scene;
  if (!matches({ field: 'spec.input', values: studio.spec.input, cues, initial: true }))
    return 'spec.input';
  if (studio.id === 'array-algorithm' && requireCitations) {
    const { algorithm } = studio.spec;
    const labels = arrayAlgorithmLabels(algorithm);
    if (!matches({ field: 'spec.algorithm', values: [], cues, labels })) return 'spec.algorithm';
  }
  if (studio.id === 'array-algorithm' && studio.spec.algorithm === 'binary-search') {
    const { target } = studio.spec;
    if (
      target === undefined ||
      !matches({
        field: 'spec.target',
        values: [target],
        cues: [...cues, ...scene.studioCues],
        target: true,
      })
    )
      return 'spec.target';
  }
  return undefined;
}

function rejectedGeometryOperandField(
  scene: GeometryLessonScene,
  cues: readonly StudioNarrationCue[],
  matches: CheckOperands,
  requireCitations: boolean
): string | undefined {
  const { geometryStudio, studioCues } = scene;
  if (geometryStudio.id === 'graph')
    return rejectedGraphOperandField(geometryStudio.spec, cues, matches, requireCitations);
  if (geometryStudio.id === 'function-plot') {
    for (const [index, frame] of geometryStudio.spec.keyframes.entries()) {
      const field = `geometryStudio.spec.keyframes.${index}.params`;
      if (
        !matches({
          field,
          values: Object.values(frame.params),
          cues: [studioCues[index]],
          formula: 'coefficients',
        })
      )
        return field;
    }
  }
  if (geometryStudio.id === 'plane') {
    return rejectedPlaneOperandField(geometryStudio.spec, cues, studioCues, matches);
  }
  if (geometryStudio.id === 'music') {
    return musicOperandChecks(geometryStudio.spec).find(check => !matches({ ...check, cues }))
      ?.field;
  }
  return undefined;
}

function rejectedGraphOperandField(
  { edges, algorithm, nodes }: GraphSpec,
  cues: readonly StudioNarrationCue[],
  matches: CheckOperands,
  requireCitations: boolean
) {
  const weights = edges.flatMap(edge => (edge.weight === undefined ? [] : [edge.weight]));
  const weightField = 'geometryStudio.spec.edges.weight';
  if (algorithm?.kind === 'dijkstra' && weights.length !== edges.length) return weightField;
  if (!requireCitations)
    return weights.length && !matches({ field: weightField, values: weights, cues })
      ? weightField
      : undefined;
  const labels = new Map(nodes.map(({ id, label }) => [id, label]));
  const algorithmField = algorithm
    ? rejectedGraphAlgorithmField(algorithm, labels, matches)
    : undefined;
  if (algorithmField) return algorithmField;
  const individuallyCitedEdges = usesKruskalCostOrder({ edges, algorithm }) ? [] : edges;
  const affirmativeQualification =
    algorithm?.kind === 'kruskal' ? undirectedQualification : undefined;
  for (const [index, { from, to, directed = false, weight }] of individuallyCitedEdges.entries()) {
    const field = `geometryStudio.spec.edges.${index}`;
    const fromLabel = labels.get(from);
    const toLabel = labels.get(to);
    if (!fromLabel || !toLabel) return field;
    const link = { from: fromLabel, to: toLabel, directed, weight };
    if (!matches({ field, values: [], cues, link, affirmativeQualification })) return field;
  }
  return rejectedGraphNodeField({ nodes, edges, algorithm }, matches);
}

function usesKruskalCostOrder({ algorithm, edges }: Pick<GraphSpec, 'algorithm' | 'edges'>) {
  return algorithm?.kind === 'kruskal' && edges.every(edge => edge.weight === undefined);
}

function kruskalOrderCheck(
  scene: StudioLessonScene,
  section: string,
  quotes: OperandSource['quotes']
): { rejectedField?: string; evidence?: OperandEvidence } {
  if (scene.type !== 'geometry' || scene.geometryStudio.id !== 'graph') return {};
  const spec = scene.geometryStudio.spec;
  if (!usesKruskalCostOrder(spec)) return {};
  const field = 'geometryStudio.spec.edges';
  const citations = quotes.filter(citation => citation.field === field);
  if (citations.length !== 1) return { rejectedField: field };
  const span = sectionOperandSpan(section, citations[0].quote);
  const stated = span && statedKruskalEdgeOrder(section, span);
  if (!span || !stated?.ascending || stated.pairs.length !== spec.edges.length)
    return { rejectedField: field };
  const labels = new Map(spec.nodes.map(({ id, label }) => [id, label]));
  const sameOrder = spec.edges.every(({ from, to }, index) => {
    const edge = stated.pairs[index];
    const left = labels.get(from);
    const right = labels.get(to);
    return (edge.from === left && edge.to === right) || (edge.to === left && edge.from === right);
  });
  return sameOrder ? { evidence: { field, source: 'section', ...span } } : { rejectedField: field };
}

function rejectedGraphNodeField(
  { nodes, edges, algorithm }: Pick<GraphSpec, 'nodes' | 'edges' | 'algorithm'>,
  matches: CheckOperands
) {
  const linked = new Set([
    ...edges.flatMap(({ from, to }) => [from, to]),
    algorithm?.start,
    algorithm?.target,
  ]);
  const citedLabels = new Set<string>();
  for (const [index, { id, label }] of nodes.entries()) {
    const field = `geometryStudio.spec.nodes.${index}`;
    const normalized = label.trim().normalize().toLowerCase();
    if (citedLabels.has(normalized)) return field;
    citedLabels.add(normalized);
    if (linked.has(id)) continue;
    if (!matches({ field, values: [], cues: [], endpoint: { role: 'node', label } })) return field;
  }
  return undefined;
}

const graphAlgorithmLabels = {
  dijkstra: ['Dijkstra'],
  bfs: ['BFS', 'visita in ampiezza', 'ricerca in ampiezza', 'breadth-first search'],
  dfs: ['DFS', 'visita in profondità', 'ricerca in profondità', 'depth-first search'],
  'topo-sort': ['ordinamento topologico', 'topological sort'],
  prim: ['Prim'],
  kruskal: ['Kruskal'],
};

function rejectedGraphAlgorithmField(
  algorithm: NonNullable<GraphSpec['algorithm']>,
  labels: ReadonlyMap<string, string>,
  matches: CheckOperands
) {
  const prefix = 'geometryStudio.spec.algorithm';
  const kind = `${prefix}.kind`;
  const conflictingLabels = Object.entries(graphAlgorithmLabels).flatMap(([name, aliases]) =>
    name === algorithm.kind || name === 'kruskal' ? [] : aliases
  );
  if (
    !matches({
      field: kind,
      values: [],
      cues: [],
      labels: graphAlgorithmLabels[algorithm.kind],
      conflictingLabels: algorithm.kind === 'kruskal' ? undefined : conflictingLabels,
      requireAffirmativeSentence: algorithm.kind !== 'kruskal',
    })
  )
    return kind;
  for (const role of ['start', 'target'] as const) {
    const id = algorithm[role];
    if (id === undefined) continue;
    const field = `${prefix}.${role}`;
    const label = labels.get(id);
    if (!label || !matches({ field, values: [], cues: [], endpoint: { role, label } }))
      return field;
  }
  return undefined;
}

function rejectedPlaneOperandField(
  spec: Extract<GeometryLessonScene['geometryStudio'], { id: 'plane' }>['spec'],
  cues: readonly StudioNarrationCue[],
  beatCues: readonly StudioNarrationCue[],
  matches: CheckOperands
): string | undefined {
  const parameters = Object.values(spec.parameters ?? {});
  const initialField = 'geometryStudio.spec.parameters';
  if (parameters.length && !matches({ field: initialField, values: parameters, cues }))
    return initialField;
  for (const [index, layer] of spec.layers.entries()) {
    const field = `geometryStudio.spec.layers.${index}`;
    const values = planeLayerOperands(layer);
    const usesLineCoefficients = layer.type === 'line' && !Array.isArray(layer.form);
    let formula: 'coefficients' | 'literals' | undefined;
    if (usesLineCoefficients) formula = 'coefficients';
    if (layer.type === 'curve') formula = 'literals';
    if (values.length && !matches({ field, values, cues, formula })) return field;
  }
  for (const [index, beat] of spec.beats.entries()) {
    const field = `geometryStudio.spec.beats.${index}.set`;
    const values = Object.values(beat.set ?? {});
    if (values.length && !matches({ field, values, cues: [beatCues[index]] })) return field;
  }
  return undefined;
}

export function checkStudioOperands(
  scene: StudioLessonScene,
  draft: unknown,
  phrases: readonly string[],
  section: string,
  requireCitations = false,
  syntax = studioOperandSyntax()
): { rejectedField?: string; operandEvidence: OperandEvidence[] } {
  const citation = operandCitation.safeParse(draft).data;
  const firstPhrase = citation?.operandsAt;
  const cues =
    firstPhrase === undefined
      ? scene.studioCues
      : (resolveStudioAnchors([firstPhrase], scene.narration, phrases) ?? []);
  const operandEvidence: OperandEvidence[] = [];
  const order = requireCitations
    ? kruskalOrderCheck(scene, section, citation?.operandSources ?? [])
    : {};
  if (order.rejectedField) return { rejectedField: order.rejectedField, operandEvidence };
  if (order.evidence) operandEvidence.push(order.evidence);
  const matches: CheckOperands = check => {
    const evidence = findOperandEvidence(check, {
      narration: scene.narration,
      section,
      syntax,
      quotes: citation?.operandSources ?? [],
      requireCitations,
    });
    if (!evidence) return false;
    operandEvidence.push(evidence);
    return true;
  };
  const example = requireCitations ? StudioExampleSchema.safeParse(draft).data : undefined;
  if (example) {
    const rejectedField = rejectedExampleField(example, section, matches, syntax);
    if (!rejectedField)
      operandEvidence.push({
        field: 'example.input',
        source: 'narration',
        start: 0,
        end: scene.studioCues[0].anchor.length,
      });
    return { rejectedField, operandEvidence };
  }
  if (requireCitations && isGroundedQuadraticScale(draft))
    return { rejectedField: rejectedScaleField(scene, section, matches), operandEvidence };
  const plane = requireCitations ? extractedPlaneMechanism(draft) : undefined;
  if (plane)
    return { rejectedField: rejectedPlaneMechanismField(plane, section, matches), operandEvidence };
  const rejectedField =
    scene.type === 'algorithm'
      ? rejectedAlgorithmOperandField(scene, cues, matches, requireCitations)
      : rejectedGeometryOperandField(scene, cues, matches, requireCitations);
  return {
    rejectedField: rejectedField ?? rejectedMusicEvidence(scene, section, operandEvidence),
    operandEvidence,
  };
}

const planeField = (field: string) => `geometryStudio.spec.${field}`;

function rejectedPlaneMechanismField(
  plane: PlaneMechanism,
  section: string,
  matches: CheckOperands
) {
  const exact = (field: string, matchesText: (quote: string) => boolean): OperandCheck => ({
    field: planeField(field),
    cues: [],
    sectionOnly: true,
    matchesText,
  });
  const quantity = (
    field: string,
    role: Parameters<typeof matchesStatedPlaneOperand>[1],
    value: number
  ) => exact(field, quote => matchesStatedPlaneOperand(quote, role, value));
  const polynomial = (field: string, expected: number[], role?: 'domanda' | 'offerta') =>
    exact(field, quote => {
      const coefficients = role
        ? statedMarketCoefficients(quote, role)
        : polynomialCoefficients(quote);
      return coefficients?.every((value, i) => value === expected[i]) === true;
    });
  let checks: OperandCheck[];
  switch (plane.form) {
    case 'derivative': {
      const steps = plane.steps ?? [];
      const stated = statedSecantSteps(section);
      if (steps.length !== stated.length || steps.some((value, index) => value !== stated[index]))
        return planeField('steps');
      checks = [
        polynomial('coefficients', plane.coefficients),
        quantity('point', 'point', plane.point),
        ...(steps.length ? [exact('steps', quote => matchesStatedSecantSteps(quote, steps))] : []),
      ];
      break;
    }
    case 'linear-intersection':
      checks = plane.lines.map(({ m, b }, index) => polynomial(`lines.${index}`, [0, m, b]));
      break;
    case 'market-equilibrium':
      checks = plane.lines.map(({ m, b }, index) =>
        polynomial(`lines.${index}`, [0, m, b], index === 0 ? 'domanda' : 'offerta')
      );
      if (plane.demandIncrease !== undefined) {
        const increase = plane.demandIncrease;
        checks.push(
          exact('demandIncrease', quote => matchesStatedDemandIncrease(section, quote, increase))
        );
      } else if (hasQuantifiedDemandShift(section)) return planeField('demandIncrease');
      break;
    case 'break-even':
      if (!usesAllStatedPrices(plane.prices, section)) return planeField('prices');
      checks = [
        quantity('fixedCost', 'fixedCost', plane.fixedCost),
        quantity('unitCost', 'unitCost', plane.unitCost),
        ...plane.prices.map((price, index) => quantity(`prices.${index}`, 'price', price)),
      ];
      break;
    case 'compound-interest':
      if (hasNonannualCompounding(section)) return planeField('compoundingFrequency');
      if (finalStatedCompoundYears(section) !== plane.years) return planeField('years');
      checks = [
        quantity('principal', 'principal', plane.principal),
        quantity('ratePercent', 'ratePercent', plane.ratePercent),
        quantity('years', 'years', plane.years),
      ];
      break;
  }
  return checks.find(check => !matches(check))?.field;
}

function usesAllStatedPrices(prices: number[], section: string) {
  const stated = statedPlaneOperands(section, 'price');
  return prices.length === stated.length && prices.every((price, index) => price === stated[index]);
}

function rejectedMusicEvidence(
  scene: StudioLessonScene,
  section: string,
  evidence: OperandEvidence[]
) {
  if (scene.type !== 'geometry' || scene.geometryStudio.id !== 'music') return undefined;
  const { spec } = scene.geometryStudio;
  return (
    musicEvidenceConflict(
      spec,
      section,
      evidence.filter(entry => entry.source === 'section')
    ) ??
    musicEvidenceConflict(
      spec,
      scene.narration,
      evidence.filter(entry => entry.source === 'narration')
    )
  );
}

function rejectedScaleField(
  scene: StudioLessonScene,
  passage: string,
  matches: CheckOperands
): string | undefined {
  const field = 'geometryStudio.spec.formula';
  if (!matches({ field, cues: [], values: [], scale: 'formula' })) return field;
  if (scene.type !== 'geometry' || scene.geometryStudio.id !== 'function-plot') return field;
  const { spec } = scene.geometryStudio;
  if (spec.family !== 'quadratic') return field;
  const stated = statedScaleValues(passage);
  if (stated.length !== spec.keyframes.length) return 'geometryStudio.spec.values';
  for (const [index, { params }] of spec.keyframes.entries()) {
    const field = `geometryStudio.spec.values.${index}`;
    if (
      params.a !== stated[index] ||
      !matches({ field, cues: [], values: [params.a], scale: 'assignment' })
    )
      return field;
  }
  return undefined;
}

function rejectedExampleFormula(
  sources: readonly { field: string; quote: string }[],
  passage: string,
  matches: CheckOperands
) {
  const field = 'geometryStudio.spec.formula';
  if (!matches({ field, cues: [], values: [], scale: 'formula' })) return field;
  const formula = sources.find(source => source.field === field);
  return formula && hasStatedScaleOperands(passage.replaceAll(formula.quote, ''))
    ? 'geometryStudio.spec.values'
    : undefined;
}

function rejectedExampleField(
  example: z.infer<typeof StudioExampleSchema>,
  passage: string,
  matches: CheckOperands,
  syntax: StudioOperandSyntax
) {
  if (example.type === 'algorithm') {
    if (
      hasStatedArrayInput(passage, syntax) ||
      (example.spec.algorithm === 'binary-search' && hasStatedStudioSearchTarget(passage, syntax))
    )
      return 'spec.input';
    const field = 'spec.algorithm';
    return matches({
      field,
      values: [],
      cues: [],
      labels: arrayAlgorithmLabels(example.spec.algorithm),
    })
      ? undefined
      : field;
  }
  switch (example.geometryStudio.id) {
    case 'graph': {
      const { algorithm } = example.geometryStudio.spec;
      const hasInputs =
        algorithm !== 'kruskal' && algorithm !== 'topo-sort' && hasStatedGraphOperands(passage);
      if (hasInputs) return 'geometryStudio.spec.edges';
      const field = 'geometryStudio.spec.algorithm';
      return matches({
        field,
        values: [],
        cues: [],
        labels: graphAlgorithmLabels[algorithm],
        requireAffirmativeSentence: algorithm !== 'kruskal',
      })
        ? undefined
        : field;
    }
    case 'plane':
      return rejectedPlaneExample(example.geometryStudio.spec, passage, matches);
    case 'function-plot':
      return rejectedExampleFormula(example.operandSources, passage, matches);
  }
}

function rejectedPlaneExample(
  spec: { construction: 'perspective' } | { form: PlaneMechanism['form'] },
  passage: string,
  matches: CheckOperands
) {
  if ('form' in spec) {
    if (spec.form === 'compound-interest' && hasNonannualCompounding(passage))
      return planeField('compoundingFrequency');
    const field = planeField('form');
    const names = {
      derivative: ['derivata', 'secante', 'tangente'],
      'linear-intersection': ['sistema lineare', 'due rette', 'equazioni lineari'],
      'break-even': ['pareggio', 'break-even'],
      'market-equilibrium': ['prezzo di equilibrio', 'equilibrio di mercato', 'domanda e offerta'],
      'compound-interest': ['interesse composto', 'capitalizzazione composta'],
    };
    return !hasStatedPlaneInputs(passage) &&
      matches({ field, values: [], cues: [], labels: names[spec.form] })
      ? undefined
      : field;
  }
  const field = 'geometryStudio.spec.construction';
  return !hasStatedPerspectiveDimensions(passage) &&
    matches({ field, values: [], cues: [], labels: ['punto di fuga'] })
    ? undefined
    : field;
}

export async function checkStudioCandidate(
  scene: StudioLessonScene,
  draft: unknown,
  phrases: readonly string[],
  {
    section,
    decisionId,
    language,
    requireCitations = false,
  }: { section: string; decisionId: string; language?: string; requireCitations?: boolean }
): Promise<{
  failedChecks: StudioCheck[];
  rejectedField?: string;
  operandEvidence: OperandEvidence[];
}> {
  const grounding = checkStudioOperands(
    scene,
    draft,
    phrases,
    section,
    requireCitations,
    studioOperandSyntax(language)
  );
  const failedChecks: StudioCheck[] = grounding.rejectedField
    ? ['operand-grounding']
    : await checkStudioLayout(scene, decisionId);
  return { ...grounding, failedChecks };
}
async function checkStudioLayout(
  scene: StudioLessonScene,
  decisionId: string
): Promise<StudioCheck[]> {
  if (
    scene.type === 'algorithm' &&
    scene.studio.id === 'heap' &&
    scene.studio.spec.operation !== heapOperationFromNarration(scene.narration)
  ) {
    return ['operation-grounding'];
  }
  const studio = scene.type === 'algorithm' ? scene.studio.id : scene.geometryStudio.id;
  let reader: string | undefined;
  try {
    const staff = needsMusicStaff(scene) ? await loadMusicStaff() : undefined;
    const space3d =
      studio === 'space-3d'
        ? (await import('@shared/lessonStudios/space3d')).buildSpace3d
        : undefined;
    for (const [name, viewport] of Object.entries(readerStudioViewports)) {
      reader = name;
      const checks = checkAlgorithmGeometry(scene, viewport, {
        requireBeatSync: !space3d,
        staff,
        space3d,
      });
      if (checks.length === 0) continue;
      console.info('[lesson-studio] reader layout rejected', {
        decisionId,
        studio,
        reader,
        ...viewport,
        checks,
      });
      return checks;
    }
    return [];
  } catch (error) {
    console.warn('[lesson-studio] layout unavailable', {
      decisionId,
      studio,
      reader,
      cause: toWorkflowErrorDiagnostic(error, { includeContent: false }),
    });
    return ['layout-unavailable'];
  }
}
