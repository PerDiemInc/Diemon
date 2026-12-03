import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, expandVariables, parseConfig } from '../src/config/load.js';
import { renderConfigTemplate } from '../src/commands/init.js';

describe('config', () => {
  it('applies defaults to a minimal config', () => {
    const c = parseConfig('app:\n  bundleId: com.example.app\n', '/tmp/x/diemon.config.yaml');
    expect(c.app.bundleId).toBe('com.example.app');
    expect(c.simulator.device).toBe('iPhone 16');
    expect(c.agent).toEqual({ model: 'sonnet', maxTurns: 80, timeoutMinutes: 15 });
    expect(c.hooks).toEqual({ beforeRun: '', beforeJourney: '', afterRun: '' });
    expect(c.safety.neverPress).toContain('Pay');
    expect(c.safety.secrets).toEqual(['.env']);
    expect(c.runsDir).toBe('runs');
    expect(c.app.urlSchemes).toEqual([]);
    expect(c.root).toBe('/tmp/x');
  });

  it('accepts the full DESIGN.md example', () => {
    const c = parseConfig(`
app:
  bundleId: com.example.myapp
  appPath: ./build/MyApp.app
simulator:
  device: "iPhone 16"
  runtime: "iOS 18.4"
agent: { model: sonnet, maxTurns: 80, timeoutMinutes: 15 }
hooks: { beforeRun: "docker compose up -d", beforeJourney: "", afterRun: "docker compose down" }
logs: { api: ./logs/api.log }
safety: { neverPress: ["Pay", "Buy"], secrets: [".env"] }
signIn:
  steps:
    - { tap: "Sign in" }
    - { type: "\${DIEMON_TEST_EMAIL}", into: "Email" }
    - { waitFor: "Home" }
`);
    expect(c.logs.api).toBe('./logs/api.log');
    expect(c.signIn?.steps).toHaveLength(3);
    expect(c.simulator.runtime).toBe('iOS 18.4');
  });

  it('rejects unknown keys, missing bundleId, appPath with build, and web url schemes', () => {
    expect(() => parseConfig('app: { bundleId: com.x.y }\nbogus: 1\n')).toThrow(/unknown key "bogus"/);
    expect(() => parseConfig('app: {}\n')).toThrow(ConfigError);
    expect(() => parseConfig('app: { bundleId: com.x.y, appPath: a.app, build: { command: make, output: a.app } }\n')).toThrow(/either appPath or build/);
    expect(() => parseConfig('app: { bundleId: com.x.y, urlSchemes: [https] }\n')).toThrow(/own schemes/);
    expect(() => parseConfig('app: { bundleId: "-rf" }\n')).toThrow(/bundle id/);
    expect(() => parseConfig('app: [\n')).toThrow(/not valid YAML/);
  });

  it('expands ${VAR} from the given variables and names missing ones', () => {
    expect(expandVariables('a ${X} b', { X: '1' })).toBe('a 1 b');
    expect(() => expandVariables('${NOPE} ${ALSO}', {})).toThrow(/NOPE, ALSO not set/);
  });

  it('the example and init templates are valid configs', () => {
    const example = readFileSync(join(import.meta.dirname, '..', 'examples', 'settings', 'diemon.config.yaml'), 'utf8');
    expect(parseConfig(example).app.bundleId).toBe('com.apple.Preferences');
    expect(parseConfig(renderConfigTemplate({ bundleId: 'com.example.app' })).app.appPath).toBeUndefined();
    expect(parseConfig(renderConfigTemplate({ bundleId: 'com.example.app', appPath: './build/A.app' })).app.appPath).toBe('./build/A.app');
  });
});
