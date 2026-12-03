import { existsSync } from 'node:fs';
import { runAgentSession } from '../agent/session.js';
import { claudeReviewer } from '../checks/judged.js';
import type { LoadedConfig } from '../config/schema.js';
import { AgentDevice } from '../device/agentDevice.js';
import { installApp, prepareApp } from '../device/app.js';
import { leaseSimulator, releaseLease } from '../device/simlock.js';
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
    prepareApp: (plan) => prepareApp(exec, config, plan, log),
    install: (lease, appPath) => installApp(exec, lease, appPath),
    runAgent: (o) => runAgentSession({ prompt: o.prompt, mcpConfigPath: o.mcpConfigPath, cwd: o.cwd, maxTurns: o.maxTurns, wallClockMs: o.wallClockMs, model: o.model }),
    reviewer: claudeReviewer({ exec }),
    toolkitEntry: TOOLKIT_ENTRY,
    log,
  };
}
