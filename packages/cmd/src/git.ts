/**
 * Git helpers for offering to commit the manifest changes made when the
 * launcher installs missing pok packages.
 */

import * as fs from 'fs';
import * as path from 'path';

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

const LOCKFILES: Record<PackageManager, string[]> = {
  npm: ['package-lock.json', 'npm-shrinkwrap.json'],
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
  bun: ['bun.lock', 'bun.lockb'],
};

function git(cwd: string, args: string[]) {
  // Literal pathspecs stop file paths being read as globs.
  const proc = Bun.spawnSync(['git', '--literal-pathspecs', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    ok: proc.exitCode === 0,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

/**
 * Returns the files an install into `pkgDir` can change: its `package.json`,
 * the nearest lockfile of `pm` at or above `pkgDir`, and the `package.json`
 * beside that lockfile (the workspace root in a monorepo).
 */
export function manifestFiles(
  pkgDir: string,
  pm: PackageManager,
  exists: (p: string) => boolean = fs.existsSync
): string[] {
  const files = new Set([path.join(pkgDir, 'package.json')]);
  let dir = pkgDir;
  while (true) {
    const lockfile = LOCKFILES[pm].map((name) => path.join(dir, name)).find(exists);
    if (lockfile) {
      files.add(lockfile);
      files.add(path.join(dir, 'package.json'));
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [...files];
}

/**
 * Returns which of `files` have uncommitted changes (including being new and
 * untracked), or null when `dir` is not inside a git work tree or git is
 * unavailable.
 */
export function dirtyFiles(dir: string, files: string[]): Set<string> | null {
  let root: ReturnType<typeof git>;
  let status: ReturnType<typeof git>;
  try {
    root = git(dir, ['rev-parse', '--show-toplevel']);
    if (!root.ok) return null;
    if (files.length === 0) return new Set();
    status = git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...files]);
    if (!status.ok) return null;
  } catch {
    return null;
  }

  const repoRoot = root.stdout.trim();
  const dirty = new Set<string>();
  const entries = status.stdout.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    // With -z, a rename or copy is followed by an extra entry holding the
    // original path, which must be skipped.
    if (/[RC]/.test(code)) i++;
    dirty.add(path.join(repoRoot, entry.slice(3)));
  }
  return dirty;
}

// Markers git leaves in the git dir while an operation awaits completion.
const IN_PROGRESS_MARKERS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
];

/**
 * Returns true when a merge, rebase, cherry-pick or revert is in progress in
 * the repo containing `dir`, when a separate commit would be rejected or land
 * in the middle of the user's operation.
 */
export function operationInProgress(dir: string): boolean {
  try {
    const gitDir = git(dir, ['rev-parse', '--absolute-git-dir']);
    if (!gitDir.ok) return false;
    const root = gitDir.stdout.trim();
    return IN_PROGRESS_MARKERS.some((marker) => fs.existsSync(path.join(root, marker)));
  } catch {
    return false;
  }
}

/**
 * Stages and commits exactly `files`, leaving anything else the user has
 * staged out of the commit.
 */
export function commitFiles(
  dir: string,
  files: string[],
  message: string
): { ok: true } | { ok: false; error: string } {
  const add = git(dir, ['add', '--', ...files]);
  if (!add.ok) return { ok: false, error: add.stderr.trim() };
  // Passing paths to `git commit` commits only those paths (`--only`).
  const commit = git(dir, ['commit', '-m', message, '--', ...files]);
  if (!commit.ok) {
    // Unstage the files so they don't ride along in the user's next commit.
    git(dir, ['reset', '-q', '--', ...files]);
    return { ok: false, error: (commit.stderr || commit.stdout).trim() };
  }
  return { ok: true };
}
