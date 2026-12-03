import { describe, expect, it } from 'vitest';
import { UsageError, parseArgs } from '../src/cliArgs.js';

describe('parseArgs', () => {
  it('parses run options, lists and repeats', () => {
    expect(parseArgs(['run', '--journey', 'a,b', '-j', 'c', '--tag=smoke', '--keep-sim', '--dry-run'])).toMatchObject({
      command: 'run',
      journeys: ['a', 'b', 'c'],
      tags: ['smoke'],
      keepSim: true,
      dryRun: true,
    });
  });

  it('parses the other commands', () => {
    expect(parseArgs(['init', '--example', 'settings'])).toMatchObject({ command: 'init', example: 'settings' });
    expect(parseArgs(['doctor', '--deep'])).toMatchObject({ command: 'doctor', deep: true });
    expect(parseArgs(['report', '20260101-000000-abc', '--open'])).toMatchObject({ command: 'report', positionals: ['20260101-000000-abc'], open: true });
    expect(parseArgs(['ui', '--port', '4401'])).toMatchObject({ command: 'ui', port: 4401 });
    expect(parseArgs(['new', 'checkout'])).toMatchObject({ command: 'new', positionals: ['checkout'] });
    expect(parseArgs(['list', '--config', 'x/diemon.config.yaml'])).toMatchObject({ command: 'list', config: 'x/diemon.config.yaml' });
    expect(parseArgs([])).toMatchObject({ command: 'help' });
    expect(parseArgs(['--version']).command).toBe('version');
    expect(parseArgs(['run', '--help']).command).toBe('help');
  });

  it('rejects unknown commands and options, misplaced options and missing values', () => {
    expect(() => parseArgs(['fly'])).toThrow(UsageError);
    expect(() => parseArgs(['run', '--nope'])).toThrow(/unknown option --nope/);
    expect(() => parseArgs(['doctor', '--keep-sim'])).toThrow(/does not apply/);
    expect(() => parseArgs(['run', '--journey'])).toThrow(/needs a value/);
    expect(() => parseArgs(['run', '--journey', '--dry-run'])).toThrow(/needs a value/);
    expect(() => parseArgs(['ui', '--port', '99999'])).toThrow(/--port/);
    expect(() => parseArgs(['new'])).toThrow(/usage: diemon new/);
    expect(() => parseArgs(['list', 'extra'])).toThrow(/unexpected argument/);
    expect(() => parseArgs(['run', '--dry-run=yes'])).toThrow(/takes no value/);
  });

  it('parses the replay, budget and build cache options of run', () => {
    expect(parseArgs(['run', '--replay']).replay).toBe('auto');
    expect(parseArgs(['run', '--replay-only']).replay).toBe('only');
    expect(parseArgs(['run', '--no-replay']).replay).toBe('off');
    expect(parseArgs(['run']).replay).toBeUndefined();
    expect(() => parseArgs(['run', '--replay', '--no-replay'])).toThrow(/only one of/);
    expect(parseArgs(['run', '--max-cost', '2.5']).maxCost).toBe(2.5);
    expect(parseArgs(['run', '--max-cost=$3']).maxCost).toBe(3);
    expect(() => parseArgs(['run', '--max-cost', 'lots'])).toThrow(/--max-cost/);
    expect(parseArgs(['run', '--no-build-cache']).noBuildCache).toBe(true);
    expect(() => parseArgs(['doctor', '--replay'])).toThrow(/does not apply/);
  });
});
