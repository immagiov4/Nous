import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { format, type ICruiseResult, type IModule } from 'dependency-cruiser';

const directoryBaselinePath = 'config/arch-baselines/directory-cycles.json';
const layerBaselinePath = 'config/arch-baselines/layer-violations.json';
const apps = [
  { path: 'apps/web', entry: '.', source: /^(?!\.\.\/|node_modules\/|dist\/|public\/)/ },
  { path: 'apps/backend', entry: 'src', source: /^src\// },
];
const testPath = /(^|\/)tests?\/|\.(test|spec)\.[^.]+$/;

function siblingDirectories(from: string, to: string) {
  const source = from.split('/').slice(0, -1);
  const target = to.split('/').slice(0, -1);
  const limit = Math.min(source.length, target.length);
  let common = 0;
  while (common < limit && source[common] === target[common]) common++;
  if (common === limit) return;
  return [source.slice(0, common + 1).join('/'), target.slice(0, common + 1).join('/')] as const;
}

type DirectoryGraph = Map<string, Map<string, string>>;
type Violations = ICruiseResult['summary']['violations'];

function canReach(graph: DirectoryGraph, start: string, end: string) {
  const seen = new Set([start]);
  const pending = [start];
  for (const directory of pending) {
    if (directory === end) return true;
    for (const dependency of graph.get(directory)?.keys() ?? []) {
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      pending.push(dependency);
    }
  }
  return false;
}

function buildDirectoryGraph(modules: IModule[], app: { source: RegExp }) {
  const graph: DirectoryGraph = new Map();
  const sourceFiles = new Set(
    modules
      .map(({ source }) => source)
      .filter(file => app.source.test(file) && !testPath.test(file))
  );
  for (const { source, dependencies } of modules) {
    if (!sourceFiles.has(source)) continue;
    const localRuntimeImports = dependencies.filter(
      dependency =>
        sourceFiles.has(dependency.resolved) &&
        !dependency.couldNotResolve &&
        !dependency.preCompilationOnly &&
        !dependency.dependencyTypes.includes('type-only') &&
        !dependency.dependencyTypes.includes('type-import')
    );
    for (const dependency of localRuntimeImports) {
      const siblings = siblingDirectories(source, dependency.resolved);
      if (!siblings) continue;
      const [from, to] = siblings;
      const targets = graph.get(from) ?? new Map<string, string>();
      targets.set(to, `${source} -> ${dependency.resolved}`);
      graph.set(from, targets);
    }
  }
  return graph;
}

function directoryCycleEdges(graph: DirectoryGraph, appPath: string) {
  const cycles = new Map<string, string>();
  for (const [from, targets] of graph) {
    for (const [to, witness] of targets) {
      if (canReach(graph, to, from)) cycles.set(`${appPath}/${from} -> ${appPath}/${to}`, witness);
    }
  }
  return cycles;
}

function cruise(app: (typeof apps)[number], save: boolean): ICruiseResult {
  const cli = fileURLToPath(
    new URL('../../node_modules/dependency-cruiser/bin/dependency-cruise.mjs', import.meta.url)
  );
  const args = [
    '--import',
    new URL('./register-depcruise-typescript.mjs', import.meta.url).href,
    cli,
    '--config',
    fileURLToPath(new URL('../../config/dependency-cruiser.cjs', import.meta.url)),
    '--ts-config',
    'tsconfig.json',
    '--output-type',
    'json',
  ];
  if (!save) args.push('--ignore-known', resolve(layerBaselinePath));
  const report: ICruiseResult = JSON.parse(
    execFileSync('node', [...args, app.entry], {
      cwd: app.path,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    })
  );
  if (!report.modules.some(({ source }) => app.source.test(source) && /\.tsx?$/.test(source))) {
    throw new Error(`${app.path}: dependency-cruiser found no application TypeScript modules.`);
  }
  return report;
}

function collectLayerBaseline(report: ICruiseResult, appPath: string, layers: Violations) {
  let failed = false;
  for (const violation of report.summary.violations) {
    const { rule, from, to } = violation;
    if (rule.name.startsWith('arch-')) {
      layers.push(violation);
    } else if (rule.severity === 'error') {
      console.error(`error ${rule.name}: ${appPath}/${from} -> ${to}`);
      failed = true;
    }
  }
  return failed;
}

async function main(save: boolean) {
  const knownCycles = new Set<string>(
    save ? [] : JSON.parse(readFileSync(directoryBaselinePath, 'utf8'))
  );
  const cycles: string[] = [];
  const layers: Violations = [];
  let failed = false;
  for (const app of apps) {
    const report = cruise(app, save);
    const currentCycles = directoryCycleEdges(buildDirectoryGraph(report.modules, app), app.path);
    cycles.push(...currentCycles.keys());
    console.log(`${app.path}: ${currentCycles.size} runtime edges in sibling-directory cycles`);
    for (const [edge, witness] of currentCycles) {
      if (save || knownCycles.has(edge)) continue;
      console.error(`error arch-sibling-directory-cycle: ${edge} (import: ${witness})`);
      failed = true;
    }
    if (save) {
      failed = collectLayerBaseline(report, app.path, layers) || failed;
    } else {
      const formatted = await format(report, { outputType: 'err' });
      console.log(formatted.output);
      failed ||= formatted.exitCode !== 0;
    }
  }
  if (failed) {
    process.exitCode = 1;
    return;
  }
  if (save) {
    const sortedCycles = cycles.toSorted((left, right) => left.localeCompare(right, 'en'));
    writeFileSync(directoryBaselinePath, `${JSON.stringify(sortedCycles, null, 2)}\n`);
    writeFileSync(layerBaselinePath, `${JSON.stringify(layers, null, 2)}\n`);
  }
}

await main(process.argv.includes('--save-baseline'));
