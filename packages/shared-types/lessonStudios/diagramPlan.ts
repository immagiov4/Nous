import type { StudioNarrationCue } from '../lessonSceneAnimation';
import {
  DIAGRAM_STUDIO_ID,
  DiagramDraftSchema,
  type DiagramSpec,
  isPlayableDiagram,
} from './diagramSpec';

const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase('it');
const token = /[\p{L}\p{N}_]/u;

function containsValue(quote: string, value: string) {
  const excerpt = normalize(quote);
  const literal = normalize(value);
  for (
    let start = excerpt.indexOf(literal);
    start >= 0;
    start = excerpt.indexOf(literal, start + 1)
  ) {
    const left = excerpt[start - 1] ?? '';
    const right = excerpt[start + literal.length] ?? '';
    // A stated suffix can match its full IPv4 value. The last digit still needs a boundary.
    const numericSuffix = /^[./]\d/u.test(literal);
    if ((!token.test(left) || numericSuffix) && !token.test(right)) return true;
  }
  return false;
}

function citedValues(spec: DiagramSpec) {
  if (spec.kind === 'bit-strip')
    return [...spec.octets.map(value => `.${value}`), ...spec.beats.map(beat => `/${beat.prefix}`)];
  return [
    ...spec.regions.map(region => region.label),
    ...spec.nodes.flatMap(node => [node.label, ...(node.ports?.map(port => port.label) ?? [])]),
    ...(spec.packetDestination ? [spec.packetDestination] : []),
  ];
}

function anchorsInOrder(anchors: readonly string[], narration: string) {
  const cues: StudioNarrationCue[] = [];
  let end = 0;
  for (const anchor of anchors) {
    const offset = narration.indexOf(anchor, end);
    if (
      offset < 0 ||
      narration.indexOf(anchor) !== offset ||
      narration.indexOf(anchor, offset + 1) >= 0
    )
      return undefined;
    cues.push({ anchor });
    end = offset + anchor.length;
  }
  return cues;
}

/** Compile a fully cited draft to one action per exact, increasing spoken anchor. */
export function planDiagram(draft: unknown, source: { section: string; narration: string }) {
  const result = DiagramDraftSchema.safeParse(draft);
  if (!result.success) return undefined;
  const { spec, anchors, evidence } = result.data;
  if (spec.beats.length !== anchors.length || !isPlayableDiagram(spec)) return undefined;
  const studioCues = anchorsInOrder(anchors, source.narration);
  if (!studioCues) return undefined;
  if (evidence.some(({ source: field, quote }) => !source[field].includes(quote))) return undefined;
  if (citedValues(spec).some(value => !evidence.some(({ quote }) => containsValue(quote, value))))
    return undefined;
  return {
    type: 'geometry' as const,
    geometryStudio: { id: DIAGRAM_STUDIO_ID, spec } as const,
    studioCues,
    narration: source.narration,
  };
}
