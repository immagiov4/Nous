import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import mandatoryPrTests from '../../.github/mandatory-pr-tests.json';

import {
  assertGitHubRendering,
  previewGitHubBody,
  runCli,
  updateGitHubBody,
  validateMarkdownBody,
  verifyGitHubBody,
} from './github-body.mjs';

const testIds = Object.keys(mandatoryPrTests);
const mandatoryTests = `## 🧪 Mandatory tests\n\n${testIds.map(id => `- ${id}: yes — 1 example input`).join('\n')}\n`;
const validBody =
  '**Problem:** The body keeps its paragraphs separate.\n\n**Approach:** Validate structure.\n\n**Result:** Not measured.\n\n- First item\n- Second item\n\n' +
  `## Testing\n\nThe focused test passed.\n\n${mandatoryTests}`;
const validRenderedBody =
  '<p><strong>Problem:</strong> The body keeps its paragraphs separate.</p><p><strong>Approach:</strong> Validate structure.</p><p><strong>Result:</strong> Not measured.</p>' +
  '<ul><li>First item</li><li>Second item</li></ul>' +
  '<h2>Testing</h2><p>The focused test passed.</p><h2>🧪 Mandatory tests</h2>' +
  `<ul>${'<li>1 example input</li>'.repeat(testIds.length)}</ul>`;
const managedSuffix =
  '<!-- This is an auto-generated description by cubic. -->\n\nGenerated review context.\n\n' +
  '<!-- End of auto-generated description by cubic. -->\n\n[Review in Cubic](https://www.cubic.dev/)\n';
const managedRenderedBody =
  `${validRenderedBody}<p>Generated review context.</p>` +
  '<p><a href="https://www.cubic.dev/">Review in Cubic</a></p>';
const temporaryDirectories: string[] = [];
const createBodyFile = async (body = validBody) => {
  const directory = await mkdtemp(join(tmpdir(), 'nous-github-body-test-'));
  temporaryDirectories.push(directory);
  const bodyFile = join(directory, 'body.md');
  await writeFile(bodyFile, body, 'utf8');
  return bodyFile;
};
type RunGhCommand = (args: string[]) => Promise<string>;
const prTarget = { kind: 'pr', number: 42, repository: 'immagiov4/Nous' } as const;
const updatePrBody = (bodyFile: string, runGhCommand: RunGhCommand) =>
  updateGitHubBody({ bodyFile, runGhCommand, ...prTarget });
const verifyPrBody = (bodyFile: string, runGhCommand: RunGhCommand) =>
  verifyGitHubBody({ bodyFile, runGhCommand, ...prTarget });
const issueCodes = (body: string) => new Set(validateMarkdownBody(body).map(issue => issue.code));
const expectIssue = (body: string, code: string) => expect(issueCodes(body)).toContain(code);
afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { force: true, recursive: true });
  }
});
describe('GitHub body Markdown contract', () => {
  test('accepts explicit blocks while leaving literal notation inside code to Remark', () => {
    const bodyWithCode = `${validBody}
Use \`C:\\new\\notes\` as a documented path.

\`\`\`text
Literal \\n stays inside this example.
\`\`\`
`;
    expect(validateMarkdownBody(bodyWithCode)).toEqual([]);
  });
  test('rejects empty, single-line, and literal-newline bodies', () => {
    expectIssue('', 'empty-body');
    expectIssue('Only one physical line', 'missing-newline');
    expectIssue('Only one physical line\n', 'missing-newline');
    expectIssue('## Summary\n\nText\\n## Testing\\n- item\n\nDone.\n', 'literal-newline');
    expectIssue('## Summary\n\n[Text\\nNext](https://example.com)\n', 'literal-newline');
    expect(validateMarkdownBody('## Summary\n\n[Notes](docs\\new\\notes.md)\n')).toEqual([]);
    expectIssue('## Summary\n\n<details>Text\\nNext</details>\n', 'literal-newline');
  });
  test('uses AST blocks without treating ordinary prose as flattened Markdown', () => {
    const ordinaryProse = `${validBody}
Use # tags in GitHub.
Compare old - new behavior, or use option 1) now.
`;
    expect(validateMarkdownBody(ordinaryProse)).toEqual([]);
    expect(
      validateMarkdownBody('## Summary\n\nFirst <span title="Why ## this matters">label</span>.\n')
    ).toEqual([]);
    const flattened = issueCodes(
      '## Summary\n\nDescription ## Testing - [ ] Next task\n\nMore context.\n'
    );
    expect(flattened).toEqual(new Set(['inline-heading', 'inline-list']));
    expect(validateMarkdownBody('> ## Quoted heading\n>\n> - [ ] Quoted task\n')).toEqual([]);
  });
  test('requires blank boundaries after headings and around top-level lists', () => {
    expectIssue('## Summary\nText.\n', 'heading-spacing');
    const listIssues = issueCodes('Text.\n- First\n- Second\n## Next\n\nDone.\n');
    expect(listIssues).toContain('list-spacing-before');
    expect(listIssues).toContain('list-spacing-after');
  });
  test('verifies the rendered heading, paragraph, and list structure', () => {
    const richBody =
      '## Blocks\n\n<h2>Raw heading</h2>\n\n> Quote.\n\n> [!NOTE]\n> Alert.\n\n---\n\n```text\ncode\n```\n\n| A |\n| - |\n| B |\n\n- First.\n\n  Second.\n\n  > [!NOTE]\n  > Nested.\n- Third.\n';
    const richHtml =
      '<h2>Blocks</h2><h2>Raw heading</h2><blockquote><p>Quote.</p></blockquote><div class="markdown-alert"><p>Alert.</p></div><hr><pre><code>code</code></pre>' +
      '<table><tr><th>A</th></tr><tr><td>B</td></tr></table>' +
      '<ul><li><p>First.</p><p>Second.</p><blockquote><p>Nested.</p></blockquote></li><li><p>Third.</p></li></ul>';
    expect(() => assertGitHubRendering(richBody, richHtml)).not.toThrow();
    for (const missing of [
      '<h2',
      '<blockquote',
      '<div class="markdown-alert',
      '<hr',
      '<pre',
      '<table',
      '<ul',
      '<li',
      '<p>Second.',
    ]) {
      expect(() => assertGitHubRendering(richBody, richHtml.replace(missing, '<missing'))).toThrow(
        'GitHub rendering lost Markdown blocks'
      );
    }
    expect(() => assertGitHubRendering('<hr/>\n', '<p>Missing.</p>')).toThrow(
      'GitHub rendering lost Markdown blocks'
    );
  });
});
describe('GitHub body remote lifecycle', () => {
  const realDataYes = '- real-data-e2e: yes — 1 example input';

  test.each([
    [[], 'Missing required argument: --kind'],
    [['--kind', 'pull'], '--kind must be issue|pr'],
  ])('rejects invalid validate kind flags %j', async (flags, message) => {
    const bodyFile = await createBodyFile(validBody.replace(mandatoryTests, ''));
    await expect(runCli(['validate', '--body-file', bodyFile, ...flags])).rejects.toThrow(message);
  });

  test('validates rule exemptions at the chosen base branch commit', async () => {
    const bodyFile = await createBodyFile(
      validBody.replace(
        realDataYes,
        '- real-data-e2e: no — Release documentation — exemption: PROJECT_RULES.md#release-rule'
      )
    );
    const commit = 'd'.repeat(40);
    const runGhCommand = vi.fn<RunGhCommand>(async args => {
      if (args[1] === 'repos/immagiov4/Nous/branches/release')
        return JSON.stringify({ commit: { sha: commit } });
      expect(args[1]).toBe('repos/immagiov4/Nous/contents/PROJECT_RULES.md');
      expect(args).toContain(`ref=${commit}`);
      return '<h2>Release rule</h2><a id="user-content-release-rule" class="anchor"></a>';
    });
    await expect(
      runCli(['validate', '--kind', 'pr', '--base', 'release', '--body-file', bodyFile], {
        runGhCommand,
      })
    ).resolves.toBeUndefined();
  });

  test.each([
    ['missing section', validBody.replace(mandatoryTests, ''), 'Mandatory tests'],
    [
      'hidden section',
      validBody.replace(mandatoryTests, `<details>\n\n${mandatoryTests}\n</details>`),
      'Mandatory tests',
    ],
    ['missing ID', validBody.replace(`${realDataYes}\n`, ''), 'real-data-e2e'],
    [
      'unknown outcome',
      validBody.replace(realDataYes, '- real-data-e2e: maybe — run'),
      'real-data-e2e',
    ],
    ['missing data', validBody.replace(realDataYes, '- real-data-e2e: yes —'), 'real-data-e2e'],
    [
      'missing reason',
      validBody.replace(
        realDataYes,
        '- real-data-e2e: no — — exemption: PROJECT_RULES.md#verification'
      ),
      'real-data-e2e',
    ],
    [
      'missing exemption',
      validBody.replace(realDataYes, '- real-data-e2e: no — no data path changed'),
      'real-data-e2e',
    ],
  ])('locally rejects a declaration with %s before an API call', async (_case, body, message) => {
    const bodyFile = await createBodyFile(body);
    const runGhCommand = vi.fn<RunGhCommand>();
    await expect(
      runCli(['validate', '--kind', 'pr', '--body-file', bodyFile], { runGhCommand })
    ).rejects.toThrow(message);
    expect(runGhCommand).not.toHaveBeenCalled();
  });

  test('rejects a published body without the mandatory section', async () => {
    const body = validBody.replace(mandatoryTests, '');
    const bodyFile = await createBodyFile(body);
    const runGhCommand = vi.fn<RunGhCommand>(async () =>
      JSON.stringify({ body, body_html: validRenderedBody })
    );
    await expect(verifyPrBody(bodyFile, runGhCommand)).rejects.toThrow('Mandatory tests');
    expect(runGhCommand).toHaveBeenCalledOnce();
  });

  const baseSha = 'a'.repeat(40);
  const verifyExemption = async (exemption: string, respond: RunGhCommand) => {
    const body = validBody.replace(
      realDataYes,
      `- real-data-e2e: no — Documentation only — exemption: ${exemption}`
    );
    const bodyFile = await createBodyFile(body);
    return verifyPrBody(bodyFile, args => {
      expect(args).toContain('GET');
      if (args[1] === 'repos/immagiov4/Nous/pulls/42') {
        return Promise.resolve(
          JSON.stringify({ body, body_html: validRenderedBody, base: { sha: baseSha } })
        );
      }
      return respond(args);
    });
  };

  test.each([
    ['verification-prove-it-dont-ask-to-try-it', true],
    ['fenced-example', false],
  ])('checks that rule anchor %s exists in the exact base revision', async (anchor, valid) => {
    const result = verifyExemption(`PROJECT_RULES.md#${anchor}`, async args => {
      expect(args[1]).toBe('repos/immagiov4/Nous/contents/PROJECT_RULES.md');
      expect(args).toContain(`ref=${baseSha}`);
      expect(args).toContain('Accept: application/vnd.github.html+json');
      return (
        '<div class="markdown-heading"><h2>Verification: prove it, don’t ask to try it</h2>' +
        '<a id="user-content-verification-prove-it-dont-ask-to-try-it" class="anchor"></a></div>' +
        '<p>Documentation-only changes need no browser run.</p><pre>## Fenced example</pre>'
      );
    });
    if (valid)
      await expect(result).resolves.toMatchObject({ endpoint: 'repos/immagiov4/Nous/pulls/42' });
    else await expect(result).rejects.toThrow(`PROJECT_RULES.md#${anchor}`);
  });

  test.each([
    ['immagiov4', true],
    ['contributor', false],
  ])('accepts a GitHub approval only from the repository owner (%s)', async (login, valid) => {
    const url = 'https://github.com/immagiov4/Nous/issues/17#issuecomment-25';
    const result = verifyExemption(url, async args => {
      expect(args[1]).toBe('repos/immagiov4/Nous/issues/comments/25');
      return JSON.stringify({
        html_url: url,
        user: { login, type: 'User' },
        body: 'Approved exemption: real-data-e2e for #42',
      });
    });
    if (valid)
      await expect(result).resolves.toMatchObject({ endpoint: 'repos/immagiov4/Nous/pulls/42' });
    else await expect(result).rejects.toThrow(/real-data-e2e.*repository owner/u);
  });

  test.each([
    'Thanks for the update.',
    'Approved exemption: user-flow-e2e for #42',
    'Approved exemption: real-data-e2e for #43',
    '> Approved exemption: real-data-e2e for #42',
    '```text\nApproved exemption: real-data-e2e for #42\n```',
  ])('rejects owner text without the explicit approval for this test and PR: %s', async body => {
    const url = 'https://github.com/immagiov4/Nous/issues/17#issuecomment-25';
    await expect(
      verifyExemption(url, async () =>
        JSON.stringify({
          html_url: url,
          user: { login: 'immagiov4', type: 'User' },
          body,
        })
      )
    ).rejects.toThrow('Approved exemption: real-data-e2e for #42');
  });

  test('local validation binds an owner approval to a numbered PR', async () => {
    const url = 'https://github.com/immagiov4/Nous/issues/17#issuecomment-25';
    const bodyFile = await createBodyFile(
      validBody.replace(realDataYes, `- real-data-e2e: no — Approved — exemption: ${url}`)
    );
    const runGhCommand = vi.fn<RunGhCommand>(async args => {
      if (args[1] === 'repos/immagiov4/Nous/pulls/42') return JSON.stringify({ number: 42 });
      expect(args[1]).toBe('repos/immagiov4/Nous/issues/comments/25');
      return JSON.stringify({
        html_url: url,
        user: { login: 'immagiov4', type: 'User' },
        body: 'Approved exemption: real-data-e2e for #42',
      });
    });
    const flags = ['validate', '--kind', 'pr', '--body-file', bodyFile];
    await expect(runCli(flags, { runGhCommand })).rejects.toThrow('existing PR number');
    expect(runGhCommand).not.toHaveBeenCalled();
    await expect(runCli([...flags, '--number', '42'], { runGhCommand })).resolves.toBeUndefined();
    expect(runGhCommand).toHaveBeenCalledTimes(2);
  });

  test('a fresh verification rejects an approval deleted since the previous check', async () => {
    const url = 'https://github.com/immagiov4/Nous/issues/17#issuecomment-25';
    await expect(
      verifyExemption(url, async () =>
        JSON.stringify({
          html_url: url,
          user: { login: 'immagiov4', type: 'User' },
          body: 'Approved exemption: real-data-e2e for #42',
        })
      )
    ).resolves.toMatchObject({ endpoint: 'repos/immagiov4/Nous/pulls/42' });
    await expect(
      verifyExemption(url, async () => {
        throw new Error('HTTP 404');
      })
    ).rejects.toThrow(/real-data-e2e.*HTTP 404/u);
  });

  test.each([
    ['pull/17#discussion_r25', 'pulls/comments/25'],
    ['pull/17#pullrequestreview-25', 'pulls/17/reviews/25'],
  ])('checks the canonical owner approval URL for %s', async (path, endpoint) => {
    const url = `https://github.com/immagiov4/Nous/${path}`;
    const response = {
      html_url: url,
      user: { login: 'immagiov4', type: 'User' },
      body: 'Approved exemption: real-data-e2e for #42',
    };
    await expect(
      verifyExemption(url, async args => {
        expect(args[1]).toBe(`repos/immagiov4/Nous/${endpoint}`);
        return JSON.stringify(response);
      })
    ).resolves.toMatchObject({ endpoint: 'repos/immagiov4/Nous/pulls/42' });
    await expect(
      verifyExemption(url, async () =>
        JSON.stringify({ ...response, html_url: url.replace('/17#', '/18#') })
      )
    ).rejects.toThrow('Link directly');
  });

  test('previews an immutable file snapshot through GitHub rendering', async () => {
    const bodyFile = await createBodyFile();
    let snapshotBody = '';
    const runGhCommand = vi.fn<(args: string[]) => Promise<string>>(async args => {
      const bodyArgument = args.find(argument => argument.startsWith('text=@'));
      if (!bodyArgument) throw new Error('Expected a Markdown snapshot.');
      snapshotBody = await readFile(bodyArgument.slice('text=@'.length), 'utf8');
      await writeFile(bodyFile, 'Changed after snapshot.\n', 'utf8');
      return validRenderedBody;
    });
    await expect(
      previewGitHubBody({ bodyFile, repository: 'immagiov4/Nous', runGhCommand })
    ).resolves.toEqual({ htmlLength: Buffer.byteLength(validRenderedBody, 'utf8') });
    expect(snapshotBody).toBe(validBody);
    expect(runGhCommand).toHaveBeenCalledWith([
      'api',
      'markdown',
      '--method',
      'POST',
      '--header',
      'X-GitHub-Api-Version: 2022-11-28',
      '--field',
      expect.stringMatching(/^text=@.+nous-github-body-preview-.+body\.md$/u),
      '--field',
      'mode=gfm',
      '--field',
      'context=immagiov4/Nous',
    ]);
  });
  test('uploads one snapshot, preserves the managed suffix, then verifies raw and rendered data', async () => {
    const staleLocalSuffix = managedSuffix.replace(
      'Generated review context.',
      'Stale local review context.'
    );
    const bodyFile = await createBodyFile(`${validBody.trimEnd()}\n\n${staleLocalSuffix}`);
    let remoteBody = `${validBody.trimEnd()}\n\n${managedSuffix}`;
    let uploadedBody = '';
    let patchCount = 0;
    const runGhCommand = vi.fn<(args: string[]) => Promise<string>>(async args => {
      if (args[1] === 'markdown') {
        await writeFile(bodyFile, 'Changed after snapshot.\n', 'utf8');
        return managedRenderedBody;
      }
      if (args.includes('PATCH')) {
        const bodyArgument = args.find(argument => argument.startsWith('body=@'));
        if (!bodyArgument) throw new Error('Expected a body file argument.');
        uploadedBody = await readFile(bodyArgument.slice('body=@'.length), 'utf8');
        remoteBody = uploadedBody;
        patchCount += 1;
        return '';
      }
      return JSON.stringify({ body: remoteBody, body_html: managedRenderedBody });
    });

    await expect(updatePrBody(bodyFile, runGhCommand)).resolves.toMatchObject({
      endpoint: 'repos/immagiov4/Nous/pulls/42',
    });
    expect(uploadedBody).toBe(`${validBody.trimEnd()}\n\n${managedSuffix}`);
    expect(patchCount).toBe(1);
  });
  test('rejects a collapsed GitHub preview before PATCH', async () => {
    const bodyFile = await createBodyFile();
    const runGhCommand = vi.fn<(args: string[]) => Promise<string>>(async args => {
      if (args[1] === 'markdown') return '<p>Collapsed.</p>';
      if (args.includes('PATCH')) throw new Error('PATCH must not run.');
      return JSON.stringify({ body: validBody, body_html: validRenderedBody });
    });

    await expect(updatePrBody(bodyFile, runGhCommand)).rejects.toThrow(
      'GitHub rendering lost Markdown blocks'
    );
    expect(runGhCommand.mock.calls.some(([args]) => args.includes('PATCH'))).toBe(false);
  });

  test('aborts before PATCH when the remote body changes during preflight', async () => {
    const bodyFile = await createBodyFile();
    let getCount = 0;
    const runGhCommand = vi.fn<(args: string[]) => Promise<string>>(async args => {
      if (args[1] === 'markdown') return validRenderedBody;
      if (args.includes('PATCH')) throw new Error('PATCH must not run.');
      getCount += 1;
      const body = getCount === 1 ? validBody : validBody.replace('focused', 'remote');
      return JSON.stringify({ body, body_html: validRenderedBody });
    });

    await expect(updatePrBody(bodyFile, runGhCommand)).rejects.toThrow(
      'GitHub body changed during update'
    );
    expect(runGhCommand.mock.calls.some(([args]) => args.includes('PATCH'))).toBe(false);
  });

  test('rejects incomplete or structurally ambiguous managed markers before mutation', async () => {
    const bodyFile = await createBodyFile();
    const unsafeBodies = [
      `${validBody}\n<!-- This is an auto-generated description by cubic. -->`,
      `${validBody}\n> <!-- This is an auto-generated description by cubic. -->\n> text\n> <!-- End of auto-generated description by cubic. -->`,
      `${validBody}\n<!-- This is an auto-generated description by cubic. --><!-- End of auto-generated description by cubic. -->`,
    ];

    for (const remoteBody of unsafeBodies) {
      const runGhCommand = vi
        .fn()
        .mockResolvedValue(JSON.stringify({ body: remoteBody, body_html: validRenderedBody }));
      await expect(updatePrBody(bodyFile, runGhCommand)).rejects.toThrow(
        'managed pull request body markers are incomplete'
      );
      expect(runGhCommand).toHaveBeenCalledTimes(1);
    }

    const unclosedFenceFile = await createBodyFile(`${validBody}\n\`\`\`text\nUnclosed fence\n`);
    const remoteBody = `${validBody.trimEnd()}\n\n${managedSuffix}`;
    const runGhCommand = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ body: remoteBody, body_html: managedRenderedBody }));
    await expect(updatePrBody(unclosedFenceFile, runGhCommand)).rejects.toThrow(
      'managed pull request body suffix was absorbed'
    );
    expect(runGhCommand).toHaveBeenCalledTimes(1);
  });

  test('fails verification when the remote raw body differs from the file', async () => {
    const bodyFile = await createBodyFile();
    const runGhCommand = vi
      .fn()
      .mockResolvedValueOnce(
        JSON.stringify({
          body: `${validBody.trimEnd()}\n\n${managedSuffix}`,
          body_html: managedRenderedBody,
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          body: validBody.replace('focused test passed', 'remote body changed'),
          body_html: validRenderedBody,
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          body: validBody.trimEnd(),
          body_html: validRenderedBody,
        })
      );

    await expect(verifyPrBody(bodyFile, runGhCommand)).resolves.toMatchObject({
      endpoint: 'repos/immagiov4/Nous/pulls/42',
    });

    await expect(verifyPrBody(bodyFile, runGhCommand)).rejects.toThrow(
      'GitHub raw body does not match'
    );

    await expect(verifyPrBody(bodyFile, runGhCommand)).rejects.toThrow(
      'GitHub raw body does not match'
    );
  });

  test('rejects unsupported targets and pull requests passed as issues before mutation', async () => {
    const bodyFile = await createBodyFile();
    const unsupportedRun = vi.fn();
    await expect(
      updateGitHubBody({
        bodyFile,
        kind: 'discussion',
        number: 42,
        repository: 'immagiov4/Nous',
        runGhCommand: unsupportedRun,
      })
    ).rejects.toThrow('--kind must be issue|pr');
    expect(unsupportedRun).not.toHaveBeenCalled();

    const issueRun = vi.fn<(args: string[]) => Promise<string>>().mockResolvedValue(
      JSON.stringify({
        body: validBody,
        body_html: validRenderedBody,
        pull_request: { url: 'https://api.github.test/pulls/42' },
      })
    );
    await expect(
      updateGitHubBody({
        bodyFile,
        kind: 'issue',
        number: 42,
        repository: 'immagiov4/Nous',
        runGhCommand: issueRun,
      })
    ).rejects.toThrow('is a pull request');
    expect(issueRun).toHaveBeenCalledTimes(1);
  });
});
