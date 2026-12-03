import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config/load.js';
import { JourneyError, journeyConfigProblems, loadJourneys, parseJourney, selectJourneys } from '../src/journey/load.js';

const base = (extra = ''): string => `id: demo
title: Demo
intent: Tap things.
checks:
  - id: a
    description: A is there
    expect: { element: { label: "A" } }
${extra}`;

describe('journey schema', () => {
  it('applies defaults (active, fresh, required, present)', () => {
    const j = parseJourney(base(), 'journeys/demo.yaml');
    expect(j.status).toBe('active');
    expect(j.start).toBe('fresh');
    expect(j.checks[0]?.required).toBe(true);
    expect(j.checks[0]?.expect).toEqual({ element: { label: 'A' }, state: 'present' });
  });

  it('accepts every check kind', () => {
    const j = parseJourney(
      `id: demo
title: Demo
intent: x
checks:
  - { id: el, description: d, expect: { element: { text: "General", role: StaticText }, state: absent } }
  - { id: lg, description: d, expect: { log: { source: api, pattern: "POST /v1/orders 201", minCount: 1 } } }
  - { id: cm, description: d, expect: { command: { run: "./check.sh", timeoutSeconds: 30 } } }
  - { id: jd, required: false, description: d, expect: { judged: { question: "Is it blue?" } } }
`,
      'demo.yaml',
    );
    expect(j.checks.map((c) => Object.keys(c.expect)[0])).toEqual(['element', 'log', 'command', 'judged']);
  });

  it('refuses bad journeys with readable errors', () => {
    expect(() => parseJourney(base().replace('id: demo', 'id: Demo_1'), 'Demo_1.yaml')).toThrow(/lowercase/);
    expect(() => parseJourney(base(), 'other.yaml')).toThrow(/must match the file name/);
    expect(() => parseJourney(base('  - { id: a, description: again, expect: { element: { label: B } } }'), 'demo.yaml')).toThrow(/duplicate check id a/);
    expect(() => parseJourney(base().replace('description: A is there', 'required: false\n    description: A'), 'demo.yaml')).toThrow(/at least one check must be required/);
    expect(() => parseJourney(base().replace('{ label: "A" }', '{ labelPattern: "(a+)+" }'), 'demo.yaml')).toThrow(/nested quantifier/);
    expect(() => parseJourney(base().replace('{ label: "A" }', '{ labelPattern: ".*" }'), 'demo.yaml')).toThrow(/empty text/);
    expect(() => parseJourney(base().replace('{ label: "A" }', '{ enabled: true }'), 'demo.yaml')).toThrow(/at least one of/);
    expect(() => parseJourney(base().replace('{ label: "A" }', '{ label: "A", bogus: 1 }'), 'demo.yaml')).toThrow(JourneyError);
  });

  it('the Settings example journeys load and their checks are valid', () => {
    const config = parseConfig('app: { bundleId: com.apple.Preferences }\n', join(import.meta.dirname, '..', 'examples', 'settings', 'diemon.config.yaml'));
    const { journeys, errors } = loadJourneys(config);
    expect(errors).toEqual([]);
    expect(journeys.map((j) => j.id)).toEqual(['settings-about', 'settings-accessibility', 'settings-search']);
    for (const j of journeys) expect(journeyConfigProblems(j, config)).toEqual([]);
  });

  it('reports a log source the config does not define and a signed-in start without signIn', () => {
    const j = parseJourney(base('  - { id: l, description: d, expect: { log: { source: api, pattern: x } } }').replace('title: Demo', 'title: Demo\nstart: signed-in'), 'demo.yaml');
    const config = parseConfig('app: { bundleId: com.x.y }\n');
    expect(journeyConfigProblems(j, config)).toEqual([expect.stringMatching(/log "api"/), expect.stringMatching(/signIn/)]);
  });

  it('selects active journeys by default, named ones whatever their status, and filters by tag', () => {
    const mk = (id: string, status: string, tags: string[]) => parseJourney(base().replace('id: demo', `id: ${id}\nstatus: ${status}\ntags: [${tags.join(', ')}]`), `${id}.yaml`);
    const all = [mk('a', 'active', ['smoke']), mk('b', 'draft', ['smoke']), mk('c', 'quarantined', []), mk('d', 'active', [])];
    expect(selectJourneys(all, {}).map((j) => j.id)).toEqual(['a', 'd']);
    expect(selectJourneys(all, { ids: ['b', 'c'] }).map((j) => j.id)).toEqual(['b', 'c']);
    expect(selectJourneys(all, { tags: ['smoke'] }).map((j) => j.id)).toEqual(['a']);
    expect(() => selectJourneys(all, { ids: ['zzz'] })).toThrow(/unknown journey: zzz/);
  });
});
