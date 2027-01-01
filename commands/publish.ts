import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { defineCommand, definePostCommand } from '@pokit/core';
import { $ } from 'bun';
import { publishOnGitHub, releaseBranch } from 'pok-plugins';
import {
  computeAheadVersion,
  computeRepins,
  findBrokenInvariant,
  isPokitPackage,
  readPackageJson,
  readRootDeps,
  readRootPins,
  selectUnpublished,
  type Repin,
} from './lib/release';
import { reconcilePostPublish } from './lib/post-publish';

const SCOPED_PACKAGES = [
  '@pokit/core',
  '@pokit/op',
  '@pokit/terminal',
] as const;

const CLI_PACKAGES = ['pokit', 'create-pokit'] as const;

const PACKAGE_GROUPS = {
  scoped: {
    label: '@pokit/* packages (core, op, terminal)',
    packages: SCOPED_PACKAGES,
  },
  cli: {
    label: 'CLI packages (pokit, create-pokit)',
    packages: CLI_PACKAGES,
  },
  all: {
    label: 'All packages',
    packages: [...SCOPED_PACKAGES, ...CLI_PACKAGES],
  },
} as const;

type PackageGroup = keyof typeof PACKAGE_GROUPS;

/** name -> { dir, version } for every publishable pok workspace package. */
function readWorkspacePackages(repoRoot: string): Map<string, { dir: string; version: string }> {
  const result = new Map<string, { dir: string; version: string }>();
  const packagesDir = join(repoRoot, 'packages');
  for (const entry of readdirSync(packagesDir)) {
    const pkgJsonPath = join(packagesDir, entry, 'package.json');
    if (!existsSync(pkgJsonPath)) continue;
    const pkg = readPackageJson(pkgJsonPath);
    if (!pkg.name || !pkg.version || !isPokitPackage(pkg.name)) continue;
    result.set(pkg.name, { dir: join(packagesDir, entry), version: pkg.version });
  }
  return result;
}

/** Checks one version's document, since the CDN can serve a stale list of versions. */
async function isPublished(name: string, version: string, registry: string): Promise<boolean> {
  const base = registry.replace(/\/+$/, '');
  const url = `${base}/${name.replace('/', '%2f')}/${version}?t=${Date.now()}`;
  const res = await fetch(url, { cache: 'no-store' });
  if (res.ok) return true;
  if (res.status === 404) return false;
  throw new Error(`Couldn't check ${name}@${version} on ${registry}: HTTP ${res.status}`);
}

/**
 * Handoff from `publish` to its post-command. `reconcile: false` marks runs
 * with nothing to reconcile (dry runs, Verdaccio publishes), and the run on
 * GitHub. It can't update the lockfile, which needs the private docs package,
 * so the machine that started the publish reconciles.
 */
const PublishOutput = z.object({
  reconcile: z.boolean(),
  registry: z.string(),
  skipPush: z.boolean(),
  published: z.record(z.string(), z.string()),
});

export const command = defineCommand({
  label: 'Publish packages',
  output: PublishOutput,
  format(data, r) {
    if (data.reconcile) {
      r.success(`Published ${Object.keys(data.published).length} packages to ${data.registry}`);
    }
  },
  context: {
    packages: {
      from: 'flag',
      schema: z.enum(['scoped', 'cli', 'all']).optional(),
      description:
        'Package group to publish: scoped (@pokit/*), cli (pokit, create-pokit), or all. Default: every package with an unpublished release version',
    },
    dryRun: {
      from: 'flag',
      schema: z.boolean().default(false),
      description: 'Perform a dry run without actually publishing',
    },
    verdaccio: {
      from: 'flag',
      schema: z.boolean().default(false),
      description: 'Publish to local Verdaccio (default: http://localhost:4873/) instead of npmjs',
    },
    local: {
      from: 'flag',
      schema: z.boolean().default(false),
      description: 'Publish from this machine instead of GitHub Actions',
    },
    yes: {
      from: 'flag',
      schema: z.boolean().default(false),
      description: 'Publish without asking to confirm the list of packages',
    },
    skipInstall: {
      from: 'flag',
      schema: z.boolean().default(false),
      description: 'Use the dependencies that are already installed',
    },
    skipPush: {
      from: 'flag',
      schema: z.boolean().optional(),
      description: 'Skip pushing the post-publish bookkeeping commit to remote',
    },
  },
  run: async (r, ctx) => {
    const selected = ctx.context.packages as PackageGroup | undefined;
    const dryRunFlag = ctx.context.dryRun ? ' --dry-run' : '';
    const registry = ctx.context.verdaccio
      ? process.env.VERDACCIO_REGISTRY || 'http://localhost:4873/'
      : 'https://registry.npmjs.org/';

    const remote = !ctx.context.local && !ctx.context.dryRun && !ctx.context.verdaccio;
    if (remote && selected) {
      throw new Error('GitHub publishes every unpublished version. Use --packages with --local.');
    }

    const repoRoot = r.cwd;
    const rootPackageJsonPath = join(repoRoot, 'package.json');

    // --- Dogfooding invariant guard (before anything is published) ---------
    // Root package.json pins pokit/@pokit/* to published registry versions;
    // workspace packages must be strictly ahead or bun silently workspace-links
    // the root deps to unreleased code. Fail fast if that's already broken.
    const workspacePackages = readWorkspacePackages(repoRoot);
    const workspaceVersions = new Map(
      [...workspacePackages].map(([name, { version }]) => [name, version]),
    );
    const violations = findBrokenInvariant(workspaceVersions, readRootPins(rootPackageJsonPath));
    if (violations.length > 0) {
      const list = violations.map((v) => `  - ${v.name}@${v.version}`).join('\n');
      throw new Error(
        `Dogfooding invariant broken BEFORE publish: these workspace packages have the same version as the root package.json pin, so bun will workspace-link the root deps to unreleased code:\n${list}\nBump the workspace versions first (pok version) or fix the root pins.`,
      );
    }

    // Versions pnpm will publish (whatever is in each package.json right now).
    const candidates = new Map<string, string>();
    for (const name of PACKAGE_GROUPS[selected ?? 'all'].packages) {
      const pkg = workspacePackages.get(name);
      if (!pkg) throw new Error(`Workspace package not found for "${name}"`);
      candidates.set(name, pkg.version);
    }
    const unpublished = selected
      ? candidates
      : await selectUnpublished(candidates, (name, version) => isPublished(name, version, registry));
    // Between releases every workspace has a dev version, which is never
    // published. A dry run then covers all of them.
    const toPublish = ctx.context.dryRun && unpublished.size === 0 ? candidates : unpublished;
    if (toPublish.size === 0) {
      r.reporter.info(`Every release version is already on ${registry}. Nothing to publish.`);
      return { registry, skipPush: ctx.context.skipPush ?? false, published: {}, reconcile: false };
    }
    const filterArgs = [...toPublish.keys()].map((pkg) => `--filter "${pkg}"`).join(' ');
    const specs = [...toPublish].map(([name, version]) => `  ${name}@${version}`);
    r.reporter.info(`Publishing to ${registry}:\n${specs.join('\n')}`);

    if (!ctx.context.dryRun && !ctx.context.yes) {
      if (!process.stdin.isTTY) throw new Error('Pass --yes to publish without a terminal to confirm in');
      if (!(await r.prompter.confirm({ message: `Publish ${toPublish.size} packages?`, initialValue: false }))) {
        r.reporter.info('Nothing published.');
        return { registry, skipPush: false, published: {}, reconcile: false };
      }
    }

    if (remote) {
      if ((await $`git status --porcelain`.quiet().text()).trim() !== '') {
        throw new Error('The working tree has uncommitted changes');
      }
      await publishOnGitHub(r, releaseBranch([...toPublish.values()]));
      return {
        registry,
        skipPush: ctx.context.skipPush ?? false,
        published: Object.fromEntries(toPublish),
        reconcile: true,
      };
    }

    // With a trusted publisher, pnpm gets a token for each package as it
    // publishes it, so there is no login to check.
    const trusted = process.env.ACTIONS_ID_TOKEN_REQUEST_URL !== undefined;
    if (!ctx.context.dryRun && !trusted) {
      const whoamiResult = await $`npm whoami --registry ${registry}`.quiet().nothrow();
      if (whoamiResult.exitCode !== 0) {
        throw new Error(`Not logged in for registry ${registry}. Run: npm login --registry ${registry}`);
      }
    }

    await r.group(`Publish to ${registry}`, { layout: 'sequence' }, async (g) => {
      if (!ctx.context.skipInstall) {
        await g.activity('Install workspace dependencies', async () => {
          await r.exec('pnpm install --frozen-lockfile');
        });
      }

      await g.activity('Build packages', async () => {
        await r.exec('bun tsc --build');
        // Give dist imports .js/.d.ts extensions so Node ESM consumers resolve them.
        await r.exec(
          'node packages/core/scripts/fix-dist-imports.mjs packages/core packages/terminal packages/op'
        );
      });

      await g.activity(`Publish ${toPublish.size} packages`, async () => {
        // pnpm only publishes from main, and GitHub publishes from the release branch.
        const gitCheckFlag =
          ctx.context.dryRun || ctx.context.verdaccio || process.env.GITHUB_ACTIONS ? ' --no-git-checks' : '';
        // Use interactive mode to allow browser auth / OTP prompts
        await r.exec(`pnpm ${filterArgs} publish --access public --registry ${registry}${dryRunFlag}${gitCheckFlag}`, {
          interactive: !ctx.context.dryRun && process.stdin.isTTY,
        });
      });
    });

    // Plan the post-publish bookkeeping from the versions that just shipped.
    // Repins whatever pok-family deps exist at root; warns for root pins that
    // were not part of this publish (they are left untouched).
    const { repins, warnings } = computeRepins(readRootDeps(rootPackageJsonPath), toPublish);
    for (const warning of warnings) r.reporter.warn(warning);

    const handoff = {
      registry,
      skipPush: ctx.context.skipPush ?? false,
      published: Object.fromEntries(toPublish),
    };

    if (ctx.context.dryRun) {
      r.reporter.info('Dry run complete. No packages were published.');
      reportPlan(r.reporter, repins, toPublish);
      return { ...handoff, reconcile: false };
    }

    if (ctx.context.verdaccio) {
      r.reporter.success(`Published ${toPublish.size} packages to ${registry}`);
      r.reporter.info(
        'Verdaccio publish: skipping root repin / workspace bump (registry versions are local-only).',
      );
      reportPlan(r.reporter, repins, toPublish);
      return { ...handoff, reconcile: false };
    }

    return { ...handoff, reconcile: !process.env.GITHUB_ACTIONS };
  },
});

// Post-publish bookkeeping (keeps the dogfooding invariant). Runs after a
// successful publish with the handoff as typed input, and is directly
// invokable as `pok post:publish` for recovery — in which case `ctx.input` is
// undefined and the reconcile derives everything from the registry.
export const post = definePostCommand({
  label: 'Reconcile post-publish bookkeeping',
  input: PublishOutput.optional(),
  context: {
    verdaccio: {
      from: 'flag',
      schema: z.boolean().default(false),
      description: 'Reconcile against local Verdaccio instead of npmjs (direct invocation only)',
    },
    skipPush: {
      from: 'flag',
      schema: z.boolean().optional(),
      description: 'Skip pushing the bookkeeping commit to remote',
    },
    wait: {
      from: 'flag',
      schema: z.boolean().default(false),
      description: "Wait until npm serves the workspace's release versions (direct invocation only)",
    },
  },
  run: async (r, ctx) => {
    if (ctx.input && !ctx.input.reconcile) return;

    const registry =
      ctx.input?.registry ??
      (ctx.context.verdaccio
        ? process.env.VERDACCIO_REGISTRY || 'http://localhost:4873/'
        : 'https://registry.npmjs.org/');

    // `waitFor` (npm eventual-consistency poll) only applies when versions
    // were published this run; direct invocation reads whatever is latest.
    await reconcilePostPublish(r, {
      registry,
      skipPush: ctx.input?.skipPush ?? ctx.context.skipPush ?? false,
      waitFor: ctx.input
        ? new Map(Object.entries(ctx.input.published))
        : ctx.context.wait
          ? releaseVersions(r.cwd)
          : undefined,
    });
  },
});

/** Versions in the workspace, without the dev versions that are never released. */
function releaseVersions(repoRoot: string): Map<string, string> {
  return new Map(
    [...readWorkspacePackages(repoRoot)]
      .map(([name, { version }]) => [name, version] as const)
      .filter(([, version]) => !version.includes('-dev.')),
  );
}

function reportPlan(
  reporter: { info(message: string): void },
  repins: Repin[],
  toPublish: Map<string, string>,
): void {
  reporter.info('Post-publish plan (applied automatically on a real npm publish):');
  for (const repin of repins) {
    reporter.info(`  repin ${repin.key}: ${repin.from} -> ${repin.to}`);
  }
  for (const [name, version] of toPublish) {
    reporter.info(`  bump ${name}: ${version} -> ${computeAheadVersion(version)}`);
  }
}
