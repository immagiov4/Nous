import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

const blockParser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
const blankLine = /\r?\n[\t ]*\r?\n/u;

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

    // Raw HTML can span Markdown nodes, and a later reference definition can change earlier links.
    if (block.type !== 'code' && block.type !== 'math' && /[<[]/u.test(tail.slice(start, end))) {
      break;
    }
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
