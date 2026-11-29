import { checkGraphSpec, GraphSpecSchema } from '@shared/lessonStudios/graphSpec';

const symbolicPath =
  /(?:^|[.\n])\s*[•-]?\s*(?:cammino\s*:\s*sequenza di nodi|path\s*:\s*sequence of nodes)\s*[<⟨]\s*(?<stem>[a-z])_?0\s*,\s*\k<stem>_?1\s*,\s*(?:\.{3}|…)\s*,\s*\k<stem>_?k\s*[>⟩]\s*(?:dove\s+il|where\s+the)\s+/iu;
const rootLevel = /(?:livello della radice\s+(?:è|vale)|level of the root\s+is)\s+0(?!\d|[.,]\d)/iu;

/** A declared root and a symbolic parent chain provide a concrete, engine-supported relation. */
export function claimsSymbolicRootedPath(section: string) {
  const source = section.normalize('NFKC');
  const path = symbolicPath.exec(source);
  const stem = path?.groups?.stem;
  if (!path || !stem || !rootLevel.test(source)) return false;

  const parent = String.raw`(?:nodo|node)\s+${stem}_?i\s+(?:è padre del nodo|is (?:the )?parent of (?:the )?node)`;
  const child = String.raw`\s+${stem}_?i\s*\+\s*1\s*,?\s*(?:per|for)\s+0\s*(?:≤|<=|)\s*i\s*<\s*k(?:[.\n]|$)`;
  const relation = new RegExp(`^${parent}${child}`, 'iu');
  if (!relation.test(source.slice(path.index + path[0].length))) return false;

  const spec = GraphSpecSchema.safeParse({
    title: 'Rooted path',
    layout: 'tree',
    relation: 'containment',
    nodes: [
      { id: 'root', label: `${stem}0` },
      { id: 'child', label: `${stem}1` },
    ],
    edges: [{ from: 'root', to: 'child', directed: true }],
    beats: [{ event: 'highlight-path', nodes: ['root', 'child'] }],
  });
  if (!spec.success) return false;
  checkGraphSpec(spec.data);
  return true;
}
