import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureGitignore, findApps, init, newJourney } from '../src/commands/init.js';
import { loadConfig } from '../src/config/load.js';
import type { Exec } from '../src/exec.js';
import { loadJourneys } from '../src/journey/load.js';
import { tempDir } from './helpers.js';

describe('diemon init', () => {
  it('--example settings copies a system-app config and three journeys', async () => {
    const dir = tempDir();
    const r = await init({ dir, example: 'settings' });
    expect(r.written).toEqual(['diemon.config.yaml', 'journeys/settings-about.yaml', 'journeys/settings-accessibility.yaml', 'journeys/settings-search.yaml']);
    const config = loadConfig(join(dir, 'diemon.config.yaml'));
    expect(config.app).toMatchObject({ bundleId: 'com.apple.Preferences' });
    expect(config.app.appPath).toBeUndefined();
    expect(config.app.build).toBeUndefined();
    expect(loadJourneys(config)).toMatchObject({ errors: [] });
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('runs/');
  });

  it('refuses to overwrite a config without --force, and unknown examples', async () => {
    const dir = tempDir();
    await init({ dir, example: 'settings' });
    await expect(init({ dir, example: 'settings' })).rejects.toThrow(/already exists/);
    await expect(init({ dir, example: 'settings', force: true })).resolves.toBeDefined();
    await expect(init({ dir: tempDir(), example: 'nope' })).rejects.toThrow(/unknown example/);
  });

  it('detects the bundle id of the one simulator .app it finds', async () => {
    const dir = tempDir();
    const app = join(dir, 'build', 'Build', 'Products', 'Debug-iphonesimulator', 'My.app');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'Info.plist'), '<plist/>');
    expect(findApps(dir)).toEqual([app]);
    const exec: Exec = async (cmd, args) => ({ code: cmd === 'plutil' && args.includes('CFBundleIdentifier') ? 0 : 1, stdout: 'com.example.detected\n', stderr: '' });
    const r = await init({ dir, exec });
    expect(r.written).toEqual(['diemon.config.yaml', 'journeys/app-launches.yaml']);
    const config = loadConfig(join(dir, 'diemon.config.yaml'));
    expect(config.app.bundleId).toBe('com.example.detected');
    expect(config.app.appPath).toBe('./build/Build/Products/Debug-iphonesimulator/My.app');
    expect(loadJourneys(config).journeys.map((j) => j.id)).toEqual(['app-launches']);
  });

  it('without an app, writes a placeholder bundle id and says so', async () => {
    const dir = tempDir();
    const r = await init({ dir });
    expect(r.notes.join(' ')).toMatch(/no simulator .app found/);
    expect(loadConfig(join(dir, 'diemon.config.yaml')).app.bundleId).toBe('com.example.myapp');
  });

  it('adds .gitignore lines once', () => {
    const dir = tempDir();
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\nruns/');
    expect(ensureGitignore(dir)).toEqual(['.diemon/', '.env']);
    expect(ensureGitignore(dir)).toEqual([]);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('node_modules/\nruns/\n\n# Diemon\n.diemon/\n.env\n');
  });

  it('diemon new scaffolds a draft journey that validates', async () => {
    const dir = tempDir();
    await init({ dir, example: 'settings' });
    const file = newJourney({ root: dir, id: 'checkout-guest' });
    expect(existsSync(file)).toBe(true);
    const j = loadJourneys(loadConfig(join(dir, 'diemon.config.yaml'))).journeys.find((x) => x.id === 'checkout-guest');
    expect(j).toMatchObject({ status: 'draft', title: 'Checkout guest' });
    expect(() => newJourney({ root: dir, id: 'checkout-guest' })).toThrow(/already exists/);
    expect(() => newJourney({ root: dir, id: 'Bad Id' })).toThrow(/lowercase/);
  });
});
