import { existsSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { BUILD_CACHE_DIR, type BuildCacheOutcome, cacheKey, computeKeyInputs, findEntry, restore, store } from '../build/cache.js';
import { DEFAULT_BUILD_INPUTS } from '../build/inputs.js';
import { configPath } from '../config/load.js';
import type { LoadedConfig } from '../config/schema.js';
import { type Exec, runShell } from '../exec.js';
import { redact } from '../safety/redact.js';
import { simctl } from './commands.js';
import type { Lease } from './simlock.js';

/** What a run installs: a built `.app`, or nothing (a system app such as Settings is already on every simulator). */
export type AppPlan = { kind: 'install'; appPath: string; build?: string } | { kind: 'system' };

export function appPlan(config: LoadedConfig): AppPlan {
  if (config.app.build !== undefined) return { kind: 'install', appPath: configPath(config, config.app.build.output), build: config.app.build.command };
  if (config.app.appPath !== undefined) return { kind: 'install', appPath: configPath(config, config.app.appPath) };
  return { kind: 'system' };
}

export function describeAppPlan(plan: AppPlan, bundleId: string): string {
  if (plan.kind === 'system') return `${bundleId} is a system app (no appPath or build): nothing is installed, it is launched as it is`;
  return `${plan.build === undefined ? '' : `build with \`${plan.build}\`, then `}install ${plan.appPath} (${bundleId})`;
}

export class AppError extends Error {
  override readonly name = 'AppError';
}

const tail = (r: { stdout: string; stderr: string }): string => redact(`${r.stdout}\n${r.stderr}`.trim()).split('\n').slice(-8).join('\n');

function checkApp(plan: { appPath: string; build?: string }): void {
  if (!existsSync(plan.appPath) || !statSync(plan.appPath).isDirectory()) throw new AppError(`no .app at ${plan.appPath}${plan.build === undefined ? ' (app.appPath)' : ' after the build (app.build.output)'}`);
  if (!existsSync(join(plan.appPath, 'Info.plist'))) throw new AppError(`${plan.appPath} has no Info.plist: is it a simulator .app bundle?`);
}

export type PrepareOptions = {
  /** false: do not use the build cache for this run (`--no-build-cache`). */
  buildCache?: boolean;
  now?: () => Date;
};

/**
 * Runs the build command (if any) and checks the `.app` exists. With a build command and the cache on, a verified
 * earlier build with the same key is restored instead of building (src/build/cache.ts). Returns what the cache did
 * (undefined when there is no build command). Only the build itself can fail this; the cache never does.
 */
export async function prepareApp(exec: Exec, config: LoadedConfig, plan: AppPlan, log: (line: string) => void = () => {}, opts: PrepareOptions = {}): Promise<BuildCacheOutcome | undefined> {
  if (plan.kind === 'system') return undefined;
  if (plan.build === undefined) {
    checkApp(plan);
    return undefined;
  }
  const now = opts.now ?? (() => new Date());
  const settings = config.app.build?.cache;
  const outcome: BuildCacheOutcome = { status: 'off', notes: [] };
  const dir = join(config.root, BUILD_CACHE_DIR);
  let key: string | undefined;
  let inputFiles = 0;
  if (opts.buildCache === false) outcome.notes.push('turned off for this run (--no-build-cache)');
  else if (settings?.enabled === false) outcome.notes.push('turned off in the config (app.build.cache.enabled: false)');
  else {
    try {
      const inputs = await computeKeyInputs({ exec, root: config.root, inputs: settings?.inputs ?? DEFAULT_BUILD_INPUTS, bundleId: config.app.bundleId, command: plan.build, output: relative(config.root, plan.appPath) });
      key = cacheKey(inputs);
      inputFiles = inputs.files.length;
      outcome.key = key;
      if (findEntry(dir, key, config.app.bundleId).ok) {
        await restore({ exec, dir, key, bundleId: config.app.bundleId, output: plan.appPath, now });
        checkApp(plan);
        log(`build cache hit (${key.slice(0, 12)}, ${inputFiles} input files): reused the earlier build, ${plan.build} was not run`);
        return { status: 'hit', key, notes: [] };
      }
    } catch (error) {
      outcome.notes.push(error instanceof Error ? error.message : String(error));
      key = undefined;
    }
  }
  log(`building: ${plan.build}`);
  const r = await runShell(exec, plan.build, { cwd: config.root, timeoutMs: 60 * 60_000 });
  if (r.code !== 0) throw new AppError(`the build command exited ${r.code}:\n${tail(r)}`);
  checkApp(plan);
  if (key === undefined) return { ...outcome, status: 'off', notes: outcome.notes.map((n) => redact(n).slice(0, 300)) };
  const stored = await store({ exec, dir, key, bundleId: config.app.bundleId, output: plan.appPath, inputFiles, now });
  return { status: 'miss', key, stored: stored.stored, notes: stored.note === undefined ? [] : [redact(stored.note).slice(0, 300)] };
}

/** The CFBundleIdentifier of a built `.app` (macOS `plutil`). */
export async function readBundleId(exec: Exec, appPath: string): Promise<string | undefined> {
  const r = await exec('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(appPath, 'Info.plist')], { timeoutMs: 15_000 });
  const id = r.stdout.trim();
  return r.code === 0 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) ? id : undefined;
}

/** `xcrun simctl --set <device set> install <udid> <app>`. */
export async function installApp(exec: Exec, lease: Lease, appPath: string): Promise<void> {
  const inv = simctl(lease.deviceSet, ['install', lease.udid, appPath]);
  const r = await exec(inv.cmd, inv.args, { cwd: inv.cwd, timeoutMs: 5 * 60_000 });
  if (r.code !== 0) throw new AppError(`simctl install failed (exit ${r.code}): ${tail(r)}`);
}
