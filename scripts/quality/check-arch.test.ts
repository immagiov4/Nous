import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

test('allows recorded edges, rejects new cycles and inversions, and prunes fixed debt', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'nous-arch-'));
  const script = fileURLToPath(new URL('./check-arch.ts', import.meta.url));
  const write = (path: string, source: string) => {
    const file = join(workspace, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  };
  const run = (...args: string[]) => {
    const result = spawnSync('bun', [script, ...args], {
      cwd: workspace,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const save = () => {
    const result = run('--save-baseline');
    expect(result.status, result.output).toBe(0);
  };
  const check = () => {
    const result = run();
    expect(result.status, result.output).toBe(0);
  };
  const root = 'apps/web';
  const legacyHook = 'export { view } from "../components/view";';
  const reverseEdge = 'export { first } from "../a/nested/first";';
  try {
    mkdirSync(join(workspace, 'config/arch-baselines'), { recursive: true });
    write(`${root}/tsconfig.json`, '{}');
    write('apps/backend/tsconfig.json', '{}');
    write(`${root}/components/view.ts`, 'export const view = 1; export type View = number;');
    write(`${root}/hooks/legacy.ts`, legacyHook);
    write(`${root}/hooks/typeOnly.ts`, 'export type TypeOnly = import("../components/view").View;');
    write(`${root}/a/nested/first.ts`, 'export const first = 1;');
    write(`${root}/a/nested/second.ts`, 'export { second } from "../../b/second";');
    write(`${root}/b/second.ts`, 'export const second = 2;');
    write(`${root}/b/reverse.ts`, reverseEdge);
    write('apps/backend/src/workflows/run.ts', 'export const run = 1;');
    write('apps/backend/src/utils/fixture.ts', 'export {};');
    save();
    check();
    const layerBaseline = join(workspace, 'config/arch-baselines/layer-violations.json');
    expect(JSON.parse(readFileSync(layerBaseline, 'utf8'))).toMatchObject([
      { from: 'hooks/legacy.ts', to: 'components/view.ts' },
    ]);

    write(`${root}/hooks/new.ts`, legacyHook);
    write(`${root}/b/toC.ts`, 'export { third } from "../c/third";');
    write(`${root}/c/third.ts`, 'export { first as third } from "../a/nested/first";');
    write('apps/backend/src/utils/fixture.ts', 'export { run } from "../workflows/run";');
    const regression = run();
    expect(regression.status, regression.output).toBe(1);
    expect(regression.output).toContain('arch-no-hook-to-ui-runtime: hooks/new.ts');
    expect(regression.output).toContain('arch-no-auth-or-utils-to-workflows: src/utils/fixture.ts');
    expect(regression.output).toContain('arch-sibling-directory-cycle: apps/web/c -> apps/web/a');

    for (const file of ['hooks/legacy.ts', 'hooks/new.ts', 'b/reverse.ts', 'b/toC.ts']) {
      write(`${root}/${file}`, 'export {};');
    }
    write('apps/backend/src/utils/fixture.ts', 'export {};');
    check();
    save();

    write(`${root}/hooks/legacy.ts`, legacyHook);
    write(`${root}/b/reverse.ts`, reverseEdge);
    const reintroduced = run();
    expect(reintroduced.status, reintroduced.output).toBe(1);
    expect(reintroduced.output).toContain('arch-no-hook-to-ui-runtime: hooks/legacy.ts');
    expect(reintroduced.output).toContain('arch-sibling-directory-cycle: apps/web/b -> apps/web/a');
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}, 60_000);
