import { existsSync } from 'node:fs';
import { runAgentSession } from '../agent/session.js';
import { claudeReviewer } from '../checks/judged.js';
import type { LoadedConfig } from '../config/schema.js';
import { AgentDevice } from '../device/agentDevice.js';
import { installApp, prepareApp } from '../device/app.js';
import { leaseSimulator, releaseLease } from '../device/simlock.js';
import { forgetWarmKind, resolveSimMode, seedSlimSimulator, warmPoolLine } from '../device/simulator.js';
import { realExec } from '../exec.js';
import { TOOLKIT_ENTRY } from '../paths.js';
import type { RunDeps } from './orchestrator.js';

/** The real world: SimLock, agent-device, simctl, `claude -p`. */
export function realDeps(config: LoadedConfig, log: (line: string) => void): RunDeps {
  const exec = realExec;
  if (!existsSync(TOOLKIT_ENTRY)) throw new Error(`${TOOLKIT_ENTRY} is missing: build Diemon first (npm run build)`);
  return {
    exec,
    now: () => new Date(),
    lease: (o) => leaseSimulator(exec, o),
    release: (lease) => releaseLease(exec, lease.id),
    device: (lease, store) => new AgentDevice(lease, exec, store),
    prepareApp: (plan, o) => prepareApp(exec, config, plan, log, o?.buildCache === undefined ? {} : { buildCache: o.buildCache }),
    simulatorMode: () => resolveSimMode(exec, config.simulator),
    prepareSimulator: async (lease, mode) => (mode === 'slim' ? seedSlimSimulator(exec, lease) : undefined),
    warmPool: async ({ kind, size, phase }) => {
      if (phase === 'after') {
        if (size !== 0) return undefined;
        const r = await forgetWarmKind(exec, kind);
        return r.ok ? undefined : `simulator.warmPool is 0 but SimLock did not forget the kind: ${r.detail}`;
      }
      const pool = await warmPoolLine(exec, kind, size);
      return pool === undefined || pool.ok ? undefined : pool.line;
    },
    install: (lease, appPath) => installApp(exec, lease, appPath),
    runAgent: (o) => runAgentSession({ prompt: o.prompt, mcpConfigPath: o.mcpConfigPath, cwd: o.cwd, maxTurns: o.maxTurns, wallClockMs: o.wallClockMs, model: o.model }),
    reviewer: claudeReviewer({ exec }),
    toolkitEntry: TOOLKIT_ENTRY,
    log,
  };
}
