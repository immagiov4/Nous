import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  countPackageManagerBunSetups,
  inspectEnvironment,
  inspectSonarService,
  parseDoctorArguments,
  parseFallowBaseline,
  parseMigrationList,
  parsePinnedBunVersion,
  parseSonarProvisioner,
  resolveLocalSupabaseConfig,
} from './doctor';

vi.mock('node:fs', async importOriginal => {
  const filesystem = await importOriginal<typeof import('node:fs')>();
  return { ...filesystem, existsSync: vi.fn(filesystem.existsSync) };
});

describe('parseDoctorArguments', () => {
  test('uses service-free checks by default', () => {
    expect(parseDoctorArguments([])).toBe('checks');
  });

  test.each([
    { arguments_: ['--profile', 'gate'], expected: 'gate' },
    { arguments_: ['--profile=local'], expected: 'local' },
    { arguments_: ['--profile', 'all'], expected: 'all' },
  ] as const)('selects the $expected profile', ({ arguments_, expected }) => {
    expect(parseDoctorArguments(arguments_)).toBe(expected);
  });

  test('rejects unsupported arguments', () => {
    expect(() => parseDoctorArguments(['--json'])).toThrow();
  });
});

describe('parsePinnedBunVersion', () => {
  test('returns the exact Bun version from packageManager', () => {
    expect(
      parsePinnedBunVersion(
        JSON.stringify({
          devDependencies: { '@types/bun': '1.4.0' },
          packageManager: 'bun@1.4.0',
        })
      )
    ).toBe('1.4.0');
  });

  test.each([
    '{}',
    JSON.stringify({ packageManager: 'npm@11.0.0' }),
    JSON.stringify({ devDependencies: {}, packageManager: 'bun@1.4.0' }),
    JSON.stringify({
      devDependencies: { '@types/bun': '1.3.14' },
      packageManager: 'bun@1.4.0',
    }),
  ])('rejects a manifest without a pinned Bun runtime: %s', manifest => {
    expect(() => parsePinnedBunVersion(manifest)).toThrow();
  });
});

describe('countPackageManagerBunSetups', () => {
  test('counts setup-bun steps that inherit packageManager', () => {
    expect(
      countPackageManagerBunSetups('uses: oven-sh/setup-bun@v2\nuses: oven-sh/setup-bun@v2')
    ).toBe(2);
  });

  test.each([
    'name: CI',
    'uses: oven-sh/setup-bun@v2\nwith:\n  bun-version: 1.4.0',
  ])('rejects CI that does not inherit packageManager: %s', workflow => {
    expect(() => countPackageManagerBunSetups(workflow)).toThrow();
  });
});

describe('parseFallowBaseline', () => {
  test('returns non-zero categories in stable debt-first order', () => {
    expect(
      parseFallowBaseline(
        JSON.stringify({
          check: {
            total_issues: 7,
            unused_dependencies: 2,
            unused_exports: 2,
            unused_files: 3,
            unused_types: 0,
          },
        })
      )
    ).toEqual({
      categories: [
        { count: 3, name: 'unused files' },
        { count: 2, name: 'unused dependencies' },
        { count: 2, name: 'unused exports' },
      ],
      totalIssues: 7,
    });
  });

  test.each([
    '{}',
    JSON.stringify({ check: {} }),
    JSON.stringify({ check: { total_issues: -1 } }),
    JSON.stringify({ check: { total_issues: 1.5 } }),
    JSON.stringify({ check: { total_issues: 1, unused_files: -1 } }),
  ])('rejects an invalid regression baseline: %s', baseline => {
    expect(() => parseFallowBaseline(baseline)).toThrow();
  });
});

describe('parseMigrationList', () => {
  test('reports migration drift deterministically', () => {
    expect(
      parseMigrationList(
        JSON.stringify({
          migrations: [
            { local: '20260101000000', remote: '20260101000000' },
            { local: '20260102000000' },
          ],
        })
      )
    ).toEqual({
      driftedMigrations: ['local=20260102000000, database=-'],
      totalMigrations: 2,
    });
  });

  test('rejects output without migrations', () => {
    expect(() => parseMigrationList('{}')).toThrow();
  });
});

describe('resolveLocalSupabaseConfig', () => {
  test('accepts a coherent loopback configuration', () => {
    expect(
      resolveLocalSupabaseConfig({
        SUPABASE_URL: 'http://127.0.0.1:54321',
        VITE_SUPABASE_ANON_KEY: 'local-key',
        VITE_SUPABASE_URL: 'http://127.0.0.1:54321',
      })
    ).toMatchObject({ kind: 'ready' });
  });

  test.each([
    {
      SUPABASE_URL: 'https://example.supabase.co',
      VITE_SUPABASE_ANON_KEY: 'local-key',
      VITE_SUPABASE_URL: 'https://example.supabase.co',
    },
    {
      SUPABASE_URL: 'http://127.0.0.1:54321',
      VITE_SUPABASE_ANON_KEY: 'local-key',
      VITE_SUPABASE_URL: 'http://localhost:54321',
    },
  ])('rejects unsafe or incoherent local configuration', environment => {
    expect(resolveLocalSupabaseConfig(environment)).toMatchObject({ kind: 'invalid' });
  });
});

describe('inspectEnvironment', () => {
  test('finds the installed tools required by every Doctor profile', () => {
    const environment = { bunVersion: '1.4.0' };

    expect(inspectEnvironment('all', environment)).toEqual([
      expect.objectContaining({ label: 'Bun runtime', status: 'PASS' }),
      expect.objectContaining({ label: 'Workspace dependencies', status: 'PASS' }),
      expect.objectContaining({ label: 'Fallow baseline', status: 'WARN' }),
    ]);
    expect(inspectEnvironment('gate', environment)).toEqual([
      expect.objectContaining({ label: 'Bun runtime', status: 'PASS' }),
      expect.objectContaining({ label: 'Workspace dependencies', status: 'PASS' }),
    ]);
  });

  test.each([
    'checks',
    'all',
  ] as const)('reports a missing local Fallow binary in the %s profile', async profile => {
    const filesystem = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(existsSync).mockImplementation(candidate =>
      ['fallow', 'fallow.cmd', 'fallow.exe'].includes(path.basename(String(candidate)))
        ? false
        : filesystem.existsSync(candidate)
    );
    try {
      expect(inspectEnvironment(profile, { bunVersion: '1.4.0' })).toContainEqual({
        detail: 'Missing fallow. Run "bun run deps:install".',
        label: 'Workspace dependencies',
        status: 'FAIL',
      });
    } finally {
      vi.mocked(existsSync).mockImplementation(filesystem.existsSync);
    }
  });

  test('rejects a runtime that differs from packageManager', () => {
    expect(inspectEnvironment('gate', { bunVersion: 'unknown' })).toContainEqual(
      expect.objectContaining({ label: 'Bun runtime', status: 'FAIL' })
    );
  });
});

describe('inspectSonarService', () => {
  test('accepts an anonymous local SonarQube service', async () => {
    const request = vi.fn(
      async () =>
        new Response(JSON.stringify({ status: 'UP' }), {
          headers: { 'Content-Type': 'application/json' },
        })
    );

    await expect(
      inspectSonarService(request, async () => ({
        exitCode: 0,
        stderr: '',
        stdout: '[{"Service":"sonar-permissions","State":"exited","ExitCode":0}]',
      }))
    ).resolves.toContainEqual(expect.objectContaining({ label: 'SonarQube', status: 'PASS' }));
    expect(request).toHaveBeenCalledWith(new URL('http://127.0.0.1:9000/api/system/status'));
  });

  test('reports a local SonarQube service that is not ready', async () => {
    const request = vi.fn(
      async () =>
        new Response(JSON.stringify({ status: 'DOWN' }), {
          headers: { 'Content-Type': 'application/json' },
        })
    );

    await expect(inspectSonarService(request)).resolves.toContainEqual(
      expect.objectContaining({ label: 'SonarQube', status: 'FAIL' })
    );
  });

  test('does not pass when anonymous permissions are still provisioning', async () => {
    const request = vi.fn(
      async () =>
        new Response(JSON.stringify({ status: 'UP' }), {
          headers: { 'Content-Type': 'application/json' },
        })
    );

    await expect(
      inspectSonarService(request, async () => ({
        exitCode: 0,
        stderr: '',
        stdout: '[{"Service":"sonar-permissions","State":"running"}]',
      }))
    ).resolves.toContainEqual(
      expect.objectContaining({
        detail: expect.stringContaining('not ready'),
        label: 'SonarQube',
        status: 'FAIL',
      })
    );
  });

  test.each([
    { exitCode: 1, stdout: '', detail: 'Unable to inspect' },
    { exitCode: 0, stdout: 'not compose JSON', detail: 'could not be verified' },
  ])('reports unusable SonarQube provisioner status: $detail', async result => {
    const request = async () => Response.json({ status: 'UP' });

    await expect(
      inspectSonarService(request, async () => ({
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: '',
      }))
    ).resolves.toContainEqual(
      expect.objectContaining({
        detail: expect.stringContaining(result.detail),
        label: 'SonarQube permissions',
        status: 'FAIL',
      })
    );
  });

  test('uses the HTTP status when SonarQube returns a non-JSON error', async () => {
    const request = async () => new Response('bad gateway', { status: 502 });

    await expect(inspectSonarService(request)).resolves.toContainEqual(
      expect.objectContaining({ detail: 'Service returned HTTP 502.', status: 'FAIL' })
    );
  });

  test('reports an unreachable local SonarQube service', async () => {
    const request = vi.fn(async () => Promise.reject(new TypeError('Connection refused')));

    await expect(inspectSonarService(request)).resolves.toContainEqual(
      expect.objectContaining({
        detail: expect.stringContaining('bun run sonar:up'),
        label: 'SonarQube',
        status: 'FAIL',
      })
    );
  });
});

describe('parseSonarProvisioner', () => {
  test('returns the anonymous permission provisioner from Docker Compose output', () => {
    expect(
      parseSonarProvisioner(
        '[{"Service":"sonarqube","State":"running"},{"Service":"sonar-permissions","State":"exited","ExitCode":0}]'
      )
    ).toMatchObject({ ExitCode: 0, State: 'exited' });
  });
});
