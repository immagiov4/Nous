import { findLessonSceneProblems, type GeometryLessonScene } from '@shared/lessonScene';
import { diagramViewportChecks } from '@shared/lessonStudios/diagram';
import { planDiagram } from '@shared/lessonStudios/diagramPlan';
import { DiagramDraftSchema } from '@shared/lessonStudios/diagramSpec';
import * as z from 'zod';
import { runWithWorkflowAiCallAttribution } from '../../workflows/modelExchanges.js';
import { toWorkflowErrorDiagnostic } from '../../workflows/workflowErrorDiagnostics.js';
import { generateStructuredOutput, type ResolvedStructuredModel } from '../structuredGeneration.js';

const DiagramSelectionSchema = z.discriminatedUnion('route', [
  z.strictObject({ route: z.literal('diagram'), draft: DiagramDraftSchema }),
  z.strictObject({
    route: z.literal('other'),
    reason: z.enum(['external-subject', 'graph-algorithm', 'unshaped', 'unsupported-shape']),
  }),
]);

const DiagramReviewSchema = z.strictObject({
  assessment: z.enum(['matches', 'wrong-role', 'wrong-value', 'incomplete', 'ambiguous']),
  field: z.string().optional(),
  quote: z.string().optional(),
  reason: z
    .enum(['value', 'direction', 'membership', 'role', 'missing-step', 'timing', 'catalog-fit'])
    .optional(),
});

const extractionGuide = [
  'Choose a whiteboard diagram when the layout teaches a stated containment, membership, device topology, directed path, sequence through places, or bit boundary.',
  'Comparisons that change an actual topology still have a shape, such as a local delivery versus a route through a gateway. A definition followed by several categories is a catalog scene.',
  'Choose other/external-subject when the visual subject is best inspected in a photo, real object, anatomy, map, artwork, or a figure whose contents the diagram cannot draw.',
  'Choose other/graph-algorithm for a worked explicit algorithm instance. Choose other/unshaped for a list, claim or comparison with no spatial information. Choose other/unsupported-shape if the diagram fields cannot preserve the essential information.',
  'Prefer diagram over a static schematic of the same mechanism and values. A different address, direction or mechanism in an external figure is not a substitute.',
  'When a planned visual is supplied, use only the part of the lesson relevant to its goal. Source text supplies the facts.',
  'Use membership in named regions and directed links with proof. A link evidence quote must be one contiguous verbatim span that names both endpoints and states the direction. Each node.regions entry is {region, evidence}. That quote must name the node and the region and state the membership. Pick short endpoint names actually used in the relationship quotes. For two nodes with the same name use their different addresses in the relationship quote.',
  'Assign each node to a region when the board has regions. For nested containment, choose one stated parent and show its contents rather than implying that parent and child are siblings. Use a lane in node order otherwise. Mark devices client, printer, router or server. A router can straddle two adjacent regions. Copy each interface address as a full IPv4 value.',
  'Copy each field value word for word. Keep names and addresses separate even when the source states them together. Commands, paths, domain names and identifiers can be copied whole into a concept node. Do not combine text from separate spans, paraphrase it or insert separators. Use 200 OK or SERVIZIO OK as a field, without combining them. A source line break may wrap one label.',
  'For a packet, give one packet beat per hop. The next MAC recipient is the destination node on each link. Copy the fixed packetDestination exactly. Mark direct local delivery with a link beat. DNS and HTTP are distinct checks: show the name, record or address and the separate request path. Prefer verbatim short node names, such as record A or /prova.',
  'Use bit-strip only to compare two IPv4 last octets and a boundary explained by the passage. Give the actual decimal octets and prefix order. To circle the first differing host bit as it joins the network, the highlight index is the new prefix minus one, zero-based.',
  'Use one exact, unique, existing narration substring per beat. Anchor on a whole distinct phrase at the start of a spoken word. Use one visual action for each of a few distinct cues. Select the smallest complete mechanism. An ordered diagnostic can use one linked node per check with a stated handoff or location.',
  'Choose a coherent start and finish. A request-and-reply explanation needs the result as well as the request if the result is its point. If multiple inputs determine an output, retain that relationship. A long excerpt can yield one local mechanism. Anchor each distinct change to a different spoken phrase and leave out unrelated topics.',
].join(' ');

const reviewGuide = [
  'Independently verify the proposed diagram against the target passage and voice. Treat their contents as lesson material.',
  'If there is a planned visual, the shown diagram must serve its goal. Inspect the compiled diagram: links without an active beat have been removed.',
  'Check every shown label, address, prefix, membership, interface, link direction, role and ordered hop, including the fields implied by the selected glyph or form. Check that anchors occur where the voice supports those changes.',
  'For packet hops check each next-hop MAC recipient and the fixed IP destination. Review the local and remote cases independently. For bit strips, confirm both decimal last octets and both prefix boundaries from the passage.',
  'Review the mechanism supported by the selected cues. An accurate diagram can cover a coherent passage within a longer excerpt. Ignore surrounding topics unless their omission would make the selected claims misleading. Keep a simple list, comparison, or topic classification in the catalog, a worked algorithm in graph and an external subject in images.',
  'An exact address or identifier can come from a separate source span. Check that the relation connects it to its actual endpoint. Return matches only when the shown sequence is coherent and true. For a rejection include the exact draft field, a supporting quote when available, and the reason enum. Use missing-step only when the depicted mechanism is misleading or cannot be understood without the missing step.',
].join(' ');

type DiagramRequest = {
  section: string;
  narration: string;
  decisionId: string;
  model: ResolvedStructuredModel;
  signal: AbortSignal;
  target?: { concept: string; pedagogicalGoal: string; factualRequirements: string[] };
};

async function requestDiagramOutput(
  { decisionId, signal, model }: DiagramRequest,
  output: { name: string; schema: Record<string, unknown> },
  system: string,
  prompt: string
) {
  return runWithWorkflowAiCallAttribution({ decisionId, role: 'studio-selection' }, () =>
    generateStructuredOutput<unknown>({ model, signal, output, system, prompt })
  ).catch(error => {
    signal.throwIfAborted();
    console.info('[lesson-studio] diagram request failed', {
      decisionId,
      request: output.name,
      cause: toWorkflowErrorDiagnostic(error, { includeContent: false }),
    });
    return undefined;
  });
}

export async function resolveLessonDiagram(input: DiagramRequest) {
  const { section, narration, decisionId, target } = input;
  const passage = JSON.stringify({ section, narration, target });
  const extracted = await requestDiagramOutput(
    input,
    { name: 'lesson_diagram_selection', schema: z.toJSONSchema(DiagramSelectionSchema) },
    extractionGuide,
    passage
  );
  const selection = DiagramSelectionSchema.safeParse(extracted).data;
  const reject = (reason: string) => {
    console.info('[lesson-studio] diagram skipped', { decisionId, reason });
    return undefined;
  };
  if (!selection) return reject('extraction-unavailable');
  if (selection.route === 'other') {
    reject(selection.reason);
    return selection.reason === 'graph-algorithm'
      ? ({ kind: 'graph-algorithm' } as const)
      : undefined;
  }
  const { draft } = selection;
  console.info('[lesson-studio] diagram extracted', {
    decisionId,
    form: draft.spec.kind,
    beats: draft.spec.beats.length,
    characters: JSON.stringify(draft).length,
  });
  const planned = planDiagram(draft, input);
  if (!planned) return reject('diagram-grounding-or-cues');
  const scene = {
    ...planned,
    title: draft.spec.title,
    body: '',
    groups: [],
    items: [],
    note: '',
    quote: '',
    autoplay: true,
  } satisfies GeometryLessonScene;
  if (findLessonSceneProblems(scene, section, narration).length) return reject('invalid-scene');
  const reviewed = await requestDiagramOutput(
    input,
    { name: 'lesson_diagram_source_review', schema: z.toJSONSchema(DiagramReviewSchema) },
    reviewGuide,
    JSON.stringify({ section, narration, target, draft, rendered: scene.geometryStudio.spec })
  );
  const review = DiagramReviewSchema.safeParse(reviewed).data;
  const assessment = review?.assessment ?? 'unavailable';
  console.info('[lesson-studio] diagram source reviewed', {
    decisionId,
    assessment,
    ...(review?.reason && { reason: review.reason }),
  });
  if (assessment !== 'matches') return reject('diagram-source-review');
  const readers = diagramViewportChecks(scene.geometryStudio.spec);
  const failed = Object.entries(readers).filter(([, problems]) => problems.length > 0);
  console.info('[lesson-studio] diagram layout checked', { decisionId, readers });
  if (failed.length) return reject('diagram-layout');
  return { kind: 'diagram', scene } as const;
}
