import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { jsonSchemaFiles } from '../src/schemas.js';

const ROOT = join(import.meta.dirname, '..');

describe('JSON Schemas', () => {
  it('the committed schemas/ match the zod schemas (run `npm run schemas` after changing them)', () => {
    const generated = jsonSchemaFiles();
    expect(readdirSync(join(ROOT, 'schemas')).sort()).toEqual(Object.keys(generated).sort());
    for (const [name, text] of Object.entries(generated)) expect(readFileSync(join(ROOT, 'schemas', name), 'utf8'), name).toBe(text);
  });

  it('describe the input a person writes', () => {
    const journey = JSON.parse(jsonSchemaFiles()['journey.schema.json'] as string) as { required: string[]; additionalProperties: boolean; properties: Record<string, { description?: string }> };
    expect(journey.required.sort()).toEqual(['checks', 'id', 'intent', 'title']);
    expect(journey.additionalProperties).toBe(false);
    expect(journey.properties.intent?.description).toMatch(/STOP/);
    const config = JSON.parse(jsonSchemaFiles()['diemon.config.schema.json'] as string) as { required: string[] };
    expect(config.required).toEqual(['app']);
  });

  it('every template and example YAML points editors at its schema on the first line', () => {
    const files = [
      ...['templates/journey.yaml', 'templates/first-journey.yaml'].map((f) => [f, 'journey'] as const),
      ...readdirSync(join(ROOT, 'examples/settings/journeys')).map((f) => [`examples/settings/journeys/${f}`, 'journey'] as const),
      ['templates/diemon.config.yaml', 'diemon.config'] as const,
      ['examples/settings/diemon.config.yaml', 'diemon.config'] as const,
    ];
    for (const [file, kind] of files) {
      expect(readFileSync(join(ROOT, file), 'utf8').split('\n')[0], file).toBe(`# yaml-language-server: $schema=https://unpkg.com/diemon/schemas/${kind}.schema.json`);
    }
  });
});
