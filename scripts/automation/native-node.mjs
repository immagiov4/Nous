import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

export function nativeNode(path = process.versions.bun ? (process.env.PATH ?? '') : undefined) {
  if (path === undefined) return process.execPath;
  const failures = [];
  // Bun's test runner can put a Bun executable named "node" first on PATH.
  for (const directory of new Set(path.split(delimiter))) {
    const candidate = join(directory, process.platform === 'win32' ? 'node.exe' : 'node');
    if (!existsSync(candidate)) {
      failures.push(`${candidate}: not found`);
      continue;
    }
    const probe = spawnSync(candidate, ['-p', 'process.versions.bun ? "" : process.execPath'], {
      windowsHide: true,
      encoding: 'utf8',
    });
    if (probe.status === 0 && probe.stdout.trim()) return probe.stdout.trim();

    let reason = `probe exited with status ${probe.status}`;
    if (probe.error) reason = `could not start (${probe.error.message})`;
    else if (probe.signal) reason = `probe terminated by ${probe.signal}`;
    else if (probe.status === 0) reason = 'probe returned no native Node executable path';
    failures.push(`${candidate}: ${reason}`);
  }
  throw new Error(
    `Native Node is required to run this command. PATH probes:\n${failures.join('\n')}`
  );
}
