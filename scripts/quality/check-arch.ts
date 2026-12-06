import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { format, type ICruiseResult, type IDependency, type IModule } from 'dependency-cruiser';
import { nativeNode } from '../automation/native-node.mjs';

const baselineFile = 'config/arch-baseline.json';
const directoryRule = 'arch-sibling-directory-cycle';
const apps = [
  { path: 'apps/web', entry: '.', source: /^(?!\.\.\/|node_modules\/|dist\/|public\/)/ },
  { path: 'apps/backend', entry: 'src', source: /^src\// },
];
const testPath = /(?:(?:^|\/)tests?\/)|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)/;

type DirectoryGraph = Map<string, Map<string, { witness: string; closesFileCycle: boolean }>>;
type Violation = ICruiseResult['summary']['violations'][number];
type Mode = 'check' | 'refresh' | 'save';

function siblingDirectories(from: string, to: string) {
  const source = from.split('/').slice(0, -1);
  const target = to.split('/').slice(0, -1);
  const limit = Math.min(source.length, target.length);
  let common = 0;
  while (common < limit && source[common] === target[common]) common++;
  if (common === limit) return;
  return [source.slice(0, common + 1).join('/'), target.slice(0, common + 1).join('/')] as const;
}

function canReach(
  start: string,
  end: string,
  next: (name: string) => Iterable<string> | undefined
) {
  const seen = new Set([start]);
  const pending = [start];
  for (const directory of pending) {
    if (directory === end) return true;
    for (const dependency of next(directory) ?? []) {
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      pending.push(dependency);
    }
  }
  return false;
}

function localRuntimeImports(modules: IModule[], sourcePath: RegExp) {
  const imports = new Map<string, IDependency[]>();
  const sourceFiles = new Set(
    modules
      .map(({ source }) => source)
      .filter(
        file =>
          (sourcePath.test(file) || file.startsWith('../../packages/')) && !testPath.test(file)
      )
  );
  for (const { source, dependencies } of modules) {
    if (!sourceFiles.has(source)) continue;
    const runtimeImports = dependencies.filter(
      dependency =>
        sourceFiles.has(dependency.resolved) &&
        !dependency.couldNotResolve &&
        !dependency.preCompilationOnly &&
        !dependency.dependencyTypes.includes('type-only') &&
        !dependency.dependencyTypes.includes('type-import')
    );
    imports.set(source, runtimeImports);
  }
  return imports;
}

function buildDirectoryGraph(imports: Map<string, IDependency[]>, sourcePath: RegExp) {
  const graph: DirectoryGraph = new Map();
  for (const [source, dependencies] of imports) {
    for (const dependency of dependencies) {
      const siblings = siblingDirectories(source, dependency.resolved);
      if (!siblings || !sourcePath.test(source) || !sourcePath.test(dependency.resolved)) continue;
      const [from, to] = siblings;
      const targets = graph.get(from) ?? new Map();
      if (targets.get(to)?.closesFileCycle) continue;
      // The shortest reported cycle can include types. Follow runtime imports for the return path.
      const closesFileCycle =
        dependency.circular &&
        canReach(dependency.resolved, source, file =>
          imports.get(file)?.map(({ resolved }) => resolved)
        );
      targets.set(to, { witness: `${source} -> ${dependency.resolved}`, closesFileCycle });
      graph.set(from, targets);
    }
  }
  return graph;
}

function directoryCycleEdges(graph: DirectoryGraph, appPath: string) {
  const cycles: { from: string; to: string; witness: string }[] = [];
  for (const [from, targets] of graph) {
    for (const [to, { witness, closesFileCycle }] of targets) {
      if (closesFileCycle || canReach(to, from, directory => graph.get(directory)?.keys())) {
        cycles.push({ from: `${appPath}/${from}`, to: `${appPath}/${to}`, witness });
      }
    }
  }
  return cycles;
}

function cruise(
  app: (typeof apps)[number],
  workspace: string,
  node: string,
  knownFile?: string
): ICruiseResult {
  const args = [
    '--import',
    new URL('./register-depcruise-typescript.mjs', import.meta.url).href,
    fileURLToPath(
      new URL('../../node_modules/dependency-cruiser/bin/dependency-cruise.mjs', import.meta.url)
    ),
    '--config',
    fileURLToPath(new URL('../../config/dependency-cruiser.cjs', import.meta.url)),
    '--ts-config',
    'tsconfig.json',
    '--output-type',
    'json',
  ];
  if (knownFile) args.push('--ignore-known', knownFile);
  const report: ICruiseResult = JSON.parse(
    execFileSync(node, [...args, app.entry], {
      cwd: resolve(workspace, app.path),
      encoding: 'utf8',
      maxBuffer: Number.POSITIVE_INFINITY,
      windowsHide: true,
    })
  );
  if (
    !report.modules.some(
      ({ source }) => app.source.test(source) && /\.(?:[cm]?ts|tsx)$/.test(source)
    )
  ) {
    throw new Error(`${app.path}: dependency-cruiser found no application TypeScript modules.`);
  }
  return report;
}

function edgeName({ from, to }: Pick<Violation, 'from' | 'to'>) {
  return `${from} -> ${to}`;
}

function saveBaseline(path: string, violations: Violation[]) {
  const sorted = violations.toSorted((left, right) =>
    edgeName(left).localeCompare(edgeName(right), 'en')
  );
  const candidate = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(candidate, `${JSON.stringify(sorted, null, 2)}\n`, { flag: 'wx' });
    renameSync(candidate, path);
  } finally {
    rmSync(candidate, { force: true });
  }
}

async function reportDependencyViolations(report: ICruiseResult, save: boolean) {
  const { output, exitCode } = await format(report, { outputType: 'err' });
  console.log(output);
  if (!save) return exitCode !== 0;
  return report.summary.violations.some(
    ({ rule }) => rule.severity === 'error' && !rule.name.startsWith('arch-')
  );
}

export async function checkArchitecture(workspace: string, mode: Mode) {
  const baselinePath = resolve(workspace, baselineFile);
  const knownFile = mode === 'save' ? undefined : baselinePath;
  const baseline: Violation[] = knownFile ? JSON.parse(readFileSync(knownFile, 'utf8')) : [];
  const knownCycles = new Set(
    baseline.filter(({ rule }) => rule.name === directoryRule).map(edgeName)
  );
  const violations: Violation[] = [];
  const reports: ICruiseResult[] = [];
  const node = nativeNode();
  let failed = false;

  for (const app of apps) {
    const report = cruise(app, workspace, node, knownFile);
    const imports = localRuntimeImports(report.modules, app.source);
    const cycles = directoryCycleEdges(buildDirectoryGraph(imports, app.source), app.path);
    console.log(`${app.path}: ${cycles.length} runtime edges in sibling-directory cycles`);
    for (const { from, to, witness } of cycles) {
      const edge = edgeName({ from, to });
      violations.push({
        type: 'dependency',
        from,
        to,
        rule: { name: directoryRule, severity: 'error' },
      });
      if (mode === 'save' || knownCycles.has(edge)) continue;
      console.error(`error ${directoryRule}: ${edge} (import: ${witness})`);
      failed = true;
    }
    const layerViolations = report.summary.violations
      .filter(({ rule }) => rule.name.startsWith('arch-'))
      .map<Violation>(({ from, to, rule }) => ({
        type: 'dependency',
        from,
        to,
        rule: { name: rule.name, severity: 'error' },
      }));
    violations.push(...layerViolations);
    reports.push(report);
  }
  const reportedFailures = await Promise.all(
    reports.map(report => reportDependencyViolations(report, mode === 'save'))
  );
  failed = reportedFailures.some(Boolean) || failed;

  if (failed) return 1;
  if (mode !== 'check') saveBaseline(baselinePath, violations);
  return 0;
}

if (import.meta.main) {
  let mode: Mode = 'check';
  if (process.argv.includes('--save-baseline')) mode = 'save';
  if (process.argv.includes('--refresh-baseline')) mode = 'refresh';
  process.exitCode = await checkArchitecture(process.cwd(), mode);
}
