import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

const GITHUB_API_VERSION = '2022-11-28';
const GITHUB_FULL_MEDIA_TYPE = 'application/vnd.github.full+json';
const GITHUB_BODY_RESOURCES = Object.freeze({ issue: 'issues', pr: 'pulls' });
const GITHUB_BODY_KIND_USAGE = Object.keys(GITHUB_BODY_RESOURCES).join('|');
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const LITERAL_NEWLINE_PATTERN = /\\(?:r\\n|n)/gu;
const INLINE_HEADING_PATTERN = /\S[ \t]+#{2,6}(?:[ \t]+\S|[ \t]*$)/u;
const INLINE_TASK_ITEM_PATTERN = /\S[ \t]+(?:[-+*]|\d{1,9}[.)])[ \t]+\[[ xX]\][ \t]+\S/u;
const GITHUB_ALERT_PATTERN = /^\[!(?:CAUTION|IMPORTANT|NOTE|TIP|WARNING)\](?:\n|$)/u;
const RENDERED_GITHUB_ALERT_PATTERN =
  /<div(?=[\s>])[^>]*\bclass=(["'])[^"']*\bmarkdown-alert\b[^"']*\1/giu;
const PROTECTED_AST_TYPES = new Set('code definition image imageReference inlineCode'.split(' '));
const MANAGED_PR_SUFFIX_START = '<!-- This is an auto-generated description by cubic. -->';
const MANAGED_PR_SUFFIX_END = '<!-- End of auto-generated description by cubic. -->';
const MANDATORY_TESTS_HEADING = '🧪 Mandatory tests';
const RULE_REFERENCE_PATTERN = /^(PROJECT_RULES\.md|AGENTS\.md)#([\p{L}\p{M}\p{N}_-]+)$/u;
const mandatoryTests = JSON.parse(
  readFileSync(new URL('../../.github/mandatory-pr-tests.json', import.meta.url), 'utf8')
);
const DEFAULT_REPOSITORY = 'immagiov4/Nous';
const markdownParser = unified().use(remarkParse).use(remarkGfm).freeze();

const normalizeLineEndings = body => body.replace(/\r\n?/gu, '\n');
const issue = (code, line, message) => ({ code, line, message });
const nodeOffset = (node, boundary) => node.position?.[boundary]?.offset;
const isGitHubAlert = node =>
  GITHUB_ALERT_PATTERN.test(node.children?.[0]?.children?.[0]?.value ?? '');
const walkAst = (root, visitor) => {
  const pending = [{ listAncestor: undefined, node: root, parent: undefined }];
  while (pending.length > 0) {
    const { listAncestor, node, parent } = pending.pop();
    visitor(node, parent, listAncestor);
    const children = node.children ?? [];
    const childListAncestor = node.type === 'list' ? node : listAncestor;
    for (let index = children.length - 1; index >= 0; index -= 1) {
      pending.push({ listAncestor: childListAncestor, node: children[index], parent: node });
    }
  }
};
const parseMarkdown = body => markdownParser.parse(normalizeLineEndings(body));
const maskRange = (characters, start, end) => {
  for (let index = start; index < end; index += 1) {
    if (characters[index] !== '\n') characters[index] = ' ';
  }
};
const maskOutsideDirectChildren = (characters, node) => {
  const start = nodeOffset(node, 'start');
  const end = nodeOffset(node, 'end');
  if (start === undefined || end === undefined) return;
  let cursor = start;
  for (const child of node.children ?? []) {
    const childStart = nodeOffset(child, 'start');
    const childEnd = nodeOffset(child, 'end');
    if (childStart === undefined || childEnd === undefined) continue;
    maskRange(characters, cursor, childStart);
    cursor = childEnd;
  }
  maskRange(characters, cursor, end);
};
const sourceWithoutProtectedMarkdown = (body, root, maskHtml = false) => {
  const characters = body.split('');
  walkAst(root, node => {
    if (node.type === 'link' || node.type === 'linkReference') {
      maskOutsideDirectChildren(characters, node);
      return;
    }
    if (!PROTECTED_AST_TYPES.has(node.type) && !(maskHtml && node.type === 'html')) return;
    const start = nodeOffset(node, 'start');
    const end = nodeOffset(node, 'end');
    if (start !== undefined && end !== undefined) maskRange(characters, start, end);
  });
  return characters.join('');
};
const collectVisibleStructureIssues = (body, root) => {
  const searchableBody = sourceWithoutProtectedMarkdown(body, root);
  const inlineStructureBody = sourceWithoutProtectedMarkdown(body, root, true);
  const issues = [];
  let line = 1;
  let previousOffset = 0;
  for (const match of searchableBody.matchAll(LITERAL_NEWLINE_PATTERN)) {
    line += searchableBody.slice(previousOffset, match.index).split('\n').length - 1;
    previousOffset = match.index;
    issues.push(
      issue(
        'literal-newline',
        line,
        String.raw`Replace the literal \n or \r\n separator with a real line break.`
      )
    );
  }
  walkAst(root, node => {
    const start = nodeOffset(node, 'start');
    const end = nodeOffset(node, 'end');
    if (node.type !== 'paragraph' || start === undefined || end === undefined) return;
    for (const [index, text] of inlineStructureBody.slice(start, end).split('\n').entries()) {
      const sourceLine = node.position.start.line + index;
      if (INLINE_HEADING_PATTERN.test(text)) {
        issues.push(
          issue('inline-heading', sourceLine, 'Start each Markdown heading on its own line.')
        );
      }
      if (INLINE_TASK_ITEM_PATTERN.test(text)) {
        issues.push(
          issue('inline-list', sourceLine, 'Start each Markdown task-list item on its own line.')
        );
      }
    }
  });
  return issues;
};
const collectRootBlockSpacingIssues = (root, lines) => {
  const issues = [];
  for (const node of root.children ?? []) {
    const startLine = node.position?.start.line;
    const endLine = node.position?.end.line;
    if (startLine === undefined || endLine === undefined) continue;

    if (node.type === 'heading' && lines[endLine]?.trim()) {
      issues.push(
        issue('heading-spacing', endLine, 'Add a blank line after the Markdown heading.')
      );
    }
    if (node.type !== 'list') continue;
    if (startLine > 1 && lines[startLine - 2]?.trim()) {
      issues.push(
        issue('list-spacing-before', startLine, 'Add a blank line before the Markdown list.')
      );
    }
    if (lines[endLine]?.trim()) {
      issues.push(
        issue('list-spacing-after', endLine, 'Add a blank line after the Markdown list.')
      );
    }
  }
  return issues;
};
export const validateMarkdownBody = body => {
  const normalizedBody = normalizeLineEndings(body);
  if (!normalizedBody.trim()) {
    return [issue('empty-body', 1, 'The Markdown body must not be empty.')];
  }

  const root = parseMarkdown(normalizedBody);
  const missingNewlineIssues = normalizedBody.trim().includes('\n')
    ? []
    : [issue('missing-newline', 1, 'Use real line breaks to structure the Markdown body.')];
  return [
    ...missingNewlineIssues,
    ...collectVisibleStructureIssues(normalizedBody, root),
    ...collectRootBlockSpacingIssues(root, normalizedBody.split('\n')),
  ];
};
const REPORT_WORD_LIMIT = 200;
const REPORT_LABELS = ['Problem:', 'Approach:', 'Result:'];

// Mask collapsed content using parsed HTML nodes, so examples in code stay visible.
const expandedReport = body => {
  const characters = body.split('');
  let depth = 0;
  let hiddenStart;
  walkAst(parseMarkdown(body), node => {
    if (node.type !== 'html') return;
    const start = nodeOffset(node, 'start');
    const end = nodeOffset(node, 'end');
    for (const match of node.value.matchAll(/<!--[\s\S]*?-->|<\/?details\b[^>]*>/giu)) {
      const offset = start + match.index;
      if (match[0].startsWith('<!--')) {
        maskRange(characters, offset, offset + match[0].length);
      } else if (/^<details\b/iu.test(match[0])) {
        if (depth === 0) hiddenStart = offset;
        depth += 1;
      } else if (depth > 0) {
        depth -= 1;
        if (depth === 0) maskRange(characters, hiddenStart, offset + match[0].length);
      }
    }
    if (depth > 0 && end === body.length) maskRange(characters, hiddenStart, end);
  });
  if (depth > 0) maskRange(characters, hiddenStart, body.length);
  return characters.join('');
};
const reportText = root => {
  const words = [];
  walkAst(root, node => {
    if (['text', 'inlineCode', 'code'].includes(node.type)) words.push(node.value);
    if (['image', 'imageReference'].includes(node.type)) words.push(node.alt ?? '');
    if (node.type === 'html') words.push(node.value.replace(/<[^>]*>/gu, ' '));
  });
  return words.join(' ');
};
export const countVisibleWords = body =>
  reportText(parseMarkdown(expandedReport(normalizeLineEndings(body)))).match(
    /[\p{L}\p{N}]+(?:['’_-][\p{L}\p{N}]+)*/gu
  )?.length ?? 0;

const mandatoryTestGuidance = id =>
  `Use \`- ${id}: yes — <data used>\` or \`- ${id}: no — <reason> — exemption: <rules-file#anchor or owner approval URL>\`.`;
const hasDescription = text => /[\p{L}\p{N}]/u.test(reportText(parseMarkdown(text)));

const readMandatoryTestLines = (sectionBlocks, lines, issues) => {
  const declarations = new Map();
  for (const list of sectionBlocks) {
    if (list.type !== 'list' || list.ordered) continue;
    for (const item of list.children) {
      const line = item.position.start.line;
      const source = lines[line - 1].trimStart();
      const colon = source.indexOf(':');
      if (!source.startsWith('-') || colon < 0) continue;
      const id = source.slice(1, colon).trim();
      if (!Object.hasOwn(mandatoryTests, id)) continue;
      if (declarations.has(id)) {
        issues.push(
          issue(
            'duplicate-mandatory-test',
            line,
            `Declare ${id} once. ${mandatoryTestGuidance(id)}`
          )
        );
        continue;
      }
      declarations.set(id, { declaration: source.slice(colon + 1).trim(), line });
    }
  }
  return declarations;
};

const mandatoryTestDeclarations = (blocks, visible, issues) => {
  const sections = blocks.filter(
    node =>
      node.type === 'heading' && node.depth === 2 && reportText(node) === MANDATORY_TESTS_HEADING
  );
  const testIds = Object.keys(mandatoryTests);
  if (sections.length !== 1) {
    issues.push(
      issue(
        'mandatory-tests',
        1,
        `Include one visible ## ${MANDATORY_TESTS_HEADING} section with ${testIds.join(', ')}. ${mandatoryTestGuidance(testIds[0])}`
      )
    );
    return [];
  }
  const section = sections[0];
  const start = blocks.indexOf(section) + 1;
  const end = blocks.findIndex(
    (node, index) => index >= start && node.type === 'heading' && node.depth <= section.depth
  );
  const declarations = readMandatoryTestLines(
    blocks.slice(start, end < 0 ? undefined : end),
    visible.split('\n'),
    issues
  );
  return testIds.flatMap(id => {
    const entry = declarations.get(id);
    const outcome = /^(yes|no)[ \t]*[—–-]/iu.exec(entry?.declaration ?? '');
    if (outcome) {
      const description = entry.declaration.slice(outcome[0].length).trim();
      if (outcome[1].toLowerCase() === 'yes' && hasDescription(description)) return [];
      if (outcome[1].toLowerCase() === 'no') {
        const marker = /[—–-][ \t]*exemption[ \t]*:/iu.exec(description);
        if (marker && hasDescription(description.slice(0, marker.index))) {
          const reference = description.slice(marker.index + marker[0].length).trim();
          if (reference)
            return [
              {
                id,
                line: entry.line,
                reference: reference.replace(/^<([^<>]+)>$|^`([^`]+)`$/u, '$1$2'),
              },
            ];
        }
      }
    }
    issues.push(
      issue(
        'mandatory-test-declaration',
        entry?.line ?? section.position.start.line,
        `${id} (${mandatoryTests[id]}) needs a valid declaration. ${mandatoryTestGuidance(id)}`
      )
    );
    return [];
  });
};

const inspectChangeReport = body => {
  const visible = expandedReport(normalizeLineEndings(body));
  const root = parseMarkdown(visible);
  const blocks = root.children.filter(node => node.type !== 'html' || node.value.trim());
  const labels = REPORT_LABELS;
  const validOpening = labels.every((label, index) => {
    const block = blocks[index];
    const first = block?.children?.[0];
    return (
      block?.type === 'paragraph' &&
      first?.type === 'strong' &&
      reportText(first) === label &&
      (index === 2 || reportText({ children: block.children.slice(1) }).trim().length > 0)
    );
  });
  const issues = validOpening
    ? []
    : [
        issue(
          'opening',
          1,
          `Open with ${labels.map(label => `**${label}**`).join(' / ')} in that order, each as its own paragraph.`
        ),
      ];
  {
    const testingIndex = blocks.findIndex(
      node =>
        node.type === 'heading' &&
        node.depth === 2 &&
        ['Testing', '🧪 Testing'].includes(reportText(node))
    );
    if (
      testingIndex < 0 ||
      !blocks[testingIndex + 1] ||
      blocks[testingIndex + 1].type === 'heading'
    )
      issues.push(
        issue('testing', 1, 'Include a visible ## 🧪 Testing section with test and CI status.')
      );
    const end = blocks.findIndex((node, index) => index > 2 && node.type === 'heading');
    const resultText = reportText({ children: blocks.slice(2, end < 0 ? undefined : end) });
    if (validOpening && !resultText.slice(labels[2].length).trim())
      issues.push(issue('result-empty', 1, 'Describe the visible result in Result.'));
  }
  if (blocks.some(node => node.type === 'heading' && reportText(node) === 'Sonar merge decision'))
    issues.push(
      issue(
        'sonar-section',
        1,
        'Put CI and SonarCloud status on one line in Testing, rather than a separate Sonar merge decision section.'
      )
    );
  const count = countVisibleWords(body);
  if (count > REPORT_WORD_LIMIT)
    issues.push(
      issue(
        'visible-word-limit',
        1,
        `${count} visible words; maximum ${REPORT_WORD_LIMIT}. Cut words, or move supporting evidence (not process notes) into <details>.`
      )
    );
  const authorBody = bodyWithoutManagedPrSuffix(body);
  const authorBlocks = blocks.filter(node => nodeOffset(node, 'start') < authorBody.length);
  const exemptions = mandatoryTestDeclarations(authorBlocks, visible, issues);
  return { issues, exemptions };
};

/** Validate PR body structure before resolving any exemption against GitHub. */
export const validateChangeReport = body => inspectChangeReport(body).issues;

export const formatValidationIssues = (issues, bodyFile = 'body.md') =>
  issues.map(({ line, message }) => `${bodyFile}:${line}: ${message}`).join('\n');
const assertValidMarkdownBody = (body, bodyFile, kind) => {
  const report = kind === 'pr' ? inspectChangeReport(body) : { issues: [], exemptions: [] };
  const issues = [...validateMarkdownBody(body), ...report.issues];
  if (issues.length > 0) throw new Error(formatValidationIssues(issues, bodyFile));
  return report.exemptions;
};
const expectedRenderedTags = body => {
  const root = parseMarkdown(body);
  const counts = new Map();
  const increment = (tag, amount = 1) => counts.set(tag, (counts.get(tag) ?? 0) + amount);
  walkAst(root, (node, parent, listAncestor) => {
    const looseList =
      listAncestor?.spread || listAncestor?.children.some(listItem => listItem.spread);
    if (node.type === 'paragraph' && (parent?.type !== 'listItem' || looseList)) {
      increment('p');
    }
    if (node.type === 'heading') increment(`h${node.depth}`);
    if (node.type === 'listItem') increment('li');
    if (node.type === 'list') increment(node.ordered ? 'ol' : 'ul');
    if (node.type === 'table') increment(node.type);
    if (node.type === 'blockquote')
      increment(parent?.type === 'root' && isGitHubAlert(node) ? 'div.markdown-alert' : node.type);
    if (node.type === 'code') increment('pre');
    if (node.type === 'thematicBreak') increment('hr');
  });
  walkAst(root, node => {
    if (node.type !== 'html') return;
    for (const tag of 'blockquote h1 h2 h3 h4 h5 h6 hr li ol p pre table ul'.split(' ')) {
      increment(tag, renderedTagCount(node.value, tag));
    }
  });
  return counts;
};
const renderedTagCount = (renderedHtml, tag) =>
  tag === 'div.markdown-alert'
    ? [...renderedHtml.matchAll(RENDERED_GITHUB_ALERT_PATTERN)].length
    : [...renderedHtml.matchAll(new RegExp(String.raw`<${tag}(?=[\s/>])`, 'giu'))].length;
export const assertGitHubRendering = (body, renderedHtml) => {
  if (!renderedHtml.trim()) throw new Error('GitHub returned an empty rendered body.');
  for (const [tag, expectedCount] of expectedRenderedTags(body)) {
    const actualCount = renderedTagCount(renderedHtml, tag);
    if (actualCount < expectedCount) {
      throw new Error(
        `GitHub rendering lost Markdown blocks: expected ${expectedCount} <${tag}>, received ${actualCount}.`
      );
    }
  }
};
const runProcess = (command, args, cwd) =>
  new Promise((resolveProcess, rejectProcess) => {
    const child = spawn(command, args, { cwd, shell: false, windowsHide: true });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.on('error', rejectProcess);
    child.on('close', exitCode => {
      if (exitCode === 0) {
        resolveProcess(Buffer.concat(stdout).toString('utf8'));
        return;
      }
      const detail = Buffer.concat(stderr).toString('utf8').trim();
      const detailSuffix = detail ? `: ${detail}` : '.';
      rejectProcess(new Error(`gh api failed with exit code ${exitCode}${detailSuffix}`));
    });
  });

export const runGh = (args, cwd) => runProcess('gh', args, cwd);

const validateRepository = repository => {
  if (!REPOSITORY_PATTERN.test(repository)) {
    throw new TypeError('--repo must use the owner/repository form.');
  }
  return repository;
};

const validateNumber = value => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new TypeError('--number must be a positive integer.');
  }
  return number;
};

const validateKind = kind => {
  if (!Object.hasOwn(GITHUB_BODY_RESOURCES, kind)) {
    throw new TypeError(`--kind must be ${GITHUB_BODY_KIND_USAGE}.`);
  }
  return kind;
};

const endpointFor = ({ kind, number, repository }) => {
  const validKind = validateKind(kind);
  return `repos/${validateRepository(repository)}/${GITHUB_BODY_RESOURCES[validKind]}/${validateNumber(number)}`;
};

const readGitHub = ({ endpoint, runGhCommand, accept = 'application/vnd.github+json', ref }) =>
  runGhCommand([
    'api',
    endpoint,
    '--method',
    'GET',
    '--header',
    `Accept: ${accept}`,
    '--header',
    `X-GitHub-Api-Version: ${GITHUB_API_VERSION}`,
    ...(ref ? ['--field', `ref=${ref}`] : []),
  ]);

const fetchRemoteBody = async ({ endpoint, runGhCommand }) => {
  const response = await readGitHub({ endpoint, runGhCommand, accept: GITHUB_FULL_MEDIA_TYPE });
  const remote = JSON.parse(response);
  if (
    !remote ||
    typeof remote !== 'object' ||
    (remote.body !== null && typeof remote.body !== 'string') ||
    (remote.body_html !== null && typeof remote.body_html !== 'string')
  ) {
    throw new TypeError('GitHub did not return both raw and rendered body representations.');
  }
  return { ...remote, body: remote.body ?? '', body_html: remote.body_html ?? '' };
};

const assertRemoteKind = (remote, kind, number) => {
  if (kind === 'issue' && Object.hasOwn(remote, 'pull_request')) {
    throw new TypeError(`GitHub issue #${number} is a pull request; use --kind pr.`);
  }
};

const managedPrSuffix = body => {
  const normalizedBody = normalizeLineEndings(body);
  const root = parseMarkdown(normalizedBody);
  const children = root.children ?? [];
  const occurrenceCount = (value, marker) => value.split(marker).length - 1;
  let activeStartCount = 0;
  let activeEndCount = 0;
  walkAst(root, node => {
    if (node.type !== 'html') return;
    activeStartCount += occurrenceCount(node.value, MANAGED_PR_SUFFIX_START);
    activeEndCount += occurrenceCount(node.value, MANAGED_PR_SUFFIX_END);
  });
  if (activeStartCount === 0 && activeEndCount === 0) return undefined;

  const markerIndexes = marker =>
    children.flatMap((node, index) =>
      node.type === 'html' && node.value.trim() === marker ? [index] : []
    );
  const startIndexes = markerIndexes(MANAGED_PR_SUFFIX_START);
  const endIndexes = markerIndexes(MANAGED_PR_SUFFIX_END);
  if (
    activeStartCount !== 1 ||
    activeEndCount !== 1 ||
    startIndexes.length !== 1 ||
    endIndexes.length !== 1 ||
    startIndexes[0] >= endIndexes[0]
  ) {
    throw new Error('The managed pull request body markers are incomplete or ambiguous.');
  }
  const suffixStart = nodeOffset(children[startIndexes[0]], 'start');
  if (suffixStart === undefined) {
    throw new Error('The managed pull request body start marker has no source position.');
  }
  return normalizedBody.slice(suffixStart);
};

const bodyWithoutManagedPrSuffix = body => {
  const normalizedBody = normalizeLineEndings(body);
  const suffix = managedPrSuffix(normalizedBody);
  return suffix ? normalizedBody.slice(0, -suffix.length).trimEnd() : normalizedBody;
};

const bodyWithPreservedManagedSuffix = ({ kind, localBody, remoteBody }) => {
  if (kind !== 'pr') return localBody;
  const localBodyWithoutManagedSuffix = bodyWithoutManagedPrSuffix(localBody);
  const suffix = managedPrSuffix(remoteBody);
  if (!suffix) return localBodyWithoutManagedSuffix;
  const composedBody = `${localBodyWithoutManagedSuffix.trimEnd()}\n\n${suffix}`;
  if (managedPrSuffix(composedBody) !== suffix) {
    throw new Error('The managed pull request body suffix was absorbed by local Markdown.');
  }
  return composedBody;
};

const comparableBody = (body, stripManagedSuffix) =>
  stripManagedSuffix ? bodyWithoutManagedPrSuffix(body).trimEnd() : normalizeLineEndings(body);

const ownerApprovalEndpoint = (reference, repository) => {
  const match =
    /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/([1-9]\d*)(?:\?[^#\s]*)?#(issuecomment-|discussion_r|discussion-diff-|pullrequestreview-)([1-9]\d*)$/u.exec(
      reference
    );
  if (!match || match[1].toLowerCase() !== repository.toLowerCase()) return;
  const [, , surface, number, kind, id] = match;
  const path = `repos/${repository}`;
  if (kind === 'issuecomment-') return `${path}/issues/comments/${id}`;
  if (surface !== 'pull') return;
  if (kind.startsWith('discussion')) return `${path}/pulls/comments/${id}`;
  return `${path}/pulls/${number}/reviews/${id}`;
};

const checkExemption = async ({ id, reference, repository, baseRef, number, read }) => {
  const rule = RULE_REFERENCE_PATTERN.exec(reference);
  if (rule) {
    if (baseRef === null) return 'GitHub did not provide the pull request base revision.';
    const [, file, anchor] = rule;
    const rendered = await read(
      `repos/${repository}/contents/${file}`,
      'application/vnd.github.html+json',
      baseRef
    );
    const headingLinks = rendered.matchAll(
      /<\/h[1-6]>\s*<a id="user-content-([^"]+)" class="anchor"/gu
    );
    if (![...headingLinks].some(([, renderedAnchor]) => renderedAnchor === anchor))
      return `${reference} has no matching heading in the base revision.`;
    return;
  }
  const endpoint = ownerApprovalEndpoint(reference, repository);
  if (!endpoint)
    return 'Cite a PROJECT_RULES.md or AGENTS.md heading, or link to a GitHub comment or review in this repository.';
  if (!number)
    return 'Owner approval requires an existing PR number. Pass --number to validate a numbered PR.';
  const approval = JSON.parse(await read(endpoint));
  const owner = repository.split('/')[0].toLowerCase();
  if (approval?.user?.type !== 'User' || approval.user.login?.toLowerCase() !== owner) {
    return 'The linked comment or review must be written by the repository owner.';
  }
  const publishedUrl = approval.html_url?.toLowerCase();
  const [address, fragment] = reference.toLowerCase().split('#');
  if (
    publishedUrl !== `${address.split('?')[0]}#${fragment}` ||
    ['PENDING', 'DISMISSED'].includes(approval.state)
  ) {
    return 'Link directly to a published comment or review containing the owner’s approval.';
  }
  const approvalLine = `Approved exemption: ${id} for #${validateNumber(number)}`;
  const visibleApproval = expandedReport(normalizeLineEndings(approval.body ?? ''));
  const explicitlyApproved = parseMarkdown(visibleApproval).children.some(
    node =>
      node.type === 'paragraph' &&
      node.children.length === 1 &&
      node.children[0].type === 'text' &&
      node.children[0].value.trim() === approvalLine
  );
  if (!explicitlyApproved)
    return `The linked approval must contain the plain-text paragraph “${approvalLine}”.`;
};

const assertTestExemptions = async (
  exemptions,
  bodyFile,
  { repository = DEFAULT_REPOSITORY, baseRef, number, runGhCommand = runGh } = {}
) => {
  if (!exemptions.length) return;
  validateRepository(repository);
  const reads = new Map();
  const read = (endpoint, accept, ref) => {
    if (!reads.has(endpoint))
      reads.set(endpoint, readGitHub({ endpoint, accept, ref, runGhCommand }));
    return reads.get(endpoint);
  };
  const checks = await Promise.all(
    exemptions.map(async ({ id, line, reference }) => {
      try {
        const error = await checkExemption({ id, reference, repository, baseRef, number, read });
        return (
          error &&
          issue('mandatory-test-exemption', line, `${id}: ${error} ${mandatoryTestGuidance(id)}`)
        );
      } catch (cause) {
        return issue(
          'mandatory-test-exemption',
          line,
          `${id}: Could not verify the exemption through GitHub: ${cause.message} ${mandatoryTestGuidance(id)}`
        );
      }
    })
  );
  const issues = checks.filter(Boolean);
  if (issues.length) throw new Error(formatValidationIssues(issues, bodyFile));
};

const validBaseSha = sha => (/^[a-f0-9]{40}$/iu.test(sha) ? sha : null);
const remoteBaseRef = remote => validBaseSha(remote.base?.sha);

const readBaseBranchSha = async (repository, branch, runGhCommand) => {
  const endpoint = `repos/${validateRepository(repository)}/branches/${encodeURIComponent(branch)}`;
  const result = JSON.parse(await readGitHub({ endpoint, runGhCommand }));
  return validBaseSha(result.commit?.sha);
};

export const readPullRequestExemptionContext = async ({
  repository = DEFAULT_REPOSITORY,
  number,
  runGhCommand = runGh,
}) => {
  const endpoint = endpointFor({ kind: 'pr', number, repository });
  const pr = JSON.parse(await readGitHub({ endpoint, runGhCommand }));
  return { number: pr.number, baseRef: remoteBaseRef(pr) };
};

/** Use the selected base revision and bind owner approvals to the PR being validated. */
export const assertValidPrBody = async (
  body,
  bodyFile,
  { repository = DEFAULT_REPOSITORY, baseBranch, resolvePullRequest, runGhCommand = runGh } = {}
) => {
  const exemptions = assertValidMarkdownBody(body, bodyFile, 'pr');
  const citesRule = exemptions.some(({ reference }) => RULE_REFERENCE_PATTERN.test(reference));
  const citesApproval = exemptions.some(({ reference }) =>
    ownerApprovalEndpoint(reference, repository)
  );
  const branch = citesRule && (typeof baseBranch === 'function' ? baseBranch() : baseBranch);
  const pr = citesApproval || (citesRule && !branch) ? await resolvePullRequest?.() : undefined;
  const baseRef = branch
    ? await readBaseBranchSha(repository, branch, runGhCommand)
    : pr && validBaseSha(pr.baseRef);
  await assertTestExemptions(exemptions, bodyFile, {
    repository,
    baseRef,
    number: pr?.number,
    runGhCommand,
  });
};

const verifyRemoteSnapshot = async ({
  exactBodyMatch = false,
  kind,
  localBody,
  number,
  remote,
  repository,
  runGhCommand,
}) => {
  assertRemoteKind(remote, kind, number);
  const stripManagedSuffix =
    kind === 'pr' &&
    !exactBodyMatch &&
    (managedPrSuffix(remote.body) !== undefined || managedPrSuffix(localBody) !== undefined);
  if (
    comparableBody(remote.body, stripManagedSuffix) !==
    comparableBody(localBody, stripManagedSuffix)
  ) {
    throw new Error('GitHub raw body does not match the Markdown body file.');
  }
  const label = `${kind} #${number} raw body`;
  const exemptions = assertValidMarkdownBody(remote.body, label, kind);
  await assertTestExemptions(exemptions, label, {
    repository,
    baseRef: remoteBaseRef(remote),
    number,
    runGhCommand,
  });
  assertGitHubRendering(remote.body, remote.body_html);
  return { htmlLength: Buffer.byteLength(remote.body_html, 'utf8') };
};

const renderGitHubMarkdown = ({ bodyFile, repository, runGhCommand }) =>
  runGhCommand([
    'api',
    'markdown',
    '--method',
    'POST',
    '--header',
    `X-GitHub-Api-Version: ${GITHUB_API_VERSION}`,
    '--field',
    `text=@${bodyFile}`,
    '--field',
    'mode=gfm',
    '--field',
    `context=${repository}`,
  ]);

const withBodySnapshot = async (prefix, body, operation) => {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  const bodyFile = join(directory, 'body.md');
  try {
    await writeFile(bodyFile, body, 'utf8');
    return await operation(bodyFile);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
};

export const previewGitHubBody = async ({ bodyFile, repository, runGhCommand = runGh }) => {
  const body = await readFile(resolve(bodyFile), 'utf8');
  assertValidMarkdownBody(body, resolve(bodyFile));
  const validRepository = validateRepository(repository);
  return withBodySnapshot('nous-github-body-preview-', body, async snapshotFile => {
    const rendered = await renderGitHubMarkdown({
      bodyFile: snapshotFile,
      repository: validRepository,
      runGhCommand,
    });
    assertGitHubRendering(body, rendered);
    return { htmlLength: Buffer.byteLength(rendered, 'utf8') };
  });
};

export const verifyGitHubBody = async ({
  bodyFile,
  kind,
  number,
  repository,
  runGhCommand = runGh,
}) => {
  const localBody = await readFile(resolve(bodyFile), 'utf8');
  const endpoint = endpointFor({ kind, number, repository });
  const remote = await fetchRemoteBody({ endpoint, runGhCommand });
  return {
    endpoint,
    ...(await verifyRemoteSnapshot({ kind, localBody, number, remote, repository, runGhCommand })),
  };
};

export const updateGitHubBody = async ({
  bodyFile,
  kind,
  number,
  repository,
  runGhCommand = runGh,
}) => {
  const absoluteBodyFile = resolve(bodyFile);
  const localBody = await readFile(absoluteBodyFile, 'utf8');
  assertValidMarkdownBody(
    kind === 'pr' ? bodyWithoutManagedPrSuffix(localBody) : localBody,
    absoluteBodyFile,
    kind
  );
  const endpoint = endpointFor({ kind, number, repository });
  const remoteBefore = await fetchRemoteBody({ endpoint, runGhCommand });
  assertRemoteKind(remoteBefore, kind, number);
  const uploadBody = bodyWithPreservedManagedSuffix({
    kind,
    localBody,
    remoteBody: remoteBefore.body,
  });
  const label = `${absoluteBodyFile} with remote managed suffix`;
  const exemptions = assertValidMarkdownBody(uploadBody, label, kind);
  await assertTestExemptions(exemptions, label, {
    repository,
    baseRef: remoteBaseRef(remoteBefore),
    number,
    runGhCommand,
  });

  await withBodySnapshot('nous-github-body-upload-', uploadBody, async snapshotFile => {
    const rendered = await renderGitHubMarkdown({
      bodyFile: snapshotFile,
      repository,
      runGhCommand,
    });
    assertGitHubRendering(uploadBody, rendered);
    const remoteBeforePatch = await fetchRemoteBody({ endpoint, runGhCommand });
    assertRemoteKind(remoteBeforePatch, kind, number);
    if (normalizeLineEndings(remoteBeforePatch.body) !== normalizeLineEndings(remoteBefore.body)) {
      throw new Error('GitHub body changed during update; no changes were applied.');
    }
    await runGhCommand([
      'api',
      endpoint,
      '--method',
      'PATCH',
      '--header',
      `X-GitHub-Api-Version: ${GITHUB_API_VERSION}`,
      '--field',
      `body=@${snapshotFile}`,
      '--silent',
    ]);
  });

  const remoteAfter = await fetchRemoteBody({ endpoint, runGhCommand });
  return {
    endpoint,
    ...(await verifyRemoteSnapshot({
      exactBodyMatch: true,
      kind,
      localBody: uploadBody,
      number,
      remote: remoteAfter,
      repository,
      runGhCommand,
    })),
  };
};

const parseFlags = args => {
  const flags = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!flag?.startsWith('--') || value === undefined || value.startsWith('--')) {
      throw new TypeError(`Expected --name value arguments, received: ${args.join(' ')}`);
    }
    flags.set(flag, value);
  }
  return flags;
};

const requiredFlag = (flags, name) => {
  const value = flags.get(name);
  if (!value) throw new TypeError(`Missing required argument: ${name}`);
  return value;
};

const usage = `Usage:
  bun run github:body -- validate --kind <${GITHUB_BODY_KIND_USAGE}> --body-file <path> [--repo <owner/repository>] [--base <branch>] [--number <PR number>]
  bun run github:body -- preview --repo <owner/repository> --body-file <path>
  bun run github:body -- verify --kind <${GITHUB_BODY_KIND_USAGE}> --repo <owner/repository> --number <number> --body-file <path>
  bun run github:body -- update --kind <${GITHUB_BODY_KIND_USAGE}> --repo <owner/repository> --number <number> --body-file <path>`;

const validateLocalBodyFile = async (bodyFile, flags, runGhCommand) => {
  const kind = validateKind(requiredFlag(flags, '--kind'));
  const body = await readFile(bodyFile, 'utf8');
  if (kind === 'issue') {
    assertValidMarkdownBody(body, bodyFile);
    return;
  }
  const repository = flags.get('--repo');
  const number = flags.has('--number') ? validateNumber(flags.get('--number')) : undefined;
  await assertValidPrBody(body, bodyFile, {
    baseBranch: flags.get('--base'),
    repository,
    resolvePullRequest: number
      ? () => readPullRequestExemptionContext({ repository, number, runGhCommand })
      : undefined,
    runGhCommand,
  });
};

export const runCli = async (args, dependencies = {}) => {
  const [command, ...flagArguments] = args;
  const flags = parseFlags(flagArguments);
  const bodyFile = requiredFlag(flags, '--body-file');
  if (command === 'validate') {
    await validateLocalBodyFile(bodyFile, flags, dependencies.runGhCommand);
    process.stdout.write(`Validated GitHub body: ${bodyFile}\n`);
    return;
  }
  if (command === 'preview') {
    const result = await previewGitHubBody({
      bodyFile,
      repository: requiredFlag(flags, '--repo'),
      runGhCommand: dependencies.runGhCommand,
    });
    process.stdout.write(`Previewed GitHub body (${result.htmlLength} rendered HTML bytes).\n`);
    return;
  }
  if (command === 'update' || command === 'verify') {
    const operation = command === 'update' ? updateGitHubBody : verifyGitHubBody;
    const result = await operation({
      bodyFile,
      kind: requiredFlag(flags, '--kind'),
      number: requiredFlag(flags, '--number'),
      repository: requiredFlag(flags, '--repo'),
      runGhCommand: dependencies.runGhCommand,
    });
    process.stdout.write(
      `${command === 'update' ? 'Updated and verified' : 'Verified'} ${result.endpoint} (${result.htmlLength} rendered HTML bytes).\n`
    );
    return;
  }
  throw new TypeError(usage);
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await runCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
