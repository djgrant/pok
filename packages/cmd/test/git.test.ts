import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { commitFiles, dirtyFiles, manifestFiles, operationInProgress } from '../src/git';

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString();
}

describe('git helpers', () => {
  let repo: string;

  beforeEach(() => {
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pok-git-test-')));
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'commit.gpgsign', 'false');
    // Keep the developer's global hooks out of the test repo.
    git(repo, 'config', 'core.hooksPath', '/dev/null');
    fs.writeFileSync(path.join(repo, 'package.json'), '{}');
    fs.writeFileSync(path.join(repo, 'README.md'), 'hi');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'init');
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('returns null outside a git repo', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pok-nogit-'));
    try {
      expect(dirtyFiles(dir, [path.join(dir, 'package.json')])).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports only the given files that are modified or new', () => {
    fs.mkdirSync(path.join(repo, 'node_modules', 'foo'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'foo', 'package.json'), '{}');
    fs.writeFileSync(path.join(repo, 'package.json'), '{"a":1}');
    fs.writeFileSync(path.join(repo, 'bun.lock'), '');
    fs.writeFileSync(path.join(repo, 'README.md'), 'changed');

    const files = dirtyFiles(repo, manifestFiles(repo, 'bun'));
    expect([...files!].sort()).toEqual(
      [path.join(repo, 'bun.lock'), path.join(repo, 'package.json')].sort()
    );
  });

  it('finds the nearest lockfile for the package manager and its package.json', () => {
    const files = new Set(['/repo/bun.lock', '/repo/apps/web/yarn.lock']);
    expect(manifestFiles('/repo/apps/web', 'bun', (p) => files.has(p))).toEqual([
      '/repo/apps/web/package.json',
      '/repo/bun.lock',
      '/repo/package.json',
    ]);
    expect(manifestFiles('/repo/apps/web', 'yarn', (p) => files.has(p))).toEqual([
      '/repo/apps/web/package.json',
      '/repo/apps/web/yarn.lock',
    ]);
    expect(manifestFiles('/repo/apps/web', 'npm', (p) => files.has(p))).toEqual([
      '/repo/apps/web/package.json',
    ]);
  });

  it('commits only the given files, leaving other staged changes staged', () => {
    fs.writeFileSync(path.join(repo, 'README.md'), 'staged');
    git(repo, 'add', 'README.md');
    fs.writeFileSync(path.join(repo, 'package.json'), '{"a":1}');
    fs.writeFileSync(path.join(repo, 'bun.lock'), '');

    const result = commitFiles(
      repo,
      [path.join(repo, 'package.json'), path.join(repo, 'bun.lock')],
      'chore: add `@pokit/core`'
    );

    expect(result).toEqual({ ok: true });
    expect(git(repo, 'log', '-1', '--format=%s').trim()).toBe('chore: add `@pokit/core`');
    expect(git(repo, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort()).toEqual(
      ['bun.lock', 'package.json']
    );
    expect(git(repo, 'status', '--porcelain').trim()).toBe('M  README.md');
  });

  it('detects a merge in progress', () => {
    expect(operationInProgress(repo)).toBe(false);
    git(repo, 'checkout', '-q', '-b', 'other');
    fs.writeFileSync(path.join(repo, 'README.md'), 'other');
    git(repo, 'commit', '-q', '-am', 'other');
    git(repo, 'checkout', '-q', '-');
    fs.writeFileSync(path.join(repo, 'README.md'), 'main');
    git(repo, 'commit', '-q', '-am', 'main');
    expect(() => git(repo, 'merge', 'other')).toThrow();
    expect(operationInProgress(repo)).toBe(true);
  });

  it('unstages the files when the commit fails', () => {
    const hooks = path.join(repo, '.hooks');
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    git(repo, 'config', 'core.hooksPath', hooks);
    fs.writeFileSync(path.join(repo, 'package.json'), '{"a":1}');
    fs.writeFileSync(path.join(repo, 'bun.lock'), '');

    const result = commitFiles(
      repo,
      [path.join(repo, 'package.json'), path.join(repo, 'bun.lock')],
      'chore: add `@pokit/core`'
    );

    expect(result.ok).toBe(false);
    expect(git(repo, 'diff', '--cached', '--name-only').trim()).toBe('');
  });
});
