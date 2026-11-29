import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { main } from './check-changed.mjs';

const directories: string[] = [];

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'nous-changed-check-'));
  directories.push(directory);
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: directory, windowsHide: true, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  };
  git('init', '--quiet');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  for (const file of ['committed.ts', 'staged.ts', 'working.ts', 'deleted.ts', 'renamed.ts']) {
    writeFileSync(join(directory, file), 'baseline');
  }
  git('add', '.');
  git('commit', '--quiet', '-m', 'baseline');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  mkdirSync(join(directory, 'config'));
  for (const config of ['eslint.config.mjs', 'eslint.sonar.config.mjs']) {
    writeFileSync(join(directory, 'config', config), 'export default [];');
  }
  writeFileSync(join(directory, 'config/eslint-suppressions.json'), '{}');
  const reporter = `import { appendFileSync, readFileSync } from 'node:fs';
    import { resolve } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const args = process.argv.slice(2);
    const configIndex = args.indexOf('--config');
    if (configIndex >= 0) await import(pathToFileURL(resolve(args[configIndex + 1])).href);
    const suppressionsIndex = args.indexOf('--suppressions-location');
    if (suppressionsIndex >= 0) JSON.parse(readFileSync(args[suppressionsIndex + 1], 'utf8'));
    appendFileSync('observed.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');
    process.exitCode = Number(process.env.FIXTURE_EXIT || 0);`;
  for (const file of [
    'node_modules/@biomejs/biome/bin/biome',
    'node_modules/eslint/bin/eslint.js',
  ]) {
    mkdirSync(join(directory, file, '..'), { recursive: true });
    writeFileSync(join(directory, file), reporter);
  }
  writeFileSync(join(directory, '.gitignore'), 'node_modules/\nobserved.jsonl\n');
  git('add', '.gitignore', 'config');
  git('commit', '--quiet', '-m', 'fixture ignores');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const run = (environment = {}) =>
    spawnSync(process.execPath, [resolve('scripts/check-changed.mjs')], {
      cwd: directory,
      windowsHide: true,
      env: { ...process.env, ...environment },
      encoding: 'utf8',
    });
  return { directory, git, run };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

test('the measured entry checks real branch files and preserves failure codes', () => {
  const { directory, git } = fixture();
  expect(main(directory)).toBe(0);
  writeFileSync(join(directory, 'working.ts'), 'branch change');
  git('add', 'working.ts');
  expect(main(directory)).toBe(0);
  const calls = readFileSync(join(directory, 'observed.jsonl'), 'utf8').trim().split('\n');
  expect(calls).toHaveLength(3);
  vi.stubEnv('FIXTURE_EXIT', '7');
  expect(main(directory)).toBe(7);
  rmSync(join(directory, '.git'), { recursive: true });
  expect(() => main(directory)).toThrow('not a git repository');
  vi.stubEnv('PATH', '');
  expect(() => main(directory)).toThrow();
});

test('checks committed, staged, working and untracked files against the branch base', () => {
  const { directory, git, run } = fixture();
  writeFileSync(join(directory, 'committed.ts'), 'committed change');
  git('add', 'committed.ts');
  git('commit', '--quiet', '-m', 'branch change');
  writeFileSync(join(directory, 'staged.ts'), 'staged change');
  git('add', 'staged.ts');
  writeFileSync(join(directory, 'staged.ts'), 'baseline');
  writeFileSync(join(directory, 'working.ts'), 'working change');
  writeFileSync(join(directory, 'new file.ts'), 'untracked');
  rmSync(join(directory, 'deleted.ts'));
  git('mv', 'renamed.ts', 'renamed file.ts');
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  const calls: string[][] = readFileSync(join(directory, 'observed.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  expect(calls).toHaveLength(3);
  const expected = [
    'committed.ts',
    'new file.ts',
    'renamed file.ts',
    'staged.ts',
    'working.ts',
  ].map(file => join(directory, file));
  for (const call of calls) expect(call.slice(-expected.length)).toEqual(expected);
  expect(calls[0]).toContain('check');
  expect(calls[1]).toContain('config/eslint.config.mjs');
  expect(calls[2]).toContain('config/eslint.sonar.config.mjs');
});

test('a clean branch skips the linters', () => {
  const { run } = fixture();
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('No changed files');
});

test('a failed check fails the command', () => {
  const { directory, run } = fixture();
  writeFileSync(join(directory, 'working.ts'), 'change');
  expect(run({ FIXTURE_EXIT: '7' }).status).toBe(7);
});

test('warns only for new and growing crowded directories without failing the check', () => {
  const { directory, git, run } = fixture();
  for (const folder of [
    'crossing',
    'growing',
    'steady',
    'split',
    'nested-split',
    'apps/backend/tests/mirror',
  ]) {
    mkdirSync(join(directory, folder), { recursive: true });
    const files = folder === 'crossing' ? 21 : 24;
    for (let index = 0; index < files; index++) {
      writeFileSync(join(directory, folder, `file-${index}.ts`), `${folder}-${index}`);
    }
  }
  git('add', '.');
  git('commit', '--quiet', '-m', 'directory baseline');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');

  writeFileSync(join(directory, 'crossing', 'extra.ts'), 'untracked');
  writeFileSync(join(directory, 'growing', 'extra.ts'), 'staged');
  git('add', 'growing/extra.ts');
  writeFileSync(join(directory, 'steady', 'file-0.ts'), 'edit');
  writeFileSync(join(directory, 'apps/backend/tests/mirror', 'extra.ts'), 'mirror grows');
  mkdirSync(join(directory, 'split/domain'));
  mkdirSync(join(directory, 'nested-split/domain/models'), { recursive: true });
  mkdirSync(join(directory, 'new-crowded'));
  for (let index = 0; index < 23; index++) {
    renameSync(
      join(directory, `split/file-${index}.ts`),
      join(directory, `split/domain/file-${index}.ts`)
    );
    renameSync(
      join(directory, `nested-split/file-${index}.ts`),
      join(directory, `nested-split/domain/models/file-${index}.ts`)
    );
    writeFileSync(join(directory, `new-crowded/file-${index}.ts`), 'new');
  }

  const result = run();
  expect(result.status, result.stderr).toBe(0);
  const warnings = result.stdout.split(/\r?\n/).filter(line => line.includes('directory crowding'));
  expect(warnings).toEqual([
    expect.stringContaining('"crossing": 21 → 22'),
    expect.stringContaining('"growing": 24 → 25'),
    expect.stringContaining('"new-crowded": 0 → 23'),
  ]);
});

test('checks every file when the path list exceeds the Windows command-line capacity', () => {
  const { directory, run } = fixture();
  const files = Array.from({ length: 400 }, (_, index) =>
    join(directory, `${String(index).padStart(4, '0')}-${'long-file-name-'.repeat(8)}.ts`)
  );
  for (const file of files) writeFileSync(file, 'change');
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  const calls: string[][] = readFileSync(join(directory, 'observed.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  expect(main(directory)).toBe(0);
  if (process.platform === 'win32') expect(calls.length).toBeGreaterThan(3);
  for (const marker of ['check', 'config/eslint.config.mjs', 'config/eslint.sonar.config.mjs']) {
    expect(
      calls
        .filter(call => call.includes(marker))
        .flatMap(call => call.filter(argument => argument.startsWith(directory)))
    ).toEqual(files);
  }
});
