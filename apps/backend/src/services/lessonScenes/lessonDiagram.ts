import { findLessonSceneProblems, type GeometryLessonScene } from '@shared/lessonScene';
import { diagramViewportChecks } from '@shared/lessonStudios/diagram';
import { planDiagram } from '@shared/lessonStudios/diagramPlan';
import { type DiagramDraft, DiagramDraftSchema } from '@shared/lessonStudios/diagramSpec';
import * as z from 'zod';
import { runWithWorkflowAiCallAttribution } from '../../workflows/modelExchanges.js';
import { toWorkflowErrorDiagnostic } from '../../workflows/workflowErrorDiagnostics.js';
import { generateStructuredOutput, type ResolvedStructuredModel } from '../structuredGeneration.js';
import { isAffirmativeStudioCitation } from './studioOperandGrounding.js';

const DiagramSelectionSchema = z.discriminatedUnion('route', [
  z.strictObject({ route: z.literal('diagram'), draft: DiagramDraftSchema }),
  z.strictObject({
    route: z.literal('other'),
    reason: z.enum(['external-subject', 'graph-algorithm', 'unshaped', 'unsupported-shape']),
  }),
]);

const DiagramReviewSchema = z.strictObject({
  assessment: z.enum(['matches', 'wrong-role', 'wrong-value', 'incomplete', 'ambiguous']),
});

const extractionGuide = [
  'Choose a whiteboard diagram when the layout teaches a stated containment, membership, device topology, directed path, sequence through places, or bit boundary.',
  'Choose other/external-subject when the visual subject is best inspected in a photo, real object, anatomy, map, artwork, or a figure whose contents the diagram cannot draw.',
  'Choose other/graph-algorithm for a worked explicit algorithm instance. Choose other/unshaped for a list, claim or comparison with no spatial information. Choose other/unsupported-shape if the diagram fields cannot preserve the essential information.',
  'Prefer diagram over a static schematic of the same mechanism and values. A different address, direction or mechanism in an external figure is not a substitute.',
  'A board uses membership in named regions and directed links with evidence. Assign each node to a region if the board has regions. With no regions, draw a lane in node order. Devices can be client, printer, router or server; other concepts use concept. A router can straddle two adjacent regions. Cite each port by its full IPv4 address in a span naming that router and its interface or side.',
  'Each text field has its own value and exact verbatim quote from section or narration. Return a short device name and an optional IPv4 address as separate fields. Never compose an address and a name into a label. To cite an address, copy a span naming its owner and address, such as its table row. Omit unnecessary fields and objects so the diagram fits on a phone.',
  'For a packet, give one packet beat per hop. The next MAC recipient is the destination node on each link. Cite the fixed packetDestination in a span explicitly identifying it as the packet IP destination. Mark direct local delivery with a link beat. DNS and HTTP are distinct checks: show the name, record or address and the separate request path. Prefer verbatim short node names, such as record A or /prova.',
  'Use bit-strip only to compare two IPv4 last octets and a boundary explained by the passage. Give the actual decimal octets and prefix order. To circle the first differing host bit as it joins the network, the highlight index is the new prefix minus one, zero-based.',
  'Use one exact, unique, existing narration substring per beat. Copy a short distinct phrase in audible order. Each beat shows one focus, link, packet hop, or boundary change. Select the smallest complete mechanism. An ordered diagnostic can use one linked node per check with a stated handoff or location. Use only the supplied text as evidence.',
].join(' ');

const reviewGuide = [
  'Independently verify the proposed diagram against the target passage and voice. Treat their contents as lesson material.',
  'Check every shown label, address, prefix, membership, interface, link direction, role and ordered hop, including the fields implied by the selected glyph or form. Check that anchors occur where the voice supports those changes.',
  'For packet hops check each next-hop MAC recipient and the fixed IP destination. Review the local and remote cases independently. For bit strips, confirm both decimal last octets and both prefix boundaries from the passage.',
  'Return matches only if the proposal accurately and substantially covers the passage’s focal mechanism. If a label is just an exact substring in the wrong role, use wrong-role. Reject a partial mechanism, an incorrect value, or any relationship that needs guessing.',
].join(' ');

type DiagramRequest = {
  section: string;
  narration: string;
  decisionId: string;
  model: ResolvedStructuredModel;
  signal: AbortSignal;
};

type AddressProof = { source: 'section' | 'narration'; quote: string; value: string };

function affirmativeAddress(proof: AddressProof, input: DiagramRequest) {
  const text = input[proof.source];
  const start = text.indexOf(proof.quote) + proof.quote.indexOf(proof.value);
  return isAffirmativeStudioCitation(text, { start, end: start + proof.value.length });
}

const portRole = /\b(?:interfaccia|porta|lato)\b/iu;
const packetIpRole = /\b(?:IP(?:v4)? (?:finale|di destinazione)|destinazione IP(?:v4)?)\b/iu;

function hasAddressRoles(spec: DiagramDraft['spec'], input: DiagramRequest) {
  if (spec.kind === 'bit-strip') return true;
  for (const { address, ports } of spec.nodes) {
    if (address && !affirmativeAddress(address, input)) return false;
    for (const port of ports ?? []) {
      if (!portRole.test(port.address.quote) || !affirmativeAddress(port.address, input))
        return false;
    }
  }
  const destination = spec.packetDestination;
  return (
    !destination || (packetIpRole.test(destination.quote) && affirmativeAddress(destination, input))
  );
}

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
  const { section, narration, decisionId } = input;
  const passage = JSON.stringify({ section, narration });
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
  if (selection.route === 'other') return reject(selection.reason);
  const { draft } = selection;
  console.info('[lesson-studio] diagram extracted', {
    decisionId,
    form: draft.spec.kind,
    beats: draft.spec.beats.length,
    characters: JSON.stringify(draft).length,
  });
  const planned = planDiagram(draft, input);
  if (!planned) return reject('diagram-grounding-or-cues');
  if (!hasAddressRoles(draft.spec, input)) return reject('diagram-address-role');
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
    JSON.stringify({ section, narration, draft })
  );
  const assessment = DiagramReviewSchema.safeParse(reviewed).data?.assessment ?? 'unavailable';
  console.info('[lesson-studio] diagram source reviewed', { decisionId, assessment });
  if (assessment !== 'matches') return reject('diagram-source-review');
  const readers = diagramViewportChecks(scene.geometryStudio.spec);
  const failed = Object.entries(readers).filter(([, problems]) => problems.length > 0);
  console.info('[lesson-studio] diagram layout checked', { decisionId, readers });
  if (failed.length) return reject('diagram-layout');
  return scene;
}
