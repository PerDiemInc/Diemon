import { z } from 'zod';
import { configSchema } from './config/schema.js';
import { journeySchema } from './journey/schema.js';

/**
 * JSON Schemas for editors, generated from the zod schemas (`npm run schemas` writes them to
 * schemas/; a test fails when the committed files are out of date). They describe the INPUT a person
 * writes (defaults are optional). Rules zod checks in code (an element matcher needs one field, at
 * least one required check, unique check ids, valid regexes) are not in the JSON Schema; `diemon
 * run --dry-run` still reports them.
 */

/** Where published schemas live: the npm package, served by unpkg. */
export const SCHEMA_BASE_URL = 'https://unpkg.com/diemon/schemas';
export const CONFIG_SCHEMA_FILE = 'diemon.config.schema.json';
export const JOURNEY_SCHEMA_FILE = 'journey.schema.json';

/** The first line of a YAML file that makes yaml-language-server (VS Code, Zed, Neovim, ...) use a schema. */
export function schemaComment(file: typeof CONFIG_SCHEMA_FILE | typeof JOURNEY_SCHEMA_FILE): string {
  return `# yaml-language-server: $schema=${SCHEMA_BASE_URL}/${file}`;
}

function toJson(schema: z.ZodType, id: string, title: string, description: string): Record<string, unknown> {
  const generated = z.toJSONSchema(schema, { io: 'input', target: 'draft-07', unrepresentable: 'any' }) as Record<string, unknown>;
  const { $schema, ...rest } = generated;
  return { $schema, $id: `${SCHEMA_BASE_URL}/${id}`, title, description, ...rest };
}

/** File name -> JSON text (2-space indent, trailing newline). */
export function jsonSchemaFiles(): Record<string, string> {
  const files: Record<string, Record<string, unknown>> = {
    [CONFIG_SCHEMA_FILE]: toJson(configSchema, CONFIG_SCHEMA_FILE, 'Diemon config', 'diemon.config.yaml: the app under test, the simulator, the agent, hooks, logs, safety and the signIn macro.'),
    [JOURNEY_SCHEMA_FILE]: toJson(journeySchema, JOURNEY_SCHEMA_FILE, 'Diemon journey', 'journeys/<id>.yaml: what the agent does (intent) and what must be true (checks).'),
  };
  return Object.fromEntries(Object.entries(files).map(([name, json]) => [name, `${JSON.stringify(json, null, 2)}\n`]));
}
