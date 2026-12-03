import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { z } from 'zod';
import { parseDotenv } from '../safety/secrets.js';
import { CONFIG_FILE, type LoadedConfig, configSchema } from './schema.js';

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/** Readable zod problems: `path: message; path: message`. */
export function zodProblems(error: z.ZodError, max = 8): string {
  return error.issues
    .slice(0, max)
    .map((issue) => {
      if (issue.code === 'unrecognized_keys') {
        const where = issue.path.length === 0 ? '' : `${issue.path.join('.')}: `;
        return `${where}unknown key ${issue.keys.map((k) => JSON.stringify(k)).join(', ')}`;
      }
      return `${issue.path.length === 0 ? '(file)' : issue.path.join('.')}: ${issue.message}`;
    })
    .join('; ');
}

/** Finds diemon.config.yaml in `dir` or one of its parents. */
export function findConfig(dir: string = process.cwd()): string | undefined {
  let current = resolve(dir);
  for (;;) {
    const candidate = join(current, CONFIG_FILE);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Parses and validates config text (no file access). */
export function parseConfig(text: string, file = CONFIG_FILE): LoadedConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    throw new ConfigError(`${file} is not valid YAML: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
  }
  const parsed = configSchema.safeParse(raw ?? {});
  if (!parsed.success) throw new ConfigError(`${file} is invalid: ${zodProblems(parsed.error)}`);
  const abs = resolve(file);
  return { ...parsed.data, file: abs, root: dirname(abs) };
}

/** Loads the config at `path`, or the one found from the current directory up. */
export function loadConfig(path?: string): LoadedConfig {
  const file = path === undefined ? findConfig() : resolve(path);
  if (file === undefined || !existsSync(file)) {
    throw new ConfigError(`no ${CONFIG_FILE} found${path === undefined ? ' here or in a parent directory' : ` at ${path}`}. Run \`diemon init\` first.`);
  }
  return parseConfig(readFileSync(file, 'utf8'), file);
}

/** The variables `${VAR}` may name: the process environment, over the `.env` next to the config. */
export function variableSource(config: Pick<LoadedConfig, 'root'>, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const fromFile = existsSync(join(config.root, '.env')) ? parseDotenv(readFileSync(join(config.root, '.env'), 'utf8')) : {};
  const out: Record<string, string> = { ...fromFile };
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

/** Replaces `${VAR}` with its value; throws naming every variable that is not set. `$${...}` is not special. */
export function expandVariables(text: string, vars: Record<string, string>): string {
  const missing: string[] = [];
  const out = text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    const value = vars[name];
    if (value === undefined) {
      missing.push(name);
      return '';
    }
    return value;
  });
  if (missing.length > 0) throw new ConfigError(`variable${missing.length === 1 ? '' : 's'} ${missing.join(', ')} not set (set it in the environment or in the .env next to ${CONFIG_FILE})`);
  return out;
}

/** The absolute path of a path from the config (relative to the config file). */
export function configPath(config: Pick<LoadedConfig, 'root'>, path: string): string {
  return resolve(config.root, path);
}
