import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The Diemon package root (src/paths.ts and dist/paths.js both sit one level below it). */
export const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));

export const TEMPLATES_DIR = join(PACKAGE_ROOT, 'templates');
export const EXAMPLES_DIR = join(PACKAGE_ROOT, 'examples');

/** The toolkit MCP server entry the agent session starts (built). */
export const TOOLKIT_ENTRY = join(PACKAGE_ROOT, 'dist', 'toolkit', 'main.js');

export function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}
