#!/usr/bin/env node
import { Console } from 'node:console';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { RunStore } from '../audit/store.js';
import { loadConfig } from '../config/load.js';
import { AgentDevice } from '../device/agentDevice.js';
import { killAllTracked, realExec } from '../exec.js';
import { loadJourneyFile } from '../journey/load.js';
import { registerRunSecrets } from '../run/secrets.js';
import { loadToolkitConfig } from './config.js';
import { serveStdio } from './server.js';
import { type ToolkitState, readToolkitState, writeToolkitState } from './state.js';
import { createToolkit } from './tools.js';

/** The state a replay left in the session directory, to continue from. */
function resumeFrom(sessionDir: string, typed: readonly string[] | undefined): { initialState?: ToolkitState; initialTyped?: readonly string[] } {
  const state = readToolkitState(sessionDir);
  return { ...(state === null ? {} : { initialState: state }), ...(typed === undefined ? {} : { initialTyped: typed }) };
}

/**
 * The stdio MCP server the agent session starts (`claude -p --mcp-config ...`). The orchestrator
 * owns the lease and the agent-device session; this process only drives the session it is told
 * about, and never closes it or releases the lease.
 */
export async function main(argv: string[]): Promise<number> {
  // stdout carries the MCP protocol and nothing else
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
  const [configPath] = argv;
  if (configPath === undefined) {
    process.stderr.write('usage: node dist/toolkit/main.js <toolkit-config.json>\n');
    return 2;
  }
  const tk = loadToolkitConfig(configPath);
  const config = loadConfig(tk.configFile);
  registerRunSecrets(config);
  const journey = loadJourneyFile(tk.journeyPath);
  const store = new RunStore(tk.runDir, { journeyId: journey.id });
  const device = new AgentDevice({ id: 'toolkit', udid: tk.udid, deviceSet: tk.deviceSet }, realExec, store, { session: tk.session });
  const toolkit = createToolkit({
    device,
    store,
    journey,
    bundleId: tk.bundleId,
    neverPress: tk.neverPress,
    urlSchemes: tk.urlSchemes,
    logMarks: tk.logMarks,
    maxCalls: tk.maxCalls,
    saveState: (state) => writeToolkitState(tk.sessionDir, state),
    ...(tk.resume === true ? resumeFrom(tk.sessionDir, tk.typed) : {}),
  });
  writeToolkitState(tk.sessionDir, toolkit.state());
  store.audit.append({ type: 'toolkit_start', bundleId: tk.bundleId, tools: toolkit.tools.map((t) => t.name) });
  const stop = (code: number) => (): void => {
    killAllTracked();
    process.exit(code);
  };
  process.once('SIGINT', stop(130));
  process.once('SIGTERM', stop(143));
  await serveStdio(toolkit);
  killAllTracked();
  return 0;
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`diemon toolkit: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
