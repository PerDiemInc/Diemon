import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { zodProblems } from '../config/load.js';
import type { LoadedConfig } from '../config/schema.js';
import { type Journey, checkKind, journeySchema } from './schema.js';

export const JOURNEYS_DIR = 'journeys';

/** `diemon sync` writes proposed edits as journeys/<id>.proposed.yaml next to the original; they are not journeys until a person accepts them. */
export const PROPOSED = /\.proposed\.ya?ml$/;

/** The proposed edits waiting next to the journeys (file names). */
export function proposedEdits(config: Pick<LoadedConfig, 'root'>): string[] {
  const dir = join(config.root, JOURNEYS_DIR);
  return existsSync(dir) ? readdirSync(dir).filter((n) => PROPOSED.test(n)).sort() : [];
}

export class JourneyError extends Error {
  override readonly name = 'JourneyError';
}

export type LoadedJourney = Journey & { file: string };

/** Parses and validates one journey's YAML text. */
export function parseJourney(text: string, file: string): LoadedJourney {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    throw new JourneyError(`${file} is not valid YAML: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
  }
  const parsed = journeySchema.safeParse(raw ?? {});
  if (!parsed.success) throw new JourneyError(`${file} is invalid: ${zodProblems(parsed.error)}`);
  const stem = basename(file).replace(/\.ya?ml$/, '');
  if (stem !== parsed.data.id) throw new JourneyError(`${file}: the id "${parsed.data.id}" must match the file name (${parsed.data.id}.yaml)`);
  return { ...parsed.data, file };
}

export function loadJourneyFile(file: string): LoadedJourney {
  return parseJourney(readFileSync(file, 'utf8'), file);
}

/** Every journeys/*.yaml next to the config, sorted by id. Invalid files are reported, not skipped silently. */
export function loadJourneys(config: Pick<LoadedConfig, 'root'>): { journeys: LoadedJourney[]; errors: string[] } {
  const dir = join(config.root, JOURNEYS_DIR);
  if (!existsSync(dir)) return { journeys: [], errors: [] };
  const journeys: LoadedJourney[] = [];
  const errors: string[] = [];
  for (const name of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n) && !PROPOSED.test(n)).sort()) {
    try {
      journeys.push(loadJourneyFile(join(dir, name)));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { journeys: journeys.sort((a, b) => a.id.localeCompare(b.id)), errors };
}

/** Problems a journey has with this config (a `log` check naming a log the config does not define, a signed-in start without signIn). */
export function journeyConfigProblems(journey: Journey, config: Pick<LoadedConfig, 'logs' | 'signIn'>): string[] {
  const problems: string[] = [];
  for (const check of journey.checks) {
    if (checkKind(check) === 'log' && 'log' in check.expect && config.logs[check.expect.log.source] === undefined) {
      problems.push(`${journey.id}: check ${check.id} reads log "${check.expect.log.source}", which is not under logs: in the config`);
    }
  }
  if (journey.start === 'signed-in' && config.signIn === undefined) problems.push(`${journey.id}: start: signed-in needs a signIn: macro in the config`);
  return problems;
}

/**
 * The journeys a run takes. `ids` names journeys whatever their status (an unknown id is an error);
 * without ids, only `active` ones run. `tags` keeps journeys that have at least one of them.
 */
export function selectJourneys(all: readonly LoadedJourney[], opts: { ids?: string[]; tags?: string[] }): LoadedJourney[] {
  let selected: LoadedJourney[];
  if (opts.ids !== undefined && opts.ids.length > 0) {
    const unknown = opts.ids.filter((id) => !all.some((j) => j.id === id));
    if (unknown.length > 0) throw new JourneyError(`unknown journey${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')} (known: ${all.map((j) => j.id).join(', ') || 'none'})`);
    selected = opts.ids.map((id) => all.find((j) => j.id === id) as LoadedJourney);
  } else {
    selected = all.filter((j) => j.status === 'active');
  }
  if (opts.tags !== undefined && opts.tags.length > 0) {
    const tags = opts.tags;
    selected = selected.filter((j) => j.tags.some((t) => tags.includes(t)));
  }
  return selected;
}
