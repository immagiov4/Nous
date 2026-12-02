import { cueTimes, studioCueStartsWord } from '../playback/lessonSceneAnimation';
import {
  citeDiagramRelation,
  citeDiagramText,
  type DiagramSource,
  normalizeDiagramText,
} from './diagramEvidence';
import { NEUTRAL_DIAGRAM_ICON } from './geometryStudioSpec';
import { type WhiteboardDraft, WhiteboardDraftSchema, type WhiteboardSpec } from './whiteboardSpec';

type Nodes = ReadonlyMap<string, WhiteboardSpec['nodes'][number]>;
const spokenLabel = (value: string) => normalizeDiagramText(value).normalize('NFKC').toLowerCase();

export function repeatedWhiteboardLabel<T extends { id: string; label: string }>(
  nodes: readonly T[]
) {
  const labels = new Map<string, string>();
  for (const node of nodes) {
    const { id, label } = node;
    const name = spokenLabel(label);
    const earlier = labels.get(name);
    if (earlier !== undefined && earlier !== id) return node;
    labels.set(name, id);
  }
}

function validParent(node: WhiteboardSpec['nodes'][number], nodes: Nodes) {
  const ancestors = new Set([node.id]);
  for (let parentId = node.parent; parentId !== undefined; ) {
    const parent = nodes.get(parentId);
    if (parent?.shape !== 'region' || ancestors.has(parentId)) return false;
    ancestors.add(parentId);
    parentId = parent.parent;
  }
  return true;
}

function validSequence(spec: WhiteboardSpec, dependencies: ReadonlyMap<string, readonly string[]>) {
  const visible = new Set<string>();
  const labels = new Map([
    ...spec.nodes.map(node => [node.id, node.label] as const),
    ...spec.callouts.map(callout => [callout.id, callout.label] as const),
  ]);
  for (const action of spec.beats) {
    const required = dependencies.get(action.target);
    if (!required) return false;
    if (action.kind === 'reveal') {
      if (visible.has(action.target) || !required.every(id => visible.has(id))) return false;
      visible.add(action.target);
      continue;
    }
    if (!visible.has(action.target)) return false;
    if (action.kind === 'replace') {
      const current = labels.get(action.target);
      if (!current || current === action.label) return false;
      labels.set(action.target, action.label);
    }
  }
  return visible.size === dependencies.size;
}

export function isPlayableWhiteboard(spec: WhiteboardSpec) {
  const nodes = new Map(spec.nodes.map(node => [node.id, node]));
  const links = new Set(spec.links.map(link => link.id));
  const repeatedLabel = repeatedWhiteboardLabel([
    ...spec.nodes,
    ...spec.beats.flatMap(beat =>
      beat.kind === 'replace' ? [{ id: beat.target, label: beat.label }] : []
    ),
  ]);
  if (repeatedLabel !== undefined || spec.nodes.some(node => !validParent(node, nodes)))
    return false;
  if (
    spec.links.some(link => link.from === link.to || !nodes.has(link.from) || !nodes.has(link.to))
  )
    return false;
  if (spec.callouts.some(callout => !nodes.has(callout.target) && !links.has(callout.target)))
    return false;
  const dependencies = new Map<string, string[]>();
  // Containment reserves space from the start. The member and its region can be named separately.
  for (const node of spec.nodes) dependencies.set(node.id, []);
  for (const link of spec.links) dependencies.set(link.id, [link.from, link.to]);
  for (const callout of spec.callouts) dependencies.set(callout.id, [callout.target]);
  if (dependencies.size !== spec.nodes.length + spec.links.length + spec.callouts.length)
    return false;
  return validSequence(spec, dependencies);
}

function checkedAction(
  action: WhiteboardDraft['spec']['beats'][number],
  source: DiagramSource,
  labels: ReadonlyMap<string, string>
): WhiteboardSpec['beats'][number] | undefined {
  if (action.kind === 'reveal') return action;
  if (action.kind === 'emphasis') {
    if (action.mark === 'cross-out' && !action.evidence) return undefined;
    if (action.evidence && !citeDiagramText(action.evidence.value, action.evidence, source))
      return undefined;
    return { kind: 'emphasis', target: action.target, mark: action.mark };
  }
  const previous = labels.get(action.target);
  if (!previous || !citeDiagramText(action.label.value, action.label, source)) return undefined;
  if (!citeDiagramRelation(action.evidence, source, [previous, action.label.value]))
    return undefined;
  return {
    kind: 'replace',
    target: action.target,
    label: normalizeDiagramText(action.label.value),
  };
}

function checkedActions(spec: WhiteboardDraft['spec'], source: DiagramSource) {
  const checked: WhiteboardSpec['beats'] = [];
  const activeLabels = new Map(
    [...spec.nodes, ...spec.callouts].map(item => [item.id, item.label.value])
  );
  for (const draft of spec.beats) {
    const action = checkedAction(draft, source, activeLabels);
    if (!action) return undefined;
    checked.push(action);
    if (action.kind === 'replace') activeLabels.set(action.target, action.label);
  }
  return checked;
}

function checkedNodes(
  spec: WhiteboardDraft['spec'],
  source: DiagramSource,
  resolveIcon: (concept: string) => string | undefined
) {
  const byId = new Map(spec.nodes.map(node => [node.id, node.label.value]));
  const names = [...byId.values()];
  const nodes: WhiteboardSpec['nodes'] = [];
  for (const { label, iconConcept, membership, ...node } of spec.nodes) {
    if (!citeDiagramText(label.value, label, source)) return undefined;
    if (node.parent) {
      const parent = byId.get(node.parent);
      if (
        !parent ||
        !membership ||
        !citeDiagramRelation(membership, source, [label.value, parent], names)
      )
        return undefined;
    }
    const icon = iconConcept && resolveIcon(iconConcept);
    nodes.push({
      ...node,
      label: normalizeDiagramText(label.value),
      ...(icon && icon !== NEUTRAL_DIAGRAM_ICON && { icon }),
    });
  }
  return nodes;
}

function checkedRelations(spec: WhiteboardDraft['spec'], source: DiagramSource) {
  const names = new Map(spec.nodes.map(node => [node.id, node.label.value]));
  const nodeLabels = [...names.values()];
  const links: WhiteboardSpec['links'] = [];
  const callouts: WhiteboardSpec['callouts'] = [];
  for (const { label, evidence, ...edge } of spec.links) {
    const from = names.get(edge.from);
    const to = names.get(edge.to);
    if (!from || !to || !citeDiagramRelation(evidence, source, [from, to], nodeLabels))
      return undefined;
    if (label && !citeDiagramText(label.value, label, source)) return undefined;
    links.push({ ...edge, label: label && normalizeDiagramText(label.value) });
    if (label) names.set(edge.id, label.value);
  }
  for (const { label, evidence, ...note } of spec.callouts) {
    const owner = names.get(note.target);
    if (!owner || !citeDiagramText(label.value, label, source)) return undefined;
    if (!citeDiagramRelation(evidence, source, [owner, label.value], nodeLabels)) return undefined;
    callouts.push({ ...note, label: normalizeDiagramText(label.value) });
  }
  return { links, callouts };
}

function checkCues(cues: WhiteboardDraft['cues'], narration: string) {
  let end = 0;
  for (const { anchor, hold } of cues) {
    const index = narration.indexOf(anchor);
    if (index < end || !studioCueStartsWord(narration, index)) return false;
    if (narration.indexOf(anchor, index + 1) >= 0 || (hold && !anchor.includes(hold))) return false;
    end = index + anchor.length;
  }
  const times = cueTimes(narration, cues);
  return times.every((time, index) => index === 0 || time > times[index - 1]);
}

export function planWhiteboard(
  draft: unknown,
  source: DiagramSource,
  resolveIcon: (concept: string) => string | undefined = () => undefined
) {
  const parsed = WhiteboardDraftSchema.safeParse(draft);
  if (!parsed.success) return undefined;
  const { spec, cues } = parsed.data;
  if (cues.length !== spec.beats.length || !checkCues(cues, source.narration)) return undefined;
  if (!citeDiagramText(spec.title.value, spec.title, source)) return undefined;
  const nodes = checkedNodes(spec, source, resolveIcon);
  const relations = checkedRelations(spec, source);
  const beats = checkedActions(spec, source);
  if (!nodes || !relations || !beats) return undefined;
  const composed: WhiteboardSpec = {
    kind: spec.kind,
    layout: spec.layout,
    title: normalizeDiagramText(spec.title.value),
    nodes,
    ...relations,
    beats,
  };
  if (!isPlayableWhiteboard(composed)) return undefined;
  return {
    type: 'geometry' as const,
    geometryStudio: { id: 'diagram', spec: composed } as const,
    studioCues: cues,
    narration: source.narration,
  };
}
