import { z } from 'zod';
import { DEFAULT_BUILD_INPUTS } from '../build/inputs.js';
import { DEFAULT_NEVER_PRESS } from '../safety/neverPress.js';

/** The file `diemon init` writes at the root of the user's project. */
export const CONFIG_FILE = 'diemon.config.yaml';

const nonBlank = z.string().trim().min(1);
const bundleId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/, { message: 'must be a bundle id like com.example.myapp' });
const hook = z.string().optional().default('');

export const signInStepSchema = z.union([
  z.strictObject({ tap: nonBlank }),
  z.strictObject({ type: z.string(), into: nonBlank }),
  z.strictObject({ waitFor: nonBlank, timeoutSeconds: z.number().int().min(1).max(300).optional() }),
]);
export type SignInStep = z.infer<typeof signInStepSchema>;

export const configSchema = z.strictObject({
  /** Where run folders go, relative to the config file. */
  runsDir: nonBlank.default('runs').describe('Where run folders go, relative to the config file.'),
  app: z
    .strictObject({
      bundleId: bundleId.describe('The app\'s bundle identifier, like com.example.myapp.'),
      /** A simulator build (`.app`). Absent together with `build`: a system app that is already on the simulator (nothing is installed). */
      appPath: nonBlank.describe('A simulator build (.app), relative to the config. Use this or build; neither means a system app.').optional(),
      build: z
        .strictObject({
          command: nonBlank.describe('A shell command that builds the app for the simulator.'),
          output: nonBlank.describe('Where the command leaves the .app.'),
          cache: z
            .strictObject({
              enabled: z.boolean().default(true).describe('Reuse a verified earlier build when nothing that feeds the native build changed.'),
              inputs: z
                .array(nonBlank.max(300))
                .min(1)
                .max(100)
                .default([...DEFAULT_BUILD_INPUTS])
                .describe('Git pathspec globs (relative to the config) whose file contents make up the cache key.'),
            })
            .prefault({})
            .describe('The native build cache (.diemon/build-cache): keyed by a sha256 of the inputs, the toolchain, the bundle id and the build command.'),
        })
        .optional(),
      /** The app's own URL schemes: the only ones `open_deep_link` opens (none: every link is refused). */
      urlSchemes: z
        .array(z.string().regex(/^[A-Za-z][A-Za-z0-9+.-]{0,63}$/, { message: 'must be a bare URL scheme like myapp' }))
        .max(10)
        .default([])
        .refine((s) => !s.some((x) => ['http', 'https', 'file', 'javascript', 'data', 'about', 'blob', 'tel', 'sms', 'mailto'].includes(x.toLowerCase())), {
          message: 'only the app\'s own schemes may be listed (not http, https, file, tel, sms, mailto, ...)',
        }),
    })
    .refine((a) => !(a.appPath !== undefined && a.build !== undefined), { message: 'use either appPath or build, not both' })
    .describe('The app under test.'),
  simulator: z
    .strictObject({
      device: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,63}$/, { message: 'must be a simulator model name like "iPhone 16"' })
        .default('iPhone 16')
        .describe('Simulator model; SimLock leases a matching simulator.'),
      runtime: z
        .string()
        .regex(/^(?:iOS\s*)?\d+(?:\.\d+){0,2}$/i, { message: 'must be like "iOS 18.4" or "18.4"' })
        .optional(),
      /** SimLock's slim mode (fewer system services, about 4x less memory) or a full simulator. Default: slim when an iOS 18.5+ runtime is installed, else full. */
      mode: z.enum(['slim', 'full']).describe('slim (fewer system services, less memory; needs an iOS 18.5+ runtime) or full. Default: slim when the host supports it, else full.').optional(),
      warmPool: z
        .number()
        .int()
        .min(0)
        .max(8)
        .default(1)
        .describe("How many simulators of this kind SimLock's warm pool should keep booted between runs. 1 is SimLock's learned default; 0 makes Diemon forget the kind after a run; more needs a warmPool.targets entry in SimLock's own config (diemon doctor prints it)."),
    })
    .prefault({}),
  agent: z
    .strictObject({
      model: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/)
        .default('sonnet'),
      /** The model that answers `judged` checks; default: `model`. */
      judgeModel: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/)
        .optional(),
      maxTurns: z.number().int().min(5).max(1000).default(80).describe('Upper limit on agent turns per journey.'),
      timeoutMinutes: z.number().min(1).max(240).default(15).describe('Upper limit on time per journey.'),
    })
    .prefault({})
    .describe('The headless claude -p agent.'),
  hooks: z
    .strictObject({
      beforeRun: hook,
      beforeJourney: hook,
      afterRun: hook,
    })
    .prefault({})
    .describe('Optional shell commands Diemon runs on the host (never the agent). A failing hook makes the journey BLOCKED.'),
  /** Named log files the `log` check reads (relative to the config file). */
  logs: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/), nonBlank).default({}).describe('Named log files that log checks read (source: <name>), relative to the config.'),
  safety: z
    .strictObject({
      neverPress: z.array(nonBlank).max(200).default([...DEFAULT_NEVER_PRESS]).describe('Button labels the agent may never press (case-insensitive prefixes).'),
      secrets: z.array(nonBlank).max(50).default(['.env']).describe('Files whose values are redacted from every log and report.'),
    })
    .prefault({}),
  run: z
    .strictObject({
      replay: z
        .enum(['auto', 'off', 'only'])
        .default('auto')
        .describe('auto: replay journeys that have a current script and fall back to the agent at the first stale step; off: always live; only: never call the agent (no script: BLOCKED; a stale step: INCONCLUSIVE).'),
      record: z.boolean().default(true).describe('Compile a replay script (.diemon/replays/<journey>.json) from every clean live PASS.'),
    })
    .prefault({})
    .describe('How journeys run: replay of recorded paths, and recording them.'),
  signIn: z.strictObject({ steps: z.array(signInStepSchema).min(1).max(50) }).describe('A macro (tap, type + into, waitFor) replayed without a model before start: signed-in journeys.').optional(),
});

export type DiemonConfig = z.infer<typeof configSchema>;

/** A config as loaded: validated, plus where it came from. */
export type LoadedConfig = DiemonConfig & {
  /** Absolute path of the config file. */
  file: string;
  /** Its directory: every relative path in the config is relative to it. */
  root: string;
};
