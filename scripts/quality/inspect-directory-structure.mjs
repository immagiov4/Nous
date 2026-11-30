import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';

// Bergman et al. (https://doi.org/10.1002/asi.21415) estimated that one more
// level cost about as much as scanning 21 more entries in personal folders.
// This is a review cue for Nous, calibrated against the directories in #682.
const NAVIGATION_WIDTH = 21;
const PREFIX_CLUSTER_SIZE = 10;

// Migration history is chronological. These test trees mirror source directories.
const EXCLUDED_TREES = ['supabase/migrations', 'apps/backend/tests', 'apps/web/tests'];

function isExcludedDirectory(path) {
  return EXCLUDED_TREES.some(tree => path === tree || path.startsWith(`${tree}/`));
}

function gitPaths(directory, args) {
  // This developer CLI reads Git inventories using the caller's Git installation.
  return execFileSync('git', args, { cwd: directory, encoding: 'utf8', windowsHide: true }) // NOSONAR
    .split('\0')
    .filter(Boolean);
}

function trackedPaths(revision, directory = process.cwd()) {
  if (revision?.startsWith('-')) throw new Error('Expected a Git revision.');
  return gitPaths(
    directory,
    revision
      ? ['ls-tree', '--full-tree', '--name-only', '-rz', revision, '--']
      : ['ls-files', '--cached', '--full-name', '-z']
  );
}

function inventory(paths) {
  const directories = new Map();
  function directory(path) {
    if (!directories.has(path)) directories.set(path, { files: new Set(), folders: new Set() });
    return directories.get(path);
  }

  for (const path of paths) {
    const parts = path.split('/');
    const filename = parts.pop();
    let parent = '.';
    for (const part of parts) {
      directory(parent).folders.add(part);
      parent = posix.join(parent, part);
    }
    // These are generated artwork variants for the same source-shelf animation.
    if (parent === 'apps/web/public/source-shelf' && filename.startsWith('preparation-')) continue;
    directory(parent).files.add(filename);
  }
  return directories;
}

function width(entries) {
  return entries ? entries.files.size + entries.folders.size : 0;
}

function redistributesExistingFiles(path, entries, before, after) {
  if (entries.folders.size > 0) return false;
  let source = posix.dirname(path);
  while (source !== '.' && !before.has(source)) source = posix.dirname(source);
  const previousSource = before.get(source);
  const currentSource = after.get(source);
  // A split keeps filenames and reduces the width of their original directory.
  return (
    width(currentSource) < width(previousSource) &&
    [...entries.files].every(
      name => previousSource.files.has(name) && !currentSource.files.has(name)
    )
  );
}

function directoryGrowth(beforePaths, afterPaths) {
  const before = inventory(beforePaths);
  const after = inventory(afterPaths);
  const warnings = [];
  const paths = [...after.keys()].sort((left, right) => {
    if (left === right) return 0;
    return left < right ? -1 : 1;
  });
  for (const path of paths) {
    if (isExcludedDirectory(path)) continue;
    const entries = after.get(path);
    const previous = width(before.get(path));
    const current = width(entries);
    if (current <= NAVIGATION_WIDTH || current <= previous) continue;
    if (!before.has(path) && redistributesExistingFiles(path, entries, before, after)) continue;
    warnings.push({ path, previous, current });
  }
  return warnings;
}

export function warnOnDirectoryGrowth(base, directory, { added, removed }) {
  const baseline = trackedPaths(base, directory);
  const workingPaths = [...baseline.filter(path => !removed.has(path)), ...added];
  for (const { path, previous, current } of directoryGrowth(baseline, workingPaths)) {
    console.log(
      `Warning [directory crowding] ${JSON.stringify(path)}: ${previous} → ${current} direct entries (review above ${NAVIGATION_WIDTH}).`
    );
  }
}

function prefixClusters(paths) {
  const clusters = [];
  for (const [path, { files }] of inventory(paths)) {
    if (isExcludedDirectory(path)) continue;
    const counts = new Map();
    for (const filename of files) {
      const word = filename.match(/^[A-Z]?[a-z]+|^[A-Z]+(?=[A-Z][a-z]|[^A-Za-z]|$)/);
      const prefix = word?.[0].toLowerCase();
      // Script names beginning with "run" describe an action rather than a domain.
      if (!prefix || prefix === 'run') continue;
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
    }
    for (const [prefix, count] of counts) {
      if (count > PREFIX_CLUSTER_SIZE) clusters.push({ path, prefix, count });
    }
  }
  return clusters.sort(
    (left, right) =>
      right.count - left.count ||
      left.path.localeCompare(right.path, 'en') ||
      left.prefix.localeCompare(right.prefix, 'en')
  );
}

export function reportPrefixClusters(args, directory = process.cwd()) {
  if (args.includes('--help') || args.length > 1 || args[0]?.startsWith('-')) {
    console.log('Usage: bun scripts/quality/inspect-directory-structure.mjs [revision]');
    return args.includes('--help') ? 0 : 1;
  }
  console.log(
    `Directories with more than ${PREFIX_CLUSTER_SIZE} files sharing a first name segment:`
  );
  for (const { path, prefix, count } of prefixClusters(trackedPaths(args[0], directory))) {
    console.log(`${JSON.stringify(path)}: ${prefix}* (${count} files)`);
  }
  return 0;
}

if (import.meta.main) process.exitCode = reportPrefixClusters(process.argv.slice(2));
