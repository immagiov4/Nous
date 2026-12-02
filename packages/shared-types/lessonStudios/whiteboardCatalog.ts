import type { WhiteboardSpec } from './whiteboardSpec';

type CatalogEntity = {
  label: string;
  members: CatalogEntity[];
};

/** Project the saved display content without consulting narration or cue text. */
export function whiteboardCatalog(spec: WhiteboardSpec) {
  const nodes = new Map(spec.nodes.map(node => [node.id, node]));
  const labels = new Map([...nodes.values(), ...spec.callouts].map(({ id, label }) => [id, label]));
  for (const beat of spec.beats) {
    if (beat.kind === 'replace') labels.set(beat.target, beat.label);
  }

  function membersOf(parent: string | undefined): CatalogEntity[] {
    const members = new Map<string, CatalogEntity>();
    for (const node of nodes.values()) {
      const container = node.parent && nodes.has(node.parent) ? node.parent : undefined;
      if (container !== parent) continue;
      const label = labels.get(node.id) ?? node.label;
      if (!members.has(label)) members.set(label, { label, members: membersOf(node.id) });
    }
    for (const note of spec.callouts) {
      if (note.target !== parent) continue;
      const label = labels.get(note.id) ?? note.label;
      if (!members.has(label)) members.set(label, { label, members: [] });
    }
    return [...members.values()];
  }

  return { entities: membersOf(undefined), relations: relationLines(spec, labels) };
}

function relationLines(spec: WhiteboardSpec, labels: ReadonlyMap<string, string>) {
  const relations = new Map<string, { connection: string; captions: Set<string> }>();
  for (const { id, from, to, arrow, label } of spec.links) {
    const start = labels.get(from);
    const end = labels.get(to);
    if (start === undefined || end === undefined) continue;
    const [first, second] = arrow ? [start, end] : [start, end].sort((a, b) => a.localeCompare(b));
    const key = JSON.stringify([first, second, arrow]);
    const relation = relations.get(key) ?? {
      connection: `${start} ${arrow ? '→' : '↔'} ${end}`,
      captions: new Set<string>(),
    };
    if (label) relation.captions.add(label);
    for (const note of spec.callouts) {
      if (note.target === id) relation.captions.add(labels.get(note.id) ?? note.label);
    }
    relations.set(key, relation);
  }
  return [...relations.values()].map(({ connection, captions }) =>
    [connection, ...captions].join(' · ')
  );
}
