import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { nativeNode } from '../automation/native-node.mjs';
import { checkArchitecture } from './check-arch.ts';

test('tracks existing debt and prunes it only when the current scan passes', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'nous-arch-'));
  const baseline = () => readFileSync(join(workspace, 'config/arch-baseline.json'), 'utf8');
  const write = (path: string, source: string) => {
    const file = join(workspace, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  };
  const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  const run = async (mode: Parameters<typeof checkArchitecture>[1], expected: number) => {
    stdout.mockClear();
    stderr.mockClear();
    const status = await checkArchitecture(workspace, mode);
    const output = [...stdout.mock.calls, ...stderr.mock.calls].flat().join('\n');
    expect(status, output).toBe(expected);
    return output;
  };
  const web = 'apps/web';
  const backend = 'apps/backend/src';
  const legacyHook = 'export { view } from "../components/view";';
  const reverseEdge = 'export { first } from "../a/nested/first";';
  try {
    mkdirSync(join(workspace, 'config'));
    write(`${web}/tsconfig.json`, '{}');
    write('apps/backend/tsconfig.json', '{}');
    write(`${web}/components/view.ts`, 'export const view = 1; export type View = number;');
    write(`${web}/hooks/legacy.ts`, legacyHook);
    write(`${web}/hooks/typeOnly.ts`, 'export type TypeOnly = import("../components/view").View;');
    write(`${web}/a/nested/first.ts`, 'export const first = 1;');
    write(`${web}/a/nested/second.ts`, 'export { second } from "../../b/second";');
    write(`${web}/b/second.ts`, 'export const second = 2;');
    write(`${web}/b/reverse.ts`, reverseEdge);
    write(`${web}/src/workflows/run.ts`, 'export const run = 1;');
    write(`${web}/src/utils/fixture.ts`, 'export { run } from "../workflows/run";');
    write(`${backend}/workflows/run.ts`, 'export const run = 1;');
    write(`${backend}/utils/fixture.ts`, 'export {};');

    await run('save', 0);
    const initial = baseline();
    expect(JSON.parse(initial)).toMatchObject([
      { from: 'apps/web/a', to: 'apps/web/b' },
      { from: 'apps/web/b', to: 'apps/web/a' },
      { from: 'hooks/legacy.ts', to: 'components/view.ts' },
    ]);
    await run('refresh', 0);
    expect(baseline()).toBe(initial);

    write(`${web}/hooks/new.ts`, legacyHook);
    write(`${web}/b/toC.ts`, 'export { third } from "../c/third";');
    write(`${web}/c/third.ts`, 'export { first as third } from "../a/nested/first";');
    write(
      `${web}/shared-left/start.ts`,
      'export { relay } from "../shared-right/read"; export const start = () => 1;'
    );
    write(
      `${web}/shared-right/read.ts`,
      'export { relay } from "../../../packages/shared-types/relay";'
    );
    write(
      'packages/shared-types/relay.ts',
      'export { start as relay } from "../../apps/web/shared-left/start";'
    );
    write(`${backend}/utils/fixture.ts`, 'export { run } from "../workflows/run";');
    write(`${backend}/reporting/a/report.spec.json`, '{"title":"production report"}');
    write(`${backend}/reporting/a/run.ts`, 'export { report } from "../b/read";');
    write(
      `${backend}/reporting/b/read.ts`,
      'export { default as report } from "../a/report.spec.json";'
    );
    write(`${backend}/brokers/index.ts`, 'export { load } from "./left/load";');
    write(
      `${backend}/brokers/left/load.ts`,
      'import { read } from "../right/read"; export function load() { return read(); }'
    );
    write(
      `${backend}/brokers/right/read.ts`,
      'import { load } from "../index"; export function read() { return load(); }'
    );
    const regression = await run('refresh', 1);
    expect(regression).toContain('arch-no-hook-to-ui-runtime: hooks/new.ts');
    expect(regression).toContain('arch-no-auth-or-utils-to-workflows: src/utils/fixture.ts');
    expect(regression).toContain('arch-sibling-directory-cycle: apps/web/c -> apps/web/a');
    expect(regression).toContain(
      'arch-sibling-directory-cycle: apps/web/shared-left -> apps/web/shared-right'
    );
    expect(regression).toContain(
      'arch-sibling-directory-cycle: apps/backend/src/reporting/b -> apps/backend/src/reporting/a'
    );
    expect(regression).toContain(
      'arch-sibling-directory-cycle: apps/backend/src/brokers/left -> apps/backend/src/brokers/right'
    );
    expect(baseline()).toBe(initial);

    for (const file of ['hooks/legacy.ts', 'hooks/new.ts', 'b/reverse.ts', 'b/toC.ts']) {
      write(`${web}/${file}`, 'export {};');
    }
    write(`${backend}/utils/fixture.ts`, 'export {};');
    write(`${web}/shared-left/start.ts`, 'export const start = () => 1;');
    write(`${backend}/reporting/a/run.ts`, 'export {};');
    write(`${backend}/brokers/right/read.ts`, 'export const read = 1;');
    await run('refresh', 0);
    expect(JSON.parse(baseline())).toEqual([]);

    write(`${web}/hooks/legacy.ts`, legacyHook);
    write(`${web}/b/reverse.ts`, reverseEdge);
    const reintroduced = await run('check', 1);
    expect(reintroduced).toContain('arch-no-hook-to-ui-runtime: hooks/legacy.ts');
    expect(reintroduced).toContain('arch-sibling-directory-cycle: apps/web/b -> apps/web/a');
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
    rmSync(workspace, { recursive: true, force: true });
  }
}, 60_000);

test('finds native Node after an unusable entry on PATH', () => {
  const shadow = mkdtempSync(join(tmpdir(), 'nous-node-path-'));
  try {
    mkdirSync(join(shadow, process.platform === 'win32' ? 'node.exe' : 'node'));
    const node = nativeNode([shadow, process.env.PATH].join(delimiter));
    expect(dirname(node)).not.toBe(shadow);
  } finally {
    rmSync(shadow, { recursive: true, force: true });
  }
});

test('reports where it looked and why each native Node candidate failed', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'nous-node-failures-'));
  try {
    const executable = process.platform === 'win32' ? 'node.exe' : 'node';
    const missing = join(workspace, 'missing');
    const unusable = join(workspace, 'unusable');
    mkdirSync(join(unusable, executable), { recursive: true });

    expect(() => nativeNode([missing, unusable].join(delimiter))).toThrow(
      `${join(missing, executable)}: not found\n${join(unusable, executable)}: could not start`
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test.skipIf(Boolean(process.versions.bun))(
  'makes the installed compiler visible to an isolated Node module',
  async () => {
    const { compilerResolver } = await import('./register-depcruise-typescript.mjs');
    try {
      const isolatedRequire = createRequire(join(tmpdir(), 'nous-depcruise-probe.cjs'));
      expect(isolatedRequire('typescript/package.json').name).toBe('typescript');
      expect(typeof (await import('typescript')).createSourceFile).toBe('function');
    } finally {
      compilerResolver.deregister();
    }
  }
);
