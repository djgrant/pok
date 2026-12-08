#!/usr/bin/env bun
/**
 * pokit - Global CLI launcher for pok
 *
 * This is the global CLI entry point that:
 * 1. Searches for pok.config.ts (or .config/pok.config.ts) starting from cwd
 * 2. Loads and validates the config
 * 3. Resolves paths relative to config file location
 * 4. Calls runCli() with the config
 *
 * Install globally with: bun add -g pokit
 * Then run `pok` from any project with a pok.config.ts file.
 */

import { resolve } from 'bun';
import * as fs from 'fs';
import * as path from 'path';
import { styleText } from 'node:util';
import type { ConfigModule, LauncherSkeleton } from '../src/protocol';
import { createDefaultCommands, isBuiltinCommand, runBuiltinDirect } from '../src/builtins';
import {
  DELEGATION_ENV,
  findProjectRoot,
  shouldDelegate,
  coreSupportsTerminalDefaults,
} from '../src/delegate';
import {
  commitFiles,
  dirtyFiles,
  manifestFiles,
  operationInProgress,
  type PackageManager,
} from '../src/git';
import * as rail from '../src/rail';

const args = process.argv.slice(2);

// Step 0: Trampoline. If this project ships its own local `pokit` launcher that
// is a different installation from the one running now, re-exec it (with the
// same argv) and exit with its code. This keeps a project served entirely by
// the launcher version it pinned. Guarded against infinite recursion by the
// POK_DELEGATED env flag plus a same-install path check.
await maybeDelegate();

/**
 * Resolve the local `pokit` launcher entry from a directory, realpath-normalized.
 * Returns null when no local pokit is installed/resolvable.
 */
async function resolveLocalPokitEntry(fromDir: string): Promise<string | null> {
  try {
    const entry = await resolve('pokit', fromDir);
    return fs.realpathSync(entry);
  } catch {
    return null;
  }
}

/** The realpath of the currently-running launcher entry. */
function currentEntry(): string {
  try {
    return fs.realpathSync(import.meta.path);
  } catch {
    return import.meta.path;
  }
}

async function maybeDelegate(): Promise<void> {
  const delegated = process.env[DELEGATION_ENV] === '1';
  if (delegated) return;

  const projectRoot = findProjectRoot(process.cwd());
  if (!projectRoot) return;

  const localEntry = await resolveLocalPokitEntry(projectRoot);
  const debug = !!process.env.POK_DEBUG;

  if (!shouldDelegate({ delegated, localEntry, currentEntry: currentEntry() })) {
    if (debug) {
      console.error(
        `[pok] no delegation (running ${currentEntry()}, local=${localEntry ?? 'none'})`
      );
    }
    return;
  }

  if (debug) {
    console.error(`[pok] delegating to local launcher: ${localEntry}`);
  }

  const proc = Bun.spawnSync(['bun', localEntry!, ...args], {
    stdio: ['inherit', 'inherit', 'inherit'],
    env: { ...process.env, [DELEGATION_ENV]: '1' },
  });
  process.exit(proc.exitCode ?? 0);
}

main().catch((err: unknown) => {
  if (err && typeof err === 'object' && 'exitCode' in err) {
    const code = Number((err as { exitCode?: unknown }).exitCode);
    process.exit(Number.isFinite(code) ? code : 1);
  }
  console.error(err);
  process.exit(1);
});

async function main() {
  const processCwd = process.cwd();

  // Step 1: Find config file using simple inline search
  const configResult = findConfigFileSimple(processCwd);

  if (!configResult) {
    // Look for package.json
    const pkgJsonResult = findPackageJsonSimple(processCwd);
    if (pkgJsonResult) {
      await runInFallbackMode(pkgJsonResult.pkgDir);
      return;
    }

    if (await runBuiltinDirect(args[0])) return;

    console.error(`Error: No pok configuration or package.json found.

Run \`pok init\` to create a pok.config.ts file.
`);
    process.exit(1);
  }

  const { configPath, configDir } = configResult;

  // Step 2: Dynamically resolve @pokit/core from the project directory
  const configModule = await resolveModule('@pokit/core', configDir);

  if (!configModule) {
    // Whether the config needs @pokit/terminal is only known once core can load
    // it, so a missing terminal is installed now too. Otherwise the relaunch
    // would ask a second time and make a second commit.
    const missing = ['@pokit/core'];
    if (!(await resolveModule('@pokit/terminal', configDir))) missing.push('@pokit/terminal');
    await ensureModulesInstalled(configDir, missing);

    const installCmd = getInstallCommand(configDir, missing);
    console.error(
      `Error: ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not installed in ${configDir}\n\n` +
        'Install with:\n' +
        `  ${installCmd}\n`
    );
    process.exit(1);
  }

  // Step 3: Load and validate config using the dynamically imported module
  let config: LauncherSkeleton;
  try {
    const rawConfig = await import(configPath);
    config = configModule.validateConfig(rawConfig.default, configPath);
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error(`Error: Failed to load config from ${configPath}\n`);
    console.error(errorMessage);
    process.exit(1);
  }

  // Step 4: Resolve paths relative to config file location
  // appDir is relative to configDir, commandsDir is relative to appDir
  const appDir = path.resolve(configDir, config.appDir);
  const commandsDir = config.commandsDir ? path.resolve(appDir, config.commandsDir) : undefined;
  const cwd = path.resolve(configDir, config.cwd);

  // Step 5: Resolve default terminal UI for any UI surface the config omitted.
  const ui = await resolveTerminalDefaults(configDir, config, configModule);

  // Step 6: Import core and call runCli with config adapters
  // (In merged architecture, configModule and core are the same package)
  const { runCli, defineCommand, supportsDefaultCommands } = configModule as any;

  // Older project cores predate overridable launcher defaults. Keep launcher
  // commands available there with their historical reserved-name behavior.
  if (!supportsDefaultCommands && isBuiltinCommand(args[0])) {
    await runBuiltinDirect(args[0]);
    return;
  }

  await runCli(process.argv.slice(2), {
    commandsDir,
    appDir,
    projectRoot: cwd, // core uses projectRoot, config uses cwd
    appName: config.appName,
    version: config.version,
    reporterAdapter: config.reporter ?? ui?.reporter,
    prompter: config.prompter ?? ui?.prompter,
    navigator: config.navigator ?? ui?.navigator,
    pmScripts: config.pmScripts,
    pmCommands: config.pmCommands,
    defaultCommands: createDefaultCommands(defineCommand),
    plugins: config.plugins,
  });
}

/**
 * Resolve the default terminal UI (@pokit/terminal) when the config omits any
 * of the reporter/prompter/navigator surfaces. Returns null when the config
 * already provides both a reporter and a prompter (nothing to fill in).
 */
async function resolveTerminalDefaults(
  configDir: string,
  config: LauncherSkeleton,
  core: unknown
): Promise<{ reporter: unknown; prompter: unknown; navigator: unknown } | null> {
  // A navigator default is only meaningful when the resolved core actually
  // supports the navigator surface. An older core (pre zero-config) ignores it,
  // so we must not treat a missing navigator as a reason to pull in
  // @pokit/terminal — otherwise an explicit-adapter config on an old core would
  // needlessly resolve (and leak) the terminal package.
  const coreSupportsNavigator = coreSupportsTerminalDefaults(core);
  const needsNavigator = !config.navigator && coreSupportsNavigator;

  if (config.reporter && config.prompter && !needsNavigator) {
    return null;
  }

  const terminal = await resolveModule('@pokit/terminal', configDir);
  if (!terminal) {
    await ensureModulesInstalled(configDir, ['@pokit/terminal']);
  }

  if (!terminal || typeof terminal.createTerminalUI !== 'function') {
    const installCmd = getInstallCommand(configDir, ['@pokit/terminal']);
    console.error(
      `Error: pok.config.ts omits a reporter/prompter and the default UI (@pokit/terminal) is not installed.\n\n` +
        `Install it with:\n  ${installCmd}\n\n` +
        `Or provide reporter and prompter explicitly in your config.`
    );
    process.exit(1);
  }

  return terminal.createTerminalUI({ theme: config.theme });
}

/**
 * Simple inline config file search (no external dependencies).
 * Searches for pok.config.ts starting from startDir, walking up the tree.
 */
function findConfigFileSimple(startDir: string): { configPath: string; configDir: string } | null {
  let dir = startDir;

  while (true) {
    // Check for pok.config.ts in current directory
    const configPath = path.join(dir, 'pok.config.ts');
    if (fs.existsSync(configPath)) {
      return { configPath, configDir: dir };
    }

    // Check for .config/pok.config.ts
    const dotConfigPath = path.join(dir, '.config', 'pok.config.ts');
    if (fs.existsSync(dotConfigPath)) {
      return { configPath: dotConfigPath, configDir: dir };
    }

    // Move up to parent directory
    const parentDir = path.dirname(dir);
    if (parentDir === dir) {
      // Reached filesystem root
      return null;
    }
    dir = parentDir;
  }
}

/**
 * Simple inline package.json search.
 */
function findPackageJsonSimple(startDir: string): { pkgPath: string; pkgDir: string } | null {
  let dir = startDir;

  while (true) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      return { pkgPath, pkgDir: dir };
    }

    const parentDir = path.dirname(dir);
    if (parentDir === dir) {
      return null;
    }
    dir = parentDir;
  }
}

/**
 * Try to resolve a module from the project directory, then from the launcher's own dependencies.
 */
async function resolveModule(name: string, configDir: string) {
  try {
    // 1. Try resolving from the project's node_modules
    const projectModulePath = await resolve(name, configDir);
    return await import(projectModulePath);
  } catch {
    try {
      // 2. Try resolving from the launcher's own dependencies
      return await import(name);
    } catch {
      return null;
    }
  }
}

/**
 * Detect the package manager and workspace status.
 */
function getPMInfo(projectRoot: string): {
  name: PackageManager;
  isWorkspaceRoot: boolean;
} {
  let name: PackageManager = 'npm';
  let isWorkspaceRoot = false;

  if (fs.existsSync(path.join(projectRoot, 'pnpm-lock.yaml'))) {
    name = 'pnpm';
    if (fs.existsSync(path.join(projectRoot, 'pnpm-workspace.yaml'))) {
      isWorkspaceRoot = true;
    }
  } else if (
    fs.existsSync(path.join(projectRoot, 'bun.lockb')) ||
    fs.existsSync(path.join(projectRoot, 'bun.lock'))
  ) {
    name = 'bun';
    // Bun doesn't strictly require a flag for root, but we can detect it
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8'));
      if (pkg.workspaces) isWorkspaceRoot = true;
    } catch {}
  } else if (fs.existsSync(path.join(projectRoot, 'yarn.lock'))) {
    name = 'yarn';
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8'));
      if (pkg.workspaces) isWorkspaceRoot = true;
    } catch {}
  } else {
    name = 'npm';
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8'));
      if (pkg.workspaces) isWorkspaceRoot = true;
    } catch {}
  }

  return { name, isWorkspaceRoot };
}

/**
 * Generate the appropriate installation command for the detected PM.
 */
function getInstallCommand(pkgDir: string, moduleNames: string[]): string {
  const { name, isWorkspaceRoot } = getPMInfo(pkgDir);
  const modules = moduleNames.join(' ');

  switch (name) {
    case 'pnpm':
      return `pnpm add -D ${modules}${isWorkspaceRoot ? ' -w' : ''}`;
    case 'yarn':
      return `yarn add -D ${modules}${isWorkspaceRoot ? ' -W' : ''}`;
    case 'bun':
      return `bun add -d ${modules}`;
    case 'npm':
    default:
      return `npm install --save-dev ${modules}`;
  }
}

/**
 * Offers to install missing pok modules, then to commit the manifest changes.
 * Returns without asking when there is no terminal to ask on, so the caller
 * can report the missing modules. Otherwise it does not return: pok relaunches
 * after a successful install and exits if the user declines or it fails.
 */
async function ensureModulesInstalled(pkgDir: string, moduleNames: string[]): Promise<void> {
  // A relaunched pok that still cannot resolve the modules reports the error
  // instead of offering the install again.
  if (process.env[RELAUNCH_ENV] === '1') return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return;

  const installCmd = getInstallCommand(pkgDir, moduleNames);
  const them = moduleNames.length === 1 ? 'it' : 'them';
  const packages = rail.list(moduleNames);

  console.log();
  rail.open('pok');
  rail.line();
  rail.line(
    moduleNames.length === 1
      ? 'pok needs this package installed in the project:'
      : 'pok needs these packages installed in the project:'
  );
  for (const name of moduleNames) rail.line(`  ${styleText('cyan', name)}`);
  rail.line();

  if (!(await rail.confirm(`Install ${them} with ${styleText('bold', installCmd)}?`))) {
    rail.line();
    rail.close(`pok can't run without ${them}. To install ${them} yourself, run:`, installCmd);
    process.exit(1);
  }
  rail.line();

  const pm = getPMInfo(pkgDir).name;
  const before = operationInProgress(pkgDir) ? null : snapshotManifests(pkgDir, pm);

  const stopSpinner = rail.spinner(`Installing ${packages}`);
  const { $ } = await import('bun');
  const result = await $`${{ raw: installCmd }}`.cwd(pkgDir).quiet().nothrow();
  stopSpinner();

  if (result.exitCode !== 0) {
    rail.fail(`Couldn't install ${packages}`);
    const output = `${result.stdout}${result.stderr}`.split('\n').filter((l) => l.trim());
    for (const text of output) rail.line(styleText('dim', text));
    rail.line();
    rail.close(styleText('red', '✘ Failed'));
    process.exit(1);
  }
  rail.step(`Installed ${packages}`);

  const committed = before ? await offerCommit(pkgDir, pm, before, moduleNames) : false;
  rail.line();
  rail.close(styleText('green', committed ? '✔ Committed' : '✔ Done'));

  relaunch();
}

type ManifestSnapshot = Map<string, string | null>;

/**
 * Records the contents of the manifests that already have uncommitted changes,
 * or returns null outside a git repo.
 */
function snapshotManifests(pkgDir: string, pm: PackageManager): ManifestSnapshot | null {
  const dirty = dirtyFiles(pkgDir, manifestFiles(pkgDir, pm));
  if (!dirty) return null;
  return new Map([...dirty].map((f) => [f, readOrNull(f)]));
}

function readOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * Offers to commit the package.json and lockfile changes the install made,
 * returning whether it committed. Makes no offer when the install changed a
 * file that already had uncommitted changes: committing it would sweep up the
 * user's edits, and leaving it out would commit a lockfile that doesn't match
 * the committed package.json.
 */
async function offerCommit(
  pkgDir: string,
  pm: PackageManager,
  before: ManifestSnapshot,
  moduleNames: string[]
): Promise<boolean> {
  // Looked up again because npm may have created the lockfile.
  const candidates = manifestFiles(pkgDir, pm);
  const dirty = dirtyFiles(pkgDir, candidates);
  if (!dirty) return false;

  const relative = (files: string[]) => rail.list(files.map((f) => path.relative(pkgDir, f)));
  const clashes = [...before].filter(([f, contents]) => readOrNull(f) !== contents).map(([f]) => f);
  if (clashes.length > 0) {
    rail.line();
    rail.line(
      styleText(
        'dim',
        `Not offering to commit: ${relative(clashes)} already had uncommitted changes.`
      )
    );
    return false;
  }

  const changed = candidates.filter((f) => dirty.has(f) && !before.has(f));
  if (changed.length === 0) return false;

  rail.line();
  if (!(await rail.confirm(`Commit ${styleText('bold', relative(changed))}?`))) return false;

  const result = commitFiles(
    pkgDir,
    changed,
    `chore: add ${moduleNames.map((m) => `\`${m}\``).join(', ')}`
  );
  if (!result.ok) {
    rail.line();
    rail.warn(`Couldn't commit`);
    for (const text of result.error.split('\n')) rail.line(styleText('dim', text));
    return false;
  }
  return true;
}

const RELAUNCH_ENV = 'POK_RELAUNCHED';

// Bun caches a failed package lookup for the life of the process, so modules
// installed by this process only resolve in a new process.
function relaunch(): never {
  const proc = Bun.spawnSync([process.execPath, ...process.argv.slice(1)], {
    stdio: ['inherit', 'inherit', 'inherit'],
    env: { ...process.env, [RELAUNCH_ENV]: '1' },
  });
  process.exit(proc.exitCode ?? 0);
}

/**
 * Run pok in fallback mode when no config is found but package.json exists.
 */
async function runInFallbackMode(pkgDir: string) {
  const core = await resolveModule('@pokit/core', pkgDir);
  const terminal = await resolveModule('@pokit/terminal', pkgDir);

  if ((!core || !terminal) && isBuiltinCommand(args[0])) {
    await runBuiltinDirect(args[0]);
    return;
  }

  if (!core || !terminal) {
    const missing = [];
    if (!core) missing.push('@pokit/core');
    if (!terminal) missing.push('@pokit/terminal');

    await ensureModulesInstalled(pkgDir, missing);

    const installCmd = getInstallCommand(pkgDir, missing);
    console.error(
      `Error: Required pok modules not found.\n\n` +
        `Install them in your project to enable the fallback menu:\n` +
        `  ${installCmd}\n\n` +
        `Or run \`pok init\` to bootstrap a configuration.`
    );
    process.exit(1);
  }

  const { runCli, defineCommand, supportsDefaultCommands } = core;
  const { createTerminalUI } = terminal;
  const ui = createTerminalUI();

  if (!supportsDefaultCommands && isBuiltinCommand(args[0])) {
    await runBuiltinDirect(args[0]);
    return;
  }

  await runCli(process.argv.slice(2), {
    projectRoot: pkgDir,
    appName: path.basename(pkgDir),
    reporterAdapter: ui.reporter,
    prompter: ui.prompter,
    navigator: ui.navigator,
    pmScripts: true,
    pmCommands: true,
    defaultCommands: createDefaultCommands(defineCommand),
  });
}
