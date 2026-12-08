import { describe, it, expect } from 'bun:test';
import {
  detectPackageManager,
  installPlan,
  isInstalled,
  manifestFiles,
  type Files,
} from '../src/project';

function files(tree: Record<string, string>): Files {
  const dirs = new Set<string>();
  for (const file of Object.keys(tree)) {
    let dir = file;
    while ((dir = dir.slice(0, dir.lastIndexOf('/'))) !== '') dirs.add(dir);
  }
  return {
    exists: (p) => p in tree || dirs.has(p),
    read: (p) => tree[p] ?? null,
  };
}

const pkg = (fields: object = {}) => JSON.stringify({ name: 'x', ...fields });

describe('isInstalled', () => {
  it('finds a package in node_modules at or above the folder', () => {
    const fs = files({ '/repo/node_modules/@pokit/core/package.json': '{}' });
    expect(isInstalled('@pokit/core', '/repo/apps/web', fs)).toBe(true);
    expect(isInstalled('@pokit/terminal', '/repo/apps/web', fs)).toBe(false);
  });

  it('counts a Yarn Plug-n-Play project as installed', () => {
    const fs = files({ '/repo/.pnp.cjs': '' });
    expect(isInstalled('@pokit/core', '/repo/apps/web', fs)).toBe(true);
  });
});

describe('detectPackageManager', () => {
  it('uses the nearest lockfile, including at a workspace root', () => {
    const fs = files({ '/repo/pnpm-lock.yaml': '', '/repo/apps/web/package.json': pkg() });
    expect(detectPackageManager('/repo/apps/web', fs)).toEqual({
      pm: 'pnpm',
      lockfile: '/repo/pnpm-lock.yaml',
    });
  });

  it('stops at the git repo root', () => {
    const fs = files({ '/home/yarn.lock': '', '/home/repo/.git/HEAD': '' });
    expect(detectPackageManager('/home/repo', fs).pm).toBe('bun');
  });

  it('falls back to the packageManager field, then bun', () => {
    const fs = files({ '/repo/package.json': pkg({ packageManager: 'yarn@4.1.0' }) });
    expect(detectPackageManager('/repo/apps/web', fs)).toEqual({ pm: 'yarn', lockfile: null });
    expect(detectPackageManager('/other', files({})).pm).toBe('bun');
  });
});

describe('installPlan', () => {
  it('adds packages the project does not declare', () => {
    const fs = files({ '/app/package.json': pkg(), '/app/bun.lock': '' });
    expect(installPlan('/app', ['@pokit/core', '@pokit/terminal'], fs)).toEqual({
      pm: 'bun',
      command: 'bun add -d @pokit/core @pokit/terminal',
      adds: ['@pokit/core', '@pokit/terminal'],
    });
  });

  it('installs instead of adding when every package is declared', () => {
    const fs = files({
      '/app/package.json': pkg({ devDependencies: { '@pokit/core': '^1.0.0' } }),
      '/app/package-lock.json': '',
    });
    expect(installPlan('/app', ['@pokit/core'], fs)).toEqual({
      pm: 'npm',
      command: 'npm install',
      adds: [],
    });
  });

  it('counts a dependency declared at the workspace root', () => {
    const fs = files({
      '/repo/package.json': pkg({ devDependencies: { '@pokit/core': '^1.0.0' } }),
      '/repo/bun.lock': '',
      '/repo/apps/web/package.json': pkg(),
    });
    expect(installPlan('/repo/apps/web', ['@pokit/core', '@pokit/terminal'], fs).command).toBe(
      'bun add -d @pokit/terminal'
    );
  });

  it('adds the workspace-root flag only at the root', () => {
    const fs = files({
      '/repo/package.json': pkg(),
      '/repo/pnpm-lock.yaml': '',
      '/repo/pnpm-workspace.yaml': '',
      '/repo/apps/web/package.json': pkg(),
    });
    expect(installPlan('/repo', ['@pokit/core'], fs).command).toBe('pnpm add -D @pokit/core -w');
    expect(installPlan('/repo/apps/web', ['@pokit/core'], fs).command).toBe(
      'pnpm add -D @pokit/core'
    );
  });
});

describe('manifestFiles', () => {
  it('lists the package.json, the nearest lockfile and the package.json beside it', () => {
    const fs = files({ '/repo/bun.lock': '', '/repo/apps/web/yarn.lock': '' });
    expect(manifestFiles('/repo/apps/web', 'bun', fs)).toEqual([
      '/repo/apps/web/package.json',
      '/repo/bun.lock',
      '/repo/package.json',
    ]);
    expect(manifestFiles('/repo/apps/web', 'yarn', fs)).toEqual([
      '/repo/apps/web/package.json',
      '/repo/apps/web/yarn.lock',
    ]);
    expect(manifestFiles('/repo/apps/web', 'npm', fs)).toEqual(['/repo/apps/web/package.json']);
  });
});
