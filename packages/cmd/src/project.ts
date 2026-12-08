/**
 * Reads a project's files to work out whether pok's packages are installed and
 * which package manager the project uses. Only the file system is consulted:
 * Bun's resolver can load packages the project never installed, from Bun's
 * global cache.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

/** File system access, injectable for tests. */
export type Files = {
  exists(file: string): boolean;
  /** Returns the file's contents, or null when it can't be read. */
  read(file: string): string | null;
};

export const realFiles: Files = {
  exists: fs.existsSync,
  read: (file) => {
    try {
      return fs.readFileSync(file, 'utf-8');
    } catch {
      return null;
    }
  },
};

// Checked in this order in each folder.
const LOCKFILES: [string, PackageManager][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

/**
 * Yields `dir` and its parents, stopping at the git repo root, or outside a
 * repo at the home folder.
 */
function* upToRepoRoot(dir: string, files: Files): Generator<string> {
  const home = os.homedir();
  while (true) {
    yield dir;
    const parent = path.dirname(dir);
    if (files.exists(path.join(dir, '.git')) || dir === home || parent === dir) return;
    dir = parent;
  }
}

/** Returns the git repo root at or above `dir`, or null outside a repo. */
export function findRepoRoot(dir: string, files: Files = realFiles): string | null {
  for (const d of upToRepoRoot(dir, files)) {
    if (files.exists(path.join(d, '.git'))) return d;
  }
  return null;
}

function readJson(file: string, files: Files): Record<string, unknown> | null {
  const text = files.read(file);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Returns the nearest lockfile at or above `dir`, limited to `pm`'s lockfiles
 * when given.
 */
export function findLockfile(
  dir: string,
  pm?: PackageManager,
  files: Files = realFiles
): { pm: PackageManager; path: string } | null {
  for (const d of upToRepoRoot(dir, files)) {
    for (const [name, owner] of LOCKFILES) {
      if (pm && owner !== pm) continue;
      const file = path.join(d, name);
      if (files.exists(file)) return { pm: owner, path: file };
    }
  }
  return null;
}

/**
 * Returns the package manager `dir` uses: the owner of the nearest lockfile,
 * else the nearest `packageManager` field, else bun, the one package manager
 * the launcher knows is on the machine.
 */
export function detectPackageManager(
  dir: string,
  files: Files = realFiles
): { pm: PackageManager; lockfile: string | null } {
  const lockfile = findLockfile(dir, undefined, files);
  if (lockfile) return { pm: lockfile.pm, lockfile: lockfile.path };

  for (const d of upToRepoRoot(dir, files)) {
    const field = readJson(path.join(d, 'package.json'), files)?.packageManager;
    if (typeof field !== 'string') continue;
    const name = field.split('@')[0];
    if (name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'bun') {
      return { pm: name, lockfile: null };
    }
  }
  return { pm: 'bun', lockfile: null };
}

/**
 * Returns whether `name` is in a `node_modules` folder at or above `dir`, the
 * same lookup Node does.
 */
export function isInstalled(name: string, dir: string, files: Files = realFiles): boolean {
  while (true) {
    if (files.exists(path.join(dir, 'node_modules', name, 'package.json'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];

/**
 * Returns whether `name` is listed as a dependency in `dir`'s package.json or
 * in the package.json beside `lockfile` (the workspace root in a monorepo).
 */
export function isDeclared(
  name: string,
  dir: string,
  lockfile: string | null,
  files: Files = realFiles
): boolean {
  const manifests = [path.join(dir, 'package.json')];
  if (lockfile) manifests.push(path.join(path.dirname(lockfile), 'package.json'));
  return manifests.some((file) => {
    const pkg = readJson(file, files);
    return DEPENDENCY_FIELDS.some((field) => {
      const deps = pkg?.[field];
      return !!deps && typeof deps === 'object' && name in deps;
    });
  });
}

/**
 * Returns the command that installs `missing` into `dir`. Packages that are
 * already declared only need the project's dependencies installed; any that
 * aren't are added as dev dependencies, which installs the rest too.
 */
export function installPlan(
  dir: string,
  missing: string[],
  files: Files = realFiles
): { pm: PackageManager; command: string; adds: string[] } {
  const { pm, lockfile } = detectPackageManager(dir, files);
  const adds = missing.filter((name) => !isDeclared(name, dir, lockfile, files));

  if (adds.length === 0) return { pm, command: `${pm} install`, adds };

  // A workspace member gets a plain add; pnpm and yarn need a flag to add to
  // the workspace root itself.
  const atRoot = !lockfile || path.dirname(lockfile) === dir;
  const pkg = readJson(path.join(dir, 'package.json'), files);
  const names = adds.join(' ');
  switch (pm) {
    case 'pnpm': {
      const flag = atRoot && files.exists(path.join(dir, 'pnpm-workspace.yaml')) ? ' -w' : '';
      return { pm, command: `pnpm add -D ${names}${flag}`, adds };
    }
    case 'yarn': {
      // Yarn 2+, which has a .yarnrc.yml, rejects -W.
      const flag =
        atRoot && pkg?.workspaces && !files.exists(path.join(dir, '.yarnrc.yml')) ? ' -W' : '';
      return { pm, command: `yarn add -D ${names}${flag}`, adds };
    }
    case 'bun':
      return { pm, command: `bun add -d ${names}`, adds };
    case 'npm':
      return { pm, command: `npm install --save-dev ${names}`, adds };
  }
}

/**
 * Returns the files an install into `dir` can change: its `package.json`, the
 * nearest lockfile of `pm`, and the `package.json` beside that lockfile.
 */
export function manifestFiles(dir: string, pm: PackageManager, files: Files = realFiles): string[] {
  const result = new Set([path.join(dir, 'package.json')]);
  const lockfile = findLockfile(dir, pm, files);
  if (lockfile) {
    result.add(lockfile.path);
    result.add(path.join(path.dirname(lockfile.path), 'package.json'));
  }
  return [...result];
}
