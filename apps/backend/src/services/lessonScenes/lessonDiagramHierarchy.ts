import { checkGraphSpec, GraphSpecSchema } from '@shared/lessonStudios/graphSpec';

const symbolicPath =
  /[<⟨]\s*(?<stem>[a-z])_?0\s*,\s*\k<stem>_?1\s*,\s*(?:\.{3}|…)\s*,\s*\k<stem>_?k\s*[>⟩]/iu;
const rootLevel = /(?:livello della radice\s+(?:è|vale)|level of the root\s+is)\s+0(?!\d|[.,]\d)/iu;

/** A declared root and a symbolic parent chain provide a concrete, engine-supported relation. */
export function claimsSymbolicRootedPath(section: string) {
  const source = section.normalize('NFKC').replaceAll(/\s+/gu, ' ');
  const stem = source.match(symbolicPath)?.groups?.stem;
  if (!stem || !rootLevel.test(source)) return false;

  const parent = `(?:nodo|node)\\s+${stem}_?i\\s+(?:è padre del nodo|is (?:the )?parent of (?:the )?node)`;
  const child = `\\s+${stem}_?i\\s*\\+\\s*1\\b`;
  if (!new RegExp(parent + child, 'iu').test(source)) return false;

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
