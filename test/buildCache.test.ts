import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILD_CACHE_DIR, describeOutcome, prune } from '../src/build/cache.js';
import { loadConfig } from '../src/config/load.js';
import { appPlan, prepareApp } from '../src/device/app.js';
import { type Exec, realExec } from '../src/exec.js';
import { tempDir } from './helpers.js';

/** git, cp and sh are real; the toolchain probes and plutil are faked (no Xcode needed). */
function fakeExec(calls: string[], over: { xcode?: string } = {}): Exec {
  return async (cmd, args, opts) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'xcodebuild') return { code: 0, stdout: over.xcode ?? 'Xcode 26.4\nBuild version 17E100', stderr: '' };
    if (cmd === 'node' || cmd === 'ruby') return { code: 0, stdout: `${cmd} 1.0.0`, stderr: '' };
    if (cmd === 'plutil') {
      const key = args[1];
      return { code: 0, stdout: key === 'CFBundleIdentifier' ? 'com.example.cached' : 'MyApp', stderr: '' };
    }
    return realExec(cmd, args, opts);
  };
}

const BUILD = 'mkdir -p build/MyApp.app && cat ios/App.swift > build/MyApp.app/MyApp && echo plist > build/MyApp.app/Info.plist && echo built >> builds.log';

function project(): string {
  const root = tempDir('diemon-cache-');
  writeFileSync(
    join(root, 'diemon.config.yaml'),
    `app:\n  bundleId: com.example.cached\n  build:\n    command: "${BUILD}"\n    output: build/MyApp.app\n`,
  );
  mkdirSync(join(root, 'ios'));
  writeFileSync(join(root, 'ios', 'App.swift'), 'print("v1")\n');
  writeFileSync(join(root, 'Gemfile.lock'), 'GEM\n');
  writeFileSync(join(root, 'app.js'), 'console.log(1)\n');
  writeFileSync(join(root, '.gitignore'), 'build/\n.diemon/\nbuilds.log\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: root });
  return root;
}

const builds = (root: string): number => (existsSync(join(root, 'builds.log')) ? readFileSync(join(root, 'builds.log'), 'utf8').trim().split('\n').length : 0);

describe('the native build cache', () => {
  it('stores a build, reuses it while the inputs are the same, and rebuilds when they change', async () => {
    const root = project();
    const config = loadConfig(join(root, 'diemon.config.yaml'));
    const plan = appPlan(config);
    const calls: string[] = [];

    const first = await prepareApp(fakeExec(calls), config, plan);
    expect(first).toMatchObject({ status: 'miss', stored: true });
    expect(builds(root)).toBe(1);

    const second = await prepareApp(fakeExec(calls), config, plan);
    expect(second).toMatchObject({ status: 'hit', key: first?.key });
    expect(builds(root)).toBe(1);
    expect(readFileSync(join(root, 'build', 'MyApp.app', 'MyApp'), 'utf8')).toBe('print("v1")\n');
    expect(calls.some((c) => c.startsWith('cp -cR') || c.startsWith('cp -R'))).toBe(true);

    // a JavaScript-only change is not an input: still a hit
    writeFileSync(join(root, 'app.js'), 'console.log(2)\n');
    expect((await prepareApp(fakeExec(calls), config, plan))?.status).toBe('hit');

    // an uncommitted native change is
    writeFileSync(join(root, 'ios', 'App.swift'), 'print("v2")\n');
    const third = await prepareApp(fakeExec(calls), config, plan);
    expect(third?.status).toBe('miss');
    expect(third?.key).not.toBe(first?.key);
    expect(builds(root)).toBe(2);

    // so is the toolchain
    expect((await prepareApp(fakeExec(calls, { xcode: 'Xcode 27.0' }), config, plan))?.status).toBe('miss');
  });

  it('does not use an entry whose executable changed, and is off with --no-build-cache or outside git', async () => {
    const root = project();
    const config = loadConfig(join(root, 'diemon.config.yaml'));
    const plan = appPlan(config);
    const first = await prepareApp(fakeExec([]), config, plan);
    const entry = join(root, BUILD_CACHE_DIR, first?.key as string);
    writeFileSync(join(entry, 'MyApp.app', 'MyApp'), 'tampered');
    expect((await prepareApp(fakeExec([]), config, plan))?.status).toBe('miss');

    const off = await prepareApp(fakeExec([]), config, plan, () => {}, { buildCache: false });
    expect(off).toEqual({ status: 'off', notes: ['turned off for this run (--no-build-cache)'] });
    expect(describeOutcome(off as never)).toBe('off: turned off for this run (--no-build-cache)');

    const plain = tempDir('diemon-nogit-');
    writeFileSync(join(plain, 'diemon.config.yaml'), readFileSync(join(root, 'diemon.config.yaml'), 'utf8'));
    mkdirSync(join(plain, 'ios'));
    writeFileSync(join(plain, 'ios', 'App.swift'), 'x\n');
    const c2 = loadConfig(join(plain, 'diemon.config.yaml'));
    const r = await prepareApp(fakeExec([]), c2, appPlan(c2));
    expect(r?.status).toBe('off');
    expect(r?.notes[0]).toContain('not in a git work tree');
  });

  it('never stores a build of another bundle id, and a failed build still fails', async () => {
    const root = project();
    writeFileSync(join(root, 'diemon.config.yaml'), readFileSync(join(root, 'diemon.config.yaml'), 'utf8').replace('com.example.cached', 'com.example.other'));
    const config = loadConfig(join(root, 'diemon.config.yaml'));
    const r = await prepareApp(fakeExec([]), config, appPlan(config));
    expect(r).toMatchObject({ status: 'miss', stored: false });
    expect(r?.notes[0]).toContain('not com.example.other');

    writeFileSync(join(root, 'diemon.config.yaml'), `app:\n  bundleId: com.example.cached\n  build:\n    command: "exit 3"\n    output: build/None.app\n`);
    const broken = loadConfig(join(root, 'diemon.config.yaml'));
    await expect(prepareApp(fakeExec([]), broken, appPlan(broken))).rejects.toThrow('the build command exited 3');
  });

  it('keeps the three most recently used entries', () => {
    const dir = tempDir('diemon-prune-');
    for (let i = 0; i < 5; i += 1) {
      const key = String(i).repeat(64);
      mkdirSync(join(dir, key));
      writeFileSync(join(dir, key, 'meta.json'), JSON.stringify({ key, app: 'a', executable: 'e', lastUsedAt: `2026-12-0${i + 1}T00:00:00Z` }));
    }
    mkdirSync(join(dir, '.tmp-leftover'));
    expect(prune(dir).sort()).toEqual(['0'.repeat(64), '1'.repeat(64)]);
    expect(readdirSync(dir).sort()).toEqual(['2'.repeat(64), '3'.repeat(64), '4'.repeat(64)]);
  });
});
