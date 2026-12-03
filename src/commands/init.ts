import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { readBundleId } from '../device/app.js';
import type { Exec } from '../exec.js';
import { CONFIG_FILE } from '../config/schema.js';
import { JOURNEYS_DIR } from '../journey/load.js';
import { EXAMPLES_DIR, TEMPLATES_DIR } from '../paths.js';

export const GITIGNORE_LINES = ['runs/', '.diemon/', '.env'];
export const EXAMPLES = ['settings'] as const;

const SKIP_DIRS = new Set(['node_modules', '.git', 'Pods', '.diemon', 'runs', 'DerivedData-tmp']);

/** Simulator `.app` bundles under `dir` (a bounded search): those in a `*-iphonesimulator` folder first. */
export function findApps(dir: string, maxDepth = 7): string[] {
  const found: string[] = [];
  const walk = (d: string, depth: number): void => {
    if (depth > maxDepth || found.length > 50) return;
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const name of entries) {
      if (SKIP_DIRS.has(name)) continue;
      const full = join(d, name);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) continue;
      if (name.endsWith('.app')) {
        if (existsSync(join(full, 'Info.plist'))) found.push(full);
        continue;
      }
      walk(full, depth + 1);
    }
  };
  walk(dir, 0);
  return found.sort((a, b) => Number(b.includes('iphonesimulator')) - Number(a.includes('iphonesimulator')) || a.localeCompare(b));
}

/** Adds the lines Diemon needs to .gitignore (creating it), each once. Returns the lines added. */
export function ensureGitignore(dir: string): string[] {
  const file = join(dir, '.gitignore');
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const have = new Set(current.split(/\r?\n/).map((l) => l.trim()));
  const missing = GITIGNORE_LINES.filter((l) => !have.has(l) && !have.has(`/${l}`));
  if (missing.length > 0) appendFileSync(file, `${current === '' || current.endsWith('\n') ? '' : '\n'}${current === '' ? '' : '\n'}# Diemon\n${missing.join('\n')}\n`);
  return missing;
}

export function renderConfigTemplate(o: { bundleId: string; appPath?: string }): string {
  const template = readFileSync(join(TEMPLATES_DIR, CONFIG_FILE), 'utf8');
  const appLines =
    o.appPath === undefined
      ? [
          '  # appPath: ./build/Build/Products/Debug-iphonesimulator/MyApp.app   # a simulator build; or use `build`:',
          '  # build:',
          '  #   command: "xcodebuild -scheme MyApp -sdk iphonesimulator -configuration Debug -derivedDataPath build"',
          '  #   output: build/Build/Products/Debug-iphonesimulator/MyApp.app',
          '  #   cache: { enabled: true }       # reuse the .app while ios/**, lock files and the toolchain are unchanged',
          '  # (with neither appPath nor build, the app must already be on the simulator, like a system app)',
        ].join('\n')
      : `  appPath: ${JSON.stringify(o.appPath)}                # a simulator build; or use build: { command, output }`;
  return template.replace('{{bundleId}}', o.bundleId).replace('{{appLines}}', appLines);
}

export type InitResult = { written: string[]; gitignore: string[]; notes: string[] };

/**
 * `diemon init`: writes diemon.config.yaml and journeys/ into `dir`. With `example`, copies a
 * built-in example (config and journeys). Otherwise the bundle id is read from `--app` or from the
 * one simulator `.app` found under `dir`. Refuses to overwrite without `force`.
 */
export async function init(o: { dir: string; example?: string; app?: string; force?: boolean; exec?: Exec }): Promise<InitResult> {
  const dir = resolve(o.dir);
  const configFile = join(dir, CONFIG_FILE);
  if (existsSync(configFile) && o.force !== true) throw new Error(`${CONFIG_FILE} already exists in ${dir} (use --force to overwrite)`);
  const written: string[] = [];
  const notes: string[] = [];
  mkdirSync(join(dir, JOURNEYS_DIR), { recursive: true });

  const copyNew = (from: string, to: string): void => {
    if (existsSync(to) && o.force !== true) {
      notes.push(`kept the existing ${relative(dir, to)}`);
      return;
    }
    copyFileSync(from, to);
    written.push(relative(dir, to));
  };

  if (o.example !== undefined) {
    if (!(EXAMPLES as readonly string[]).includes(o.example)) throw new Error(`unknown example "${o.example}" (available: ${EXAMPLES.join(', ')})`);
    const src = join(EXAMPLES_DIR, o.example);
    copyFileSync(join(src, CONFIG_FILE), configFile);
    written.push(CONFIG_FILE);
    for (const name of readdirSync(join(src, JOURNEYS_DIR)).filter((n) => n.endsWith('.yaml')).sort()) copyNew(join(src, JOURNEYS_DIR, name), join(dir, JOURNEYS_DIR, name));
  } else {
    let appPath: string | undefined = o.app === undefined ? undefined : resolve(o.app);
    if (appPath === undefined) {
      const apps = findApps(dir);
      if (apps.length === 1) appPath = apps[0];
      else if (apps.length > 1) notes.push(`found ${apps.length} .app bundles; pass --app to choose (first: ${relative(dir, apps[0] as string)})`);
    }
    let bundleId = 'com.example.myapp';
    if (appPath !== undefined) {
      if (!existsSync(join(appPath, 'Info.plist'))) throw new Error(`${appPath} is not an .app bundle (no Info.plist)`);
      const id = o.exec === undefined ? undefined : await readBundleId(o.exec, appPath);
      if (id !== undefined) bundleId = id;
      else notes.push(`could not read the bundle id of ${appPath}: set app.bundleId by hand`);
    } else {
      notes.push('no simulator .app found: set app.bundleId and app.appPath (or app.build) in diemon.config.yaml');
    }
    const rel = appPath === undefined ? undefined : relative(dir, appPath).startsWith('..') ? appPath : `./${relative(dir, appPath)}`;
    writeFileSync(configFile, renderConfigTemplate({ bundleId, ...(rel === undefined ? {} : { appPath: rel }) }));
    written.push(CONFIG_FILE);
    copyNew(join(TEMPLATES_DIR, 'first-journey.yaml'), join(dir, JOURNEYS_DIR, 'app-launches.yaml'));
  }
  const gitignore = ensureGitignore(dir);
  return { written, gitignore, notes };
}

/** `diemon new <id>`: journeys/<id>.yaml from the template. */
export function newJourney(o: { root: string; id: string; force?: boolean }): string {
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(o.id)) throw new Error('a journey id is lowercase letters, digits and "-" (like checkout-guest)');
  const file = join(o.root, JOURNEYS_DIR, `${o.id}.yaml`);
  if (existsSync(file) && o.force !== true) throw new Error(`${relative(o.root, file)} already exists (use --force to overwrite)`);
  mkdirSync(join(o.root, JOURNEYS_DIR), { recursive: true });
  const title = o.id.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());
  writeFileSync(file, readFileSync(join(TEMPLATES_DIR, 'journey.yaml'), 'utf8').replace('{{id}}', o.id).replace('{{title}}', title));
  return file;
}
