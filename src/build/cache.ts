import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Exec } from '../exec.js';
import { redact } from '../safety/redact.js';

/**
 * The native build cache: a verified copy of the `.app` that `app.build.command` produced, keyed by a sha256
 * over everything that can change the binary. When the key of the next build is the same, the copy is restored
 * (`cp -cR`, an APFS clone) instead of running the build command.
 *
 * THE KEY: the git blob id of every file matched by `app.build.cache.inputs` (tracked or untracked-but-not-ignored,
 * hashed from the working tree, so uncommitted edits count), `xcodebuild -version`, `node --version`,
 * `ruby --version`, the bundle id, the build command and its output path, and this module's schema version.
 * A wrong hit would test the wrong binary, so anything Diemon cannot read turns the cache OFF for that build
 * (a note in the report); nothing about the cache is ever fatal.
 *
 * THE ENTRY: `.diemon/build-cache/<key>/<App>.app` and `meta.json` (key, bundle id, executable name and its
 * sha256). Before a hit is used, the entry is verified: the meta names the same key and bundle id, and the
 * executable's sha256 is unchanged. Entries are written to a temporary directory and renamed into place; the
 * 3 most recently used are kept.
 */

export const BUILD_CACHE_SCHEMA = 1;
export const BUILD_CACHE_KEEP = 3;
export const BUILD_CACHE_DIR = join('.diemon', 'build-cache');
const META = 'meta.json';
const KEY = /^[0-9a-f]{64}$/;
const PROBE_MS = 60_000;
const COPY_MS = 10 * 60_000;

export type BuildCacheStatus = 'hit' | 'miss' | 'off';

/** What the cache did for one build. */
export type BuildCacheOutcome = {
  status: BuildCacheStatus;
  key?: string;
  /** On a miss: whether the new build was stored. */
  stored?: boolean;
  /** Why the cache was off, or what went wrong with it. */
  notes: string[];
};

type Meta = { schema: number; key: string; bundleId: string; app: string; executable: string; executableSha256: string; createdAt: string; lastUsedAt: string; inputFiles: number };

const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

/** JSON with sorted object keys, so equal inputs always hash the same. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
}

export class BuildCacheError extends Error {
  override readonly name = 'BuildCacheError';
}

export type KeyInputs = {
  schema: number;
  files: Array<[string, string]>;
  toolchain: { xcodebuild: string; node: string; ruby: string };
  bundleId: string;
  command: string;
  output: string;
};

/** A pathspec glob (`ios/**`) as git's magic pathspec, relative to the working directory. */
export function pathspec(glob: string): string {
  if (glob.startsWith(':')) throw new BuildCacheError(`an input must be a plain glob, not a git magic pathspec: ${glob}`);
  return `:(glob)${glob}`;
}

async function probe(exec: Exec, cmd: string, args: string[], cwd: string): Promise<string> {
  const r = await exec(cmd, args, { cwd, timeoutMs: PROBE_MS });
  return r.code === 0 ? r.stdout.trim() : `unavailable (exit ${r.code})`;
}

/** Everything that makes up the key; throws `BuildCacheError` when it cannot be read (the cache is then off). */
export async function computeKeyInputs(o: { exec: Exec; root: string; inputs: readonly string[]; bundleId: string; command: string; output: string }): Promise<KeyInputs> {
  const inside = await o.exec('git', ['rev-parse', '--is-inside-work-tree'], { cwd: o.root, timeoutMs: PROBE_MS });
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') throw new BuildCacheError('the project is not in a git work tree, so the build inputs cannot be hashed');
  const ls = await o.exec('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...o.inputs.map(pathspec)], { cwd: o.root, timeoutMs: PROBE_MS });
  if (ls.code !== 0) throw new BuildCacheError(`git ls-files failed (exit ${ls.code}): ${redact(ls.stderr.trim()).slice(0, 200)}`);
  const paths = [...new Set(ls.stdout.split('\0').filter((p) => p !== ''))].sort();
  if (paths.some((p) => p.includes('\n'))) throw new BuildCacheError('an input path holds a newline');
  // a tracked file deleted in the work tree is listed by --cached but cannot be hashed; it is simply absent
  const present = paths.filter((p) => existsSync(join(o.root, p)) && statSync(join(o.root, p)).isFile());
  if (present.length === 0) throw new BuildCacheError(`no file matches app.build.cache.inputs (${o.inputs.join(', ')}): a key without inputs could reuse a stale build`);
  const hashed = await o.exec('git', ['hash-object', '--stdin-paths'], { cwd: o.root, timeoutMs: COPY_MS, input: `${present.join('\n')}\n` });
  if (hashed.code !== 0) throw new BuildCacheError(`git hash-object failed (exit ${hashed.code}): ${redact(hashed.stderr.trim()).slice(0, 200)}`);
  const oids = hashed.stdout.trim().split('\n');
  if (oids.length !== present.length || oids.some((x) => !/^[0-9a-f]{40,64}$/.test(x))) throw new BuildCacheError('git hash-object printed something unexpected');
  const [xcodebuild, node, ruby] = await Promise.all([probe(o.exec, 'xcodebuild', ['-version'], o.root), probe(o.exec, 'node', ['--version'], o.root), probe(o.exec, 'ruby', ['--version'], o.root)]);
  return { schema: BUILD_CACHE_SCHEMA, files: present.map((p, i) => [p, oids[i] as string]), toolchain: { xcodebuild, node, ruby }, bundleId: o.bundleId, command: o.command, output: o.output };
}

export const cacheKey = (inputs: KeyInputs): string => sha256(canonicalJson(inputs));

/** `plutil -extract <key> raw` of a built app's Info.plist. */
async function plistValue(exec: Exec, appPath: string, key: string): Promise<string | undefined> {
  const r = await exec('plutil', ['-extract', key, 'raw', '-o', '-', join(appPath, 'Info.plist')], { timeoutMs: PROBE_MS });
  const v = r.stdout.trim();
  return r.code === 0 && /^[A-Za-z0-9][A-Za-z0-9._ -]{0,199}$/.test(v) ? v : undefined;
}

function readMeta(entry: string): Meta | undefined {
  try {
    const m = JSON.parse(readFileSync(join(entry, META), 'utf8')) as Meta;
    return typeof m.key === 'string' && typeof m.app === 'string' && typeof m.executable === 'string' ? m : undefined;
  } catch {
    return undefined;
  }
}

/** `cp -cR` (an APFS clone), then plain `cp -R` where cloning is not supported. */
async function copyTree(exec: Exec, from: string, to: string): Promise<void> {
  let r = await exec('cp', ['-cR', from, to], { timeoutMs: COPY_MS });
  if (r.code !== 0) {
    rmSync(to, { recursive: true, force: true });
    r = await exec('cp', ['-R', from, to], { timeoutMs: COPY_MS });
  }
  if (r.code !== 0) throw new BuildCacheError(`cp failed (exit ${r.code}): ${redact(r.stderr.trim()).slice(0, 200)}`);
}

/** The verified entry for `key`, or why there is none. Pure reads. */
export function findEntry(dir: string, key: string, bundleId: string): { ok: true; app: string; meta: Meta } | { ok: false; reason: string } {
  if (!KEY.test(key)) return { ok: false, reason: 'not a key' };
  const entry = join(dir, key);
  if (!existsSync(entry)) return { ok: false, reason: 'no entry' };
  const meta = readMeta(entry);
  if (meta === undefined) return { ok: false, reason: 'the entry has no readable meta.json' };
  if (meta.key !== key || meta.schema !== BUILD_CACHE_SCHEMA) return { ok: false, reason: 'the entry was written for another key' };
  if (meta.bundleId !== bundleId) return { ok: false, reason: `the entry is ${meta.bundleId}, not ${bundleId}` };
  const app = join(entry, meta.app);
  const exe = join(app, meta.executable);
  if (!existsSync(join(app, 'Info.plist')) || !existsSync(exe)) return { ok: false, reason: 'the entry is incomplete' };
  if (sha256(readFileSync(exe)) !== meta.executableSha256) return { ok: false, reason: "the entry's executable changed since it was stored" };
  return { ok: true, app, meta };
}

/** Restores the entry for `key` to `output`. Throws `BuildCacheError` when it cannot. */
export async function restore(o: { exec: Exec; dir: string; key: string; bundleId: string; output: string; now: () => Date }): Promise<void> {
  const found = findEntry(o.dir, o.key, o.bundleId);
  if (!found.ok) throw new BuildCacheError(found.reason);
  rmSync(o.output, { recursive: true, force: true });
  mkdirSync(dirname(o.output), { recursive: true });
  await copyTree(o.exec, found.app, o.output);
  writeFileSync(join(o.dir, o.key, META), `${JSON.stringify({ ...found.meta, lastUsedAt: o.now().toISOString() }, null, 2)}\n`);
}

/** Stores a fresh build under `key`, then keeps the most recently used entries. Never throws: the result says what happened. */
export async function store(o: { exec: Exec; dir: string; key: string; bundleId: string; output: string; inputFiles: number; now: () => Date; keep?: number }): Promise<{ stored: boolean; note?: string }> {
  const tmp = join(o.dir, `.tmp-${o.key.slice(0, 12)}-${randomBytes(4).toString('hex')}`);
  try {
    const built = await plistValue(o.exec, o.output, 'CFBundleIdentifier');
    if (built !== o.bundleId) return { stored: false, note: `the build is ${built ?? 'an app without a readable bundle id'}, not ${o.bundleId}: not cached` };
    const executable = await plistValue(o.exec, o.output, 'CFBundleExecutable');
    if (executable === undefined || executable.includes('/') || !existsSync(join(o.output, executable))) return { stored: false, note: 'the build has no readable CFBundleExecutable: not cached' };
    mkdirSync(tmp, { recursive: true });
    const name = basename(o.output);
    await copyTree(o.exec, o.output, join(tmp, name));
    const at = o.now().toISOString();
    const meta: Meta = { schema: BUILD_CACHE_SCHEMA, key: o.key, bundleId: o.bundleId, app: name, executable, executableSha256: sha256(readFileSync(join(tmp, name, executable))), createdAt: at, lastUsedAt: at, inputFiles: o.inputFiles };
    writeFileSync(join(tmp, META), `${JSON.stringify(meta, null, 2)}\n`);
    rmSync(join(o.dir, o.key), { recursive: true, force: true });
    renameSync(tmp, join(o.dir, o.key));
    prune(o.dir, o.keep ?? BUILD_CACHE_KEEP);
    return { stored: true };
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true });
    return { stored: false, note: `could not store the build: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Keeps the `keep` most recently used entries (and removes leftovers of interrupted stores). */
export function prune(dir: string, keep: number = BUILD_CACHE_KEEP): string[] {
  if (!existsSync(dir)) return [];
  const removed: string[] = [];
  const entries: { key: string; used: string }[] = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.tmp-')) {
      rmSync(join(dir, name), { recursive: true, force: true });
      continue;
    }
    if (!KEY.test(name)) continue;
    entries.push({ key: name, used: readMeta(join(dir, name))?.lastUsedAt ?? '' });
  }
  entries.sort((a, b) => (a.used < b.used ? 1 : a.used > b.used ? -1 : 0));
  for (const e of entries.slice(keep)) {
    rmSync(join(dir, e.key), { recursive: true, force: true });
    removed.push(e.key);
  }
  return removed;
}

/** `hit (3f2a9c1d04be)`, `miss, stored (...)`, `off: <why>` */
export function describeOutcome(o: BuildCacheOutcome): string {
  const key = o.key === undefined ? '' : ` (${o.key.slice(0, 12)})`;
  if (o.status === 'hit') return `hit${key}`;
  if (o.status === 'miss') return `miss${o.stored === true ? ', stored' : ''}${key}`;
  return `off${o.notes.length === 0 ? '' : `: ${o.notes[0]}`}`;
}
