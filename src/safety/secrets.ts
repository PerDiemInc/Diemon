import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { registerSecret } from './redact.js';

/** Parses `KEY=value` lines (a .env file): comments, `export`, quotes. Values only; nothing is executed. */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (m === null) continue;
    let value = (m[2] ?? '').trim();
    if ((value.startsWith('"') && value.endsWith('"') && value.length >= 2) || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[m[1] as string] = value;
  }
  return out;
}

/**
 * Registers the VALUES of every secrets file (paths relative to `baseDir`) with the redactor.
 * Returns how many values were registered and which files were missing. The agent never reads
 * these files: only Diemon does, to know what to hide.
 */
export function loadSecretFiles(baseDir: string, files: readonly string[]): { registered: number; missing: string[] } {
  let registered = 0;
  const missing: string[] = [];
  for (const file of files) {
    const path = resolve(baseDir, file);
    if (!existsSync(path)) {
      missing.push(file);
      continue;
    }
    for (const value of Object.values(parseDotenv(readFileSync(path, 'utf8')))) {
      registerSecret(value);
      registered += 1;
    }
  }
  return { registered, missing };
}
