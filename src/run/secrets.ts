import { variableSource } from '../config/load.js';
import type { LoadedConfig } from '../config/schema.js';
import { registerSecret } from '../safety/redact.js';
import { loadSecretFiles } from '../safety/secrets.js';

/**
 * Registers everything this project treats as secret with the redactor: the values of the
 * `safety.secrets` files, and the values of every `${VAR}` the sign-in macro uses. Both the
 * orchestrator and the toolkit process call it, so the same values are hidden everywhere.
 */
export function registerRunSecrets(config: LoadedConfig, env: NodeJS.ProcessEnv = process.env): { registered: number; missing: string[] } {
  const loaded = loadSecretFiles(config.root, config.safety.secrets);
  let registered = loaded.registered;
  const vars = variableSource(config, env);
  for (const step of config.signIn?.steps ?? []) {
    for (const value of Object.values(step)) {
      if (typeof value !== 'string') continue;
      for (const m of value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
        const v = vars[m[1] as string];
        if (v !== undefined) {
          registerSecret(v);
          registered += 1;
        }
      }
    }
  }
  return { registered, missing: loaded.missing };
}
