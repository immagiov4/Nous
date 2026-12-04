import type { Processor } from 'unified';
import { expect, test, vi } from 'vitest';
import { advanceStreamingMarkdown } from '../../../components/shared/streamingMarkdownBlocks.ts';

const { parseMarkdown } = vi.hoisted(() => ({ parseMarkdown: vi.fn() }));
vi.mock('remark-parse', async importOriginal => {
  const { default: attachParser } = await importOriginal<typeof import('remark-parse')>();
  return {
    default: function (this: Processor) {
      attachParser.call(this);
      const parser = this.parser;
      if (!parser) throw new Error('Expected the Markdown parser to be attached');
      this.parser = (source, file) => {
        parseMarkdown(source);
        return parser(source, file);
      };
    },
  };
});

test('completes inline links while leaving later references with their definitions', () => {
  const link = 'Visit [Nous](https://nous.app).';
  const reference = 'Read [the guide].\n\n[the guide]: /guide\n';
  const initial = advanceStreamingMarkdown(`${link}\n\nRead [the guide].\n`);
  expect(initial.completed).toEqual([link]);

  const updated = advanceStreamingMarkdown(`${link}\n\n${reference}`, initial);
  expect(updated.completed).toBe(initial.completed);
  expect(updated.content.slice(updated.tailStart)).toBe(reference);
});

test('does not reparse a long open fence during updates without a new block boundary', () => {
  const opening = 'Intro\n\n```ts\nfirst line\n\nsecond line\n';
  let state = advanceStreamingMarkdown(opening);
  expect(state.completed).toEqual(['Intro']);
  parseMarkdown.mockClear();

  for (let index = 0; index < 80; index++) {
    const updated = advanceStreamingMarkdown(`${state.content}line ${index} of code\n`, state);
    expect(updated.completed).toBe(state.completed);
    expect(updated.tailStart).toBe(state.tailStart);
    state = updated;
  }
  expect(parseMarkdown).not.toHaveBeenCalled();

  const fence = '```';
  const closed = advanceStreamingMarkdown(`${state.content}${fence}\n\nNext paragraph`, state);
  expect(closed.completed).toEqual(['Intro']);
  const next = advanceStreamingMarkdown(`${closed.content}\n`, closed);
  expect(next.completed).toEqual(['Intro', `${state.content.slice(state.tailStart)}${fence}`]);
});
