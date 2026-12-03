import { readFileSync } from 'node:fs';
import { z } from 'zod';

/** What `node dist/toolkit/main.js <toolkit-config.json>` is started with (written by the orchestrator, one per journey). */
export const toolkitConfigSchema = z.strictObject({
  /** The run directory (evidence and audit log). */
  runDir: z.string().min(1),
  /** This journey's session directory (toolkit-state.json goes here). */
  sessionDir: z.string().min(1),
  /** The project's diemon.config.yaml (for its secrets). */
  configFile: z.string().min(1),
  journeyPath: z.string().min(1),
  bundleId: z.string().min(1),
  udid: z.string().min(1),
  deviceSet: z.string().min(1),
  /** The agent-device session the orchestrator opened the app in. */
  session: z.string().min(1),
  neverPress: z.array(z.string()),
  urlSchemes: z.array(z.string()),
  /** Where each configured log ended when the journey started. */
  logMarks: z.record(z.string(), z.strictObject({ path: z.string(), offset: z.number().int().min(0) })),
  maxCalls: z.number().int().min(1).max(10_000),
});

export type ToolkitConfig = z.infer<typeof toolkitConfigSchema>;

export function loadToolkitConfig(path: string): ToolkitConfig {
  const parsed = toolkitConfigSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  if (!parsed.success) throw new Error(`toolkit config ${path} is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  return parsed.data;
}
