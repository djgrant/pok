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
import { commitFiles, dirtyManifests, operationInProgress } from '../src/git';
import { installPlan, isInstalled } from '../src/project';
import * as rail from '../src/rail';

const args = process.argv.slice(2);

// Set when pok relaunches itself after installing its packages. Removed from
// the environment so commands pok runs don't inherit it.
const RELAUNCH_ENV = 'POK_RELAUNCHED';
const relaunched = process.env[RELAUNCH_ENV] === '1';
delete process.env[RELAUNCH_ENV];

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
  // Without this check Bun would resolve pokit from its global cache.
  if (!isInstalled('pokit', fromDir)) return null;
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

  // The local launcher handles Ctrl-C; wait for its exit code.
  process.on('SIGINT', () => {});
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
    if (!isInstalled('@pokit/terminal', configDir)) missing.push('@pokit/terminal');
    await installOrExit(configDir, missing);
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

  const terminal =
    (await resolveModule('@pokit/terminal', configDir)) ??
    (await installOrExit(
      configDir,
      ['@pokit/terminal'],
      'Or provide reporter and prompter explicitly in your config.'
    ));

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
 * Loads a module the project has installed, or returns null when it hasn't.
 * An installed module that fails to load throws.
 */
async function resolveModule(name: string, configDir: string) {
  // Checked on disk first: Bun's resolver can load a package the project never
  // installed, from Bun's global cache.
  if (!isInstalled(name, configDir)) return null;
  return import(await resolve(name, configDir));
}

/**
 * Offers to install missing pok modules, then to commit the manifest changes,
 * then relaunches pok. Exits if the user declines or the install fails. With
 * no terminal to ask on, it reports the missing modules, followed by `hint`.
 */
async function installOrExit(pkgDir: string, moduleNames: string[], hint?: string): Promise<never> {
  const { pm, command: installCmd, adds } = installPlan(pkgDir, moduleNames);

  // A relaunched pok that still cannot resolve the modules reports the error
  // instead of offering the install again.
  if (relaunched || !process.stdin.isTTY || !process.stdout.isTTY) {
    const are = moduleNames.length === 1 ? 'is' : 'are';
    console.error(
      `Error: ${rail.list(moduleNames)} ${are} not installed in ${pkgDir}\n\n` +
        `Install with:\n  ${installCmd}\n` +
        (hint ? `\n${hint}\n` : '')
    );
    process.exit(1);
  }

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

  // Only adding a package changes package.json. A plain install leaves the
  // lockfile alone or creates it, neither of which is pok's change to commit.
  // With the manifests clean beforehand, every change after is the install's.
  const canCommit =
    adds.length > 0 && !operationInProgress(pkgDir) && dirtyManifests(pkgDir)?.files.length === 0;

  const stopSpinner = rail.spinner(`Installing ${packages}`);
  let output: string;
  let exitCode: number;
  try {
    // No stdin, so a package manager that would prompt fails instead of
    // waiting behind the spinner.
    const proc = Bun.spawn(installCmd.split(' '), {
      cwd: pkgDir,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    output = stdout + stderr;
    exitCode = await proc.exited;
  } catch {
    // Spawning throws when the package manager isn't on the PATH.
    output = `${pm} isn't installed`;
    exitCode = 1;
  }
  stopSpinner();

  if (exitCode !== 0) {
    rail.fail(`Couldn't install ${packages}`);
    const lines = output.split('\n').filter((l) => l.trim());
    for (const text of lines.slice(-15)) rail.line(styleText('dim', text));
    rail.line();
    rail.close(styleText('red', '✘ Failed'));
    process.exit(1);
  }
  rail.step(`Installed ${packages}`);

  const committed = canCommit ? await offerCommit(pkgDir, adds) : false;
  rail.line();
  rail.close(styleText('green', committed ? '✔ Committed' : '✔ Done'));

  relaunch();
}

/**
 * Offers to commit the package.json and lockfile changes the install made,
 * returning whether it committed. Only called when those files were clean
 * before the install, so the commit holds nothing but the install's changes.
 */
async function offerCommit(pkgDir: string, moduleNames: string[]): Promise<boolean> {
  const changed = dirtyManifests(pkgDir);
  if (!changed || changed.files.length === 0) return false;

  rail.line();
  if (!(await rail.confirm(`Commit ${styleText('bold', rail.list(changed.files))}?`))) return false;

  rail.line();
  const message = await rail.text(
    'Commit message',
    `chore: add ${moduleNames.map((m) => `\`${m}\``).join(', ')}`
  );
  if (!message) return false;

  const result = commitFiles(changed.root, changed.files, message);
  if (!result.ok) {
    rail.line();
    rail.warn(`Couldn't commit`);
    for (const text of result.error.split('\n')) rail.line(styleText('dim', text));
    return false;
  }
  return true;
}

// Bun caches a failed package lookup for the life of the process, so modules
// installed by this process only resolve in a new process.
function relaunch(): never {
  // The relaunched pok handles Ctrl-C; wait for its exit code.
  process.on('SIGINT', () => {});
  const proc = Bun.spawnSync([process.execPath, ...process.argv.slice(1)], {
    stdio: ['inherit', 'inherit', 'inherit'],
    env: { ...process.env, [RELAUNCH_ENV]: '1' },
  });
  // A null exit code means a signal killed it.
  process.exit(proc.exitCode ?? 1);
}

/**
 * Run pok in fallback mode when no config is found but package.json exists.
 */
async function runInFallbackMode(pkgDir: string) {
  const missing = ['@pokit/core', '@pokit/terminal'].filter((m) => !isInstalled(m, pkgDir));

  if (missing.length > 0 && isBuiltinCommand(args[0])) {
    await runBuiltinDirect(args[0]);
    return;
  }

  if (missing.length > 0) {
    await installOrExit(pkgDir, missing, 'Or run `pok init` to bootstrap a configuration.');
  }

  const core = await resolveModule('@pokit/core', pkgDir);
  const terminal = await resolveModule('@pokit/terminal', pkgDir);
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
