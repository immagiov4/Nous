export type DiagramSource = { section: string; narration: string };
export type DiagramCitation = { source: keyof DiagramSource; quote: string };
export type DiagramRelationCitation = DiagramCitation &
  ({ form: 'clause'; relation: string } | { form: 'row'; relation: string });

const token = /[\p{L}\p{N}_]/u;
const sentence = new Intl.Segmenter(undefined, { granularity: 'sentence' });
const listJoin = /^(?:e|o|ed|oppure|and|or)$/iu;

export const normalizeDiagramText = (text: string) => text.replaceAll(/\s+/gu, ' ').trim();

function literalOffset(text: string, value: string, start = 0) {
  if (!value) return -1;
  for (
    let offset = text.indexOf(value, start);
    offset >= 0;
    offset = text.indexOf(value, offset + 1)
  ) {
    const end = offset + value.length;
    if (token.test(text[offset - 1] ?? '') || token.test(text[end] ?? '')) continue;
    const insideDecimal = /^\d/u.test(value) && /\d[.,]$/u.test(text.slice(0, offset));
    const truncatedDecimal = /\d$/u.test(value) && /^[.,]\d/u.test(text.slice(end));
    if (!insideDecimal && !truncatedDecimal) return offset;
  }
  return -1;
}

function hasLiteral(text: string, value: string) {
  return (
    Boolean(value) && literalOffset(normalizeDiagramText(text), normalizeDiagramText(value)) >= 0
  );
}

export function citeDiagramText(value: string, evidence: DiagramCitation, source: DiagramSource) {
  return source[evidence.source].includes(evidence.quote) && hasLiteral(evidence.quote, value);
}

function connects(
  clause: string,
  left: string,
  right: string,
  relation: string,
  otherNames: readonly string[]
) {
  const start = literalOffset(clause, left);
  if (start < 0) return false;
  const end = literalOffset(clause, right, start + left.length);
  if (end < 0) return false;
  const bridge = clause.slice(start + left.length, end).trim();
  return (
    bridge === relation &&
    !/[,;.!?]/u.test(bridge) &&
    !otherNames.some(other => hasLiteral(bridge, other))
  );
}

const tableCells = (line: string) =>
  line
    .trim()
    .replaceAll(/^\|\s*|\s*\|$/gu, '')
    .split('|')
    .map(normalizeDiagramText);

function supportsTableRelation(
  quote: string,
  context: string,
  relation: string,
  ends: [string, string]
) {
  const cells = tableCells(quote);
  if (/[\r\n]/u.test(quote) || cells.length < 2) return false;
  const [left, right] = ends.map(end => cells.indexOf(end));
  if (
    left < 0 ||
    right < 0 ||
    left === right ||
    cells.lastIndexOf(ends[0]) !== left ||
    cells.lastIndexOf(ends[1]) !== right
  )
    return false;
  if (Math.abs(left - right) === 2 && cells[Math.min(left, right) + 1] === relation) return true;
  const lines = context.split(/\r?\n/u);
  let header: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (!line.includes('|')) header = [];
    else if (tableCells(line).every(cell => /^:?-+:?$/u.test(cell))) {
      header = tableCells(lines[index - 1] ?? '');
    } else if (
      line.trim() === quote.trim() &&
      (header[left] === relation || header[right] === relation)
    )
      return true;
  }
  return false;
}

export function citeDiagramRelation(
  evidence: DiagramRelationCitation,
  source: DiagramSource,
  ends: readonly [string, string],
  otherNames: readonly string[] = []
) {
  const { quote, relation } = evidence;
  const context = source[evidence.source];
  const left = normalizeDiagramText(ends[0]);
  const right = normalizeDiagramText(ends[1]);
  const phrase = normalizeDiagramText(relation);
  if (!left || !right || left === right || !token.test(phrase) || listJoin.test(phrase))
    return false;
  if (!context.includes(quote)) return false;
  if (evidence.form === 'row') return supportsTableRelation(quote, context, phrase, [left, right]);
  const clause = normalizeDiagramText(quote);
  if (/[;|]/u.test(clause) || [...sentence.segment(clause)].length !== 1) return false;
  const competitors = otherNames.filter(name => name !== left && name !== right);
  return (
    connects(clause, left, right, phrase, competitors) ||
    connects(clause, right, left, phrase, competitors)
  );
}
