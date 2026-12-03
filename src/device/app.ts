import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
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

/** Runs the build command (if any) and checks the `.app` exists. */
export async function prepareApp(exec: Exec, config: LoadedConfig, plan: AppPlan, log: (line: string) => void = () => {}): Promise<void> {
  if (plan.kind === 'system') return;
  if (plan.build !== undefined) {
    log(`building: ${plan.build}`);
    const r = await runShell(exec, plan.build, { cwd: config.root, timeoutMs: 60 * 60_000 });
    if (r.code !== 0) throw new AppError(`the build command exited ${r.code}:\n${tail(r)}`);
  }
  if (!existsSync(plan.appPath) || !statSync(plan.appPath).isDirectory()) throw new AppError(`no .app at ${plan.appPath}${plan.build === undefined ? ' (app.appPath)' : ' after the build (app.build.output)'}`);
  if (!existsSync(join(plan.appPath, 'Info.plist'))) throw new AppError(`${plan.appPath} has no Info.plist: is it a simulator .app bundle?`);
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
