import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

const blockParser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
const blankLine = /\r?\n[\t ]*\r?\n/u;
const blockLookahead = /(?:^|\n)[\t ]*\r?\n[\t ]*[^\t \r\n][^\n]*\n/u;
const documentScopedNodes = new Set([
  'definition',
  'footnoteDefinition',
  'footnoteReference',
  'html',
  'imageReference',
  'linkReference',
]);

interface MarkdownNode {
  readonly type: string;
  readonly value?: string;
  readonly children?: readonly MarkdownNode[];
}

const needsDocumentContext = (node: MarkdownNode): boolean =>
  documentScopedNodes.has(node.type) ||
  // Without a definition, a reference is parsed as literal text until more Markdown arrives.
  (node.type === 'text' && (node.value?.includes('[') ?? false)) ||
  (node.children?.some(needsDocumentContext) ?? false);

const hasNewBlockLookahead = (content: string, previousLength: number): boolean => {
  if (content.indexOf('\n', previousLength) === -1) return false;
  const previousLineEnd = content.lastIndexOf('\n', previousLength - 1);
  const lookbehindStart =
    previousLineEnd > 0 ? content.lastIndexOf('\n', previousLineEnd - 1) + 1 : 0;
  // The incomplete line at the previous flush may follow a blank line already in the tail.
  return blockLookahead.test(content.slice(lookbehindStart));
};

interface StreamingMarkdownBlocks {
  readonly content: string;
  readonly completed: readonly string[];
  readonly tailStart: number;
}

export const advanceStreamingMarkdown = (
  content: string,
  previous?: StreamingMarkdownBlocks
): StreamingMarkdownBlocks => {
  const append = previous && content.startsWith(previous.content) ? previous : undefined;
  const tailStart = append?.tailStart ?? 0;
  const previousBlocks = append?.completed ?? [];
  if (append && !hasNewBlockLookahead(content, append.content.length)) {
    return { content, completed: previousBlocks, tailStart };
  }
  const tail = content.slice(tailStart);
  if (!blankLine.test(tail)) return { content, completed: previousBlocks, tailStart };

  const { children } = blockParser.parse(tail);
  const completed: string[] = [];
  let cursor = 0;

  for (let index = 0; index + 1 < children.length; index += 1) {
    const block = children[index];
    const start = block.position?.start.offset;
    const end = block.position?.end.offset;
    const nextStart = children[index + 1].position?.start.offset;
    if (start === undefined || end === undefined || nextStart === undefined) break;

    if (needsDocumentContext(block)) break;
    // Wait for a blank separator and a full next line before treating the block as closed.
    if (!blankLine.test(tail.slice(end, nextStart)) || tail.indexOf('\n', nextStart) === -1)
      continue;

    completed.push(tail.slice(cursor, end));
    cursor = tail.lastIndexOf('\n', nextStart - 1) + 1;
  }

  return {
    content,
    completed: completed.length ? [...previousBlocks, ...completed] : previousBlocks,
    tailStart: tailStart + cursor,
  };
};
