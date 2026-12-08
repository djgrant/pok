/**
 * Git helpers for offering to commit the manifest changes made when the
 * launcher installs missing pok packages.
 */

import * as fs from 'fs';
import * as path from 'path';
import { LOCKFILES } from './project';

function git(cwd: string, args: string[]) {
  const proc = Bun.spawnSync(['git', ...args], {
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

// The files an install changes. Matching every package.json in the repo
// catches the other workspace members whose dependencies a lockfile records.
const MANIFEST_PATHSPECS = [
  ':(glob)**/package.json',
  ...LOCKFILES.map(([name]) => `:(glob)**/${name}`),
  ':(exclude,glob)**/node_modules/**',
];

/**
 * Returns the repo root and the package.json files and lockfiles in it with
 * uncommitted changes (including being new and untracked), or null when `dir`
 * is not inside a git work tree or git is unavailable.
 */
export function dirtyManifests(dir: string): { root: string; files: string[] } | null {
  let root: ReturnType<typeof git>;
  let status: ReturnType<typeof git>;
  try {
    root = git(dir, ['rev-parse', '--show-toplevel']);
    if (!root.ok) return null;
    status = git(root.stdout.trim(), [
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--',
      ...MANIFEST_PATHSPECS,
    ]);
    if (!status.ok) return null;
  } catch {
    return null;
  }

  const files: string[] = [];
  const entries = status.stdout.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    // With -z, a rename or copy is followed by an extra entry holding the
    // original path, which must be skipped.
    if (/[RC]/.test(entry.slice(0, 2))) i++;
    files.push(entry.slice(3));
  }
  return { root: root.stdout.trim(), files };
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
 * Stages and commits exactly `files`, which are relative to the repo `root`,
 * leaving anything else the user has staged out of the commit.
 */
export function commitFiles(
  root: string,
  files: string[],
  message: string
): { ok: true } | { ok: false; error: string } {
  // Literal pathspecs stop file paths being read as globs.
  files = files.map((f) => `:(literal)${f}`);
  const add = git(root, ['add', '--', ...files]);
  if (!add.ok) return { ok: false, error: add.stderr.trim() };
  // Passing paths to `git commit` commits only those paths (`--only`).
  const commit = git(root, ['commit', '-m', message, '--', ...files]);
  if (!commit.ok) {
    // Unstage the files so they don't ride along in the user's next commit.
    git(root, ['reset', '-q', '--', ...files]);
    return { ok: false, error: (commit.stderr || commit.stdout).trim() };
  }
  return { ok: true };
}
