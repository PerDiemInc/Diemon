import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { SessionResult } from '../agent/session.js';
import { TOOLKIT_SERVER } from '../agent/session.js';
import { type Continuation, buildJourneyPrompt } from '../agent/prompt.js';
import { type Usage, addUsage, formatUsd, totalTokens } from '../agent/usage.js';
import { type BuildCacheOutcome, describeOutcome } from '../build/cache.js';
import { RunStore } from '../audit/store.js';
import { evaluateCommand } from '../checks/command.js';
import type { JudgedReviewer } from '../checks/judged.js';
import { evaluateLog, markLogs, readLogSince } from '../checks/log.js';
import { configPath, variableSource } from '../config/load.js';
import type { LoadedConfig } from '../config/schema.js';
import { type AppPlan, appPlan, describeAppPlan } from '../device/app.js';
import { sessionName } from '../device/agentDevice.js';
import { forgetLease, markKept, recordLease } from '../device/leaseRegistry.js';
import { runSignIn } from '../device/signIn.js';
import type { SimMode } from '../device/commands.js';
import type { Lease } from '../device/simlock.js';
import type { WarmKind } from '../device/simulator.js';
import type { DeviceLike } from '../device/types.js';
import { type Exec, runShell } from '../exec.js';
import { type LoadedJourney, journeyConfigProblems } from '../journey/load.js';
import { checkKind } from '../journey/schema.js';
import { packageVersion } from '../paths.js';
import { BUGS_DIR, type JourneyReport, REPORT_HTML, REPORT_JSON, REPORT_MD, type ReplayInfo, type RunMode, type RunReport, type SessionSummary } from '../report/model.js';
import { compileScript } from '../replay/compile.js';
import { replayScript } from '../replay/driver.js';
import { type ReplayScript, describeStep, loadScript, previousBaseline, replayPath, saveScript } from '../replay/script.js';
import { renderBug, renderHtml, renderMarkdown } from '../report/render.js';
import { redact, redactDeep } from '../safety/redact.js';
import { type ToolkitState, readToolkitState, writeToolkitState } from '../toolkit/state.js';
import { createToolkit } from '../toolkit/tools.js';
import type { ToolkitConfig } from '../toolkit/config.js';
import { appendCost } from './costs.js';
import { registerRunSecrets } from './secrets.js';
import { type AfterSession, EXIT_CODES, type Verdict, finalizeChecks, journeyVerdict, runVerdict } from './verdict.js';

/** Everything the orchestrator does to the outside world, so tests can replace it. */
export type RunDeps = {
  exec: Exec;
  now: () => Date;
  lease: (o: { device: string; runtime?: string; mode?: SimMode }) => Promise<Lease>;
  release: (lease: Lease) => Promise<{ ok: boolean; error?: string }>;
  device: (lease: Lease, store: RunStore) => DeviceLike;
  /** Builds (or restores from the build cache) and checks the app; says what the cache did. */
  prepareApp: (plan: AppPlan, o?: { buildCache?: boolean }) => Promise<BuildCacheOutcome | undefined | void>;
  /** slim or full for this run, and why. Absent: `simulator.mode`, else full. */
  simulatorMode?: () => Promise<{ mode: SimMode; why: string }>;
  /** Readies a fresh lease (the dictation preferences on a slim one). Undefined: nothing to do. */
  prepareSimulator?: (lease: Lease, mode: SimMode) => Promise<{ ok: boolean; detail: string } | undefined>;
  /** The warm pool before the lease (a note when it is short of `simulator.warmPool`) and after the release (forgets the kind when it is 0). */
  warmPool?: (o: { kind: WarmKind; size: number; phase: 'before' | 'after' }) => Promise<string | undefined>;
  /** For the replay's waits (tests make it instant). */
  sleep?: (ms: number) => Promise<void>;
  install: (lease: Lease, appPath: string) => Promise<void>;
  runAgent: (o: { prompt: string; mcpConfigPath: string; toolkitConfigPath: string; cwd: string; maxTurns: number; wallClockMs: number; model: string }) => Promise<SessionResult>;
  reviewer: JudgedReviewer;
  toolkitEntry: string;
  log: (line: string) => void;
};

export type ReplayMode = 'auto' | 'off' | 'only';

export type RunOptions = {
  journeys: LoadedJourney[];
  keepSim?: boolean;
  runId?: string;
  /** Overrides `run.replay` (`--replay`, `--replay-only`, `--no-replay`). */
  replay?: ReplayMode;
  /** Overrides `run.record`. */
  record?: boolean;
  /** `--max-cost`: no journey is started once the run has spent more than this (USD, as claude reports it). */
  maxCostUsd?: number;
  /** false: `--no-build-cache`. */
  buildCache?: boolean;
};

export function makeRunId(now: Date, random: () => string = () => Math.random().toString(16).slice(2, 8)): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${random()}`;
}

/** The plan a dry run prints: what would happen, without leasing, installing or calling a model. */
export function describePlan(config: LoadedConfig, journeys: readonly LoadedJourney[]): string[] {
  const lines = [
    `config: ${config.file}`,
    `app: ${describeAppPlan(appPlan(config), config.app.bundleId)}`,
    `simulator: lease "${config.simulator.device}"${config.simulator.runtime === undefined ? '' : ` with ${config.simulator.runtime}`} from SimLock`,
    `agent: claude -p --model ${config.agent.model}, up to ${config.agent.maxTurns} turns and ${config.agent.timeoutMinutes} min per journey; judged checks: ${config.agent.judgeModel ?? config.agent.model}`,
    `simulator mode: ${config.simulator.mode ?? 'slim if the host has an iOS 18.5+ runtime, else full'}; warm pool: ${config.simulator.warmPool}`,
    ...(config.app.build === undefined ? [] : [`build cache: ${config.app.build.cache.enabled ? `on (.diemon/build-cache, inputs ${config.app.build.cache.inputs.join(', ')})` : 'off'}`]),
    `replay: ${config.run.replay}; record clean passes: ${config.run.record ? 'yes' : 'no'}`,
    `hooks: beforeRun ${config.hooks.beforeRun === '' ? '(none)' : `\`${config.hooks.beforeRun}\``}, beforeJourney ${config.hooks.beforeJourney === '' ? '(none)' : `\`${config.hooks.beforeJourney}\``}, afterRun ${config.hooks.afterRun === '' ? '(none)' : `\`${config.hooks.afterRun}\``}`,
    `runs go to: ${configPath(config, config.runsDir)}`,
    `journeys (${journeys.length}):`,
  ];
  for (const j of journeys) {
    const prompt = buildJourneyPrompt(j, { signedIn: j.start === 'signed-in' });
    const script = loadScript(config.root, j);
    lines.push(`  - ${j.id} [${j.status}${j.start === 'signed-in' ? ', signed-in' : ''}] ${j.title} (prompt ${Buffer.byteLength(prompt)} bytes; ${script.ok ? `replay script of ${script.script.steps.length} steps` : `live: ${script.problem.reason}`})`);
    for (const c of j.checks) lines.push(`      ${c.required ? '*' : ' '} ${c.id} (${checkKind(c)})`);
  }
  return lines;
}

function sessionSummary(s: SessionResult | undefined, notRun?: string): SessionSummary {
  if (s === undefined) return { status: 'not_run', turns: 0, ...(notRun === undefined ? {} : { reason: redact(notRun).slice(0, 1000) }) };
  return {
    status: s.status,
    turns: s.turns,
    ...(s.summary === undefined ? {} : { summary: redact(s.summary).slice(0, 2000) }),
    ...(s.reason === undefined ? {} : { reason: redact(s.reason).slice(0, 1000) }),
  };
}

const errText = (e: unknown): string => redact(e instanceof Error ? e.message : String(e)).slice(0, 1500);

/**
 * One `diemon run`: hooks, build, one simulator lease for the whole run, and for each journey a
 * fresh launch of the app, the agent session, Diemon's own end-of-journey checks, the judged
 * reviews and the verdict. Writes run-report.json, report.md, report.html and bug drafts.
 */
export async function runJourneys(config: LoadedConfig, opts: RunOptions, deps: RunDeps): Promise<{ report: RunReport; runDir: string }> {
  const started = deps.now();
  const runId = opts.runId ?? makeRunId(started);
  const runDir = join(configPath(config, config.runsDir), runId);
  mkdirSync(runDir, { recursive: true });
  const store = new RunStore(runDir, { now: deps.now });
  const secrets = registerRunSecrets(config);
  const notes: string[] = [];
  if (secrets.missing.length > 0 && !(secrets.missing.length === 1 && secrets.missing[0] === '.env')) notes.push(`secrets files not found (nothing to redact from them): ${secrets.missing.join(', ')}`);
  const plan = appPlan(config);
  const judgeModel = config.agent.judgeModel ?? config.agent.model;
  const replayMode: ReplayMode = opts.replay ?? config.run.replay;
  const record = opts.record ?? config.run.record;
  let buildCache: BuildCacheOutcome | undefined;
  let simMode: { mode: SimMode; why: string } = { mode: config.simulator.mode ?? 'full', why: config.simulator.mode === undefined ? 'default' : 'simulator.mode in the config' };
  const warmKind = (): WarmKind => ({ device: config.simulator.device, ...(config.simulator.runtime === undefined ? {} : { runtime: config.simulator.runtime }), mode: simMode.mode });
  let budgetStop: string | undefined;
  const reports: JourneyReport[] = [];
  const hookEnv = (extra: Record<string, string> = {}): Record<string, string> => ({ DIEMON_RUN_ID: runId, DIEMON_RUN_DIR: runDir, ...extra });
  store.audit.append({ type: 'run_start', runId, version: packageVersion(), journeys: opts.journeys.map((j) => j.id), bundleId: config.app.bundleId });
  deps.log(`run ${runId}: ${opts.journeys.length} journey${opts.journeys.length === 1 ? '' : 's'}`);

  const blockedReport = (j: LoadedJourney, reason: string): JourneyReport => ({
    id: j.id,
    title: j.title,
    file: relative(config.root, j.file),
    intent: j.intent,
    tags: j.tags,
    start: j.start,
    verdict: 'blocked',
    reasons: [reason],
    startedAt: deps.now().toISOString(),
    durationMs: 0,
    session: { status: 'not_run', turns: 0, reason },
    checks: finalizeChecks(j, [], { ref: () => undefined, readText: () => '' }, config.app.bundleId),
    findings: [],
    uxNotes: [],
    evidencePaths: {},
    failureScreenshots: {},
    bugs: [],
    refusals: 0,
    toolCalls: 0,
  });

  const hook = async (name: 'beforeRun' | 'beforeJourney' | 'afterRun', env: Record<string, string>): Promise<string | undefined> => {
    const command = config.hooks[name];
    if (command === '') return undefined;
    deps.log(`hook ${name}: ${command}`);
    const r = await runShell(deps.exec, command, { cwd: config.root, env, timeoutMs: 30 * 60_000 });
    const output = redact(`${r.stdout}\n${r.stderr}`.trim()).split('\n').slice(-5).join(' | ');
    store.audit.append({ type: 'hook', hook: name, command, exitCode: r.code, output: output.slice(0, 2000) });
    return r.code === 0 ? undefined : `hook ${name} (\`${command}\`) exited ${r.code}${output === '' ? '' : `: ${output.slice(0, 500)}`}`;
  };

  let lease: Lease | undefined;
  let device: DeviceLike | undefined;
  let kept = false;
  let setupProblem: string | undefined;

  // config problems that only a run with these journeys has
  const problems = opts.journeys.flatMap((j) => journeyConfigProblems(j, config));
  if (problems.length > 0) setupProblem = `configuration problem: ${problems.join('; ')}`;

  try {
    if (setupProblem === undefined) setupProblem = await hook('beforeRun', hookEnv());
    if (setupProblem === undefined) {
      try {
        const outcome = await deps.prepareApp(plan, opts.buildCache === undefined ? {} : { buildCache: opts.buildCache });
        if (outcome !== undefined) {
          buildCache = outcome;
          store.audit.append({ type: 'app_build', cache: outcome.status, ...(outcome.key === undefined ? {} : { key: outcome.key.slice(0, 12) }), notes: outcome.notes });
          deps.log(`build cache: ${describeOutcome(outcome)}`);
        }
      } catch (error) {
        setupProblem = `the app could not be prepared: ${errText(error)}`;
      }
    }
    if (setupProblem === undefined) {
      try {
        if (deps.simulatorMode !== undefined) simMode = await deps.simulatorMode();
        const poolNote = await deps.warmPool?.({ kind: warmKind(), size: config.simulator.warmPool, phase: 'before' }).catch(() => undefined);
        if (poolNote !== undefined) notes.push(poolNote);
        deps.log(`leasing a simulator (${config.simulator.device}, ${simMode.mode}: ${simMode.why})...`);
        lease = await deps.lease({ device: config.simulator.device, ...(config.simulator.runtime === undefined ? {} : { runtime: config.simulator.runtime }), mode: simMode.mode });
        recordLease(config.root, { leaseId: lease.id, udid: lease.udid, deviceSet: lease.deviceSet, pid: process.pid, runId, startedAt: deps.now().toISOString() });
        store.audit.append({ type: 'lease', leaseId: lease.id, udid: lease.udid });
        deps.log(`leased ${lease.id} (${lease.udid})`);
        const ready = await deps.prepareSimulator?.(lease, simMode.mode).catch((e: unknown) => ({ ok: false, detail: errText(e) }));
        if (ready !== undefined) {
          store.audit.append({ type: 'simulator_prepared', mode: simMode.mode, ok: ready.ok, detail: ready.detail });
          deps.log(`  ${ready.detail}`);
          if (!ready.ok) notes.push(`${ready.detail}: typing may freeze on this slim simulator (set simulator.mode: full if it does)`);
        }
        device = deps.device(lease, store);
        if (plan.kind === 'install') {
          deps.log(`installing ${plan.appPath}`);
          await deps.install(lease, plan.appPath);
        }
      } catch (error) {
        setupProblem = `${lease === undefined ? 'no simulator' : 'the app could not be installed'}: ${errText(error)}`;
      }
    }

    let stopAll: string | undefined = setupProblem;
    for (const journey of opts.journeys) {
      if (stopAll === undefined && budgetStop !== undefined) {
        reports.push(blockedReport(journey, budgetStop));
        continue;
      }
      if (stopAll !== undefined || lease === undefined || device === undefined) {
        reports.push(blockedReport(journey, stopAll ?? 'no simulator'));
        continue;
      }
      const report = await runOneJourney(config, journey, { runId, runDir, store, lease, device, deps, judgeModel, hook, hookEnv, plan, replayMode, record });
      reports.push(report);
      if (report.verdict === 'blocked' && /authenticat/i.test(report.reasons.join(' '))) stopAll = report.reasons[0];
      if (opts.maxCostUsd !== undefined) {
        const spent = addUsage(...reports.map((r) => r.usage)).costUsd;
        if (spent > opts.maxCostUsd) budgetStop = `budget: not started, the run had spent ${formatUsd(spent)} of --max-cost ${formatUsd(opts.maxCostUsd)}`;
      }
    }
  } finally {
    if (device !== undefined && opts.keepSim !== true) await device.close().catch(() => undefined);
    if (lease !== undefined) {
      if (opts.keepSim === true) {
        kept = true;
        markKept(config.root, lease.id);
        notes.push(`the simulator was kept (--keep-sim): lease ${lease.id}, udid ${lease.udid}; it expires by its TTL, or run \`diemon clean\` to release it`);
      } else {
        const released = await deps.release(lease);
        if (released.ok) forgetLease(config.root, lease.id);
        else notes.push(`the simulator lease ${lease.id} could not be released: ${released.error ?? 'unknown error'} (run \`diemon clean\`)`);
      }
    }
    if (lease !== undefined && !kept) {
      const forgot = await deps.warmPool?.({ kind: warmKind(), size: config.simulator.warmPool, phase: 'after' }).catch(() => undefined);
      if (forgot !== undefined) notes.push(forgot);
    }
    const after = await hook('afterRun', hookEnv()).catch((e: unknown) => errText(e));
    if (after !== undefined) notes.push(after);
  }

  if (setupProblem !== undefined) notes.unshift(setupProblem);
  if (buildCache !== undefined && buildCache.status !== 'hit') for (const n of buildCache.notes) notes.push(`build cache: ${n}`);
  const verdict = runVerdict(reports.map((r) => r.verdict));
  const finished = deps.now();
  const usage = addUsage(...reports.map((r) => r.usage));
  if (budgetStop !== undefined) notes.push(`--max-cost ${formatUsd(opts.maxCostUsd ?? 0)} was exceeded (${formatUsd(usage.costUsd)} spent): ${reports.filter((r) => r.reasons[0] === budgetStop).length} journey(s) were not started (BLOCKED "budget")`);
  if (usage.calls > 0) appendCost(config.root, { at: finished.toISOString(), command: 'run', runId, journeys: reports.map((r) => r.id), usage });
  const report: RunReport = redactDeep({
    version: 1,
    tool: { name: 'diemon', version: packageVersion() },
    runId,
    startedAt: started.toISOString(),
    finishedAt: finished.toISOString(),
    durationMs: finished.getTime() - started.getTime(),
    app: { bundleId: config.app.bundleId, install: plan.kind === 'system' ? 'system' : plan.build === undefined ? 'installed' : 'built', ...(buildCache === undefined ? {} : { buildCache }) },
    simulator: {
      device: config.simulator.device,
      ...(config.simulator.runtime === undefined ? {} : { runtime: config.simulator.runtime }),
      ...(lease === undefined ? {} : { leaseId: lease.id, udid: lease.udid }),
      ...(kept ? { kept: true } : {}),
      mode: simMode.mode,
      modeWhy: simMode.why,
      warmPool: config.simulator.warmPool,
    },
    agent: { model: config.agent.model, judgeModel },
    replay: { mode: replayMode, record },
    usage,
    ...(opts.maxCostUsd === undefined ? {} : { budget: { maxCostUsd: opts.maxCostUsd, spentUsd: usage.costUsd, stopped: budgetStop !== undefined } }),
    verdict,
    exitCode: EXIT_CODES[verdict],
    journeys: reports,
    notes,
  } satisfies RunReport);
  writeReports(runDir, report);
  store.audit.append({ type: 'run_end', verdict, exitCode: report.exitCode });
  return { report, runDir };
}

export function writeReports(runDir: string, report: RunReport): void {
  writeFileSync(join(runDir, REPORT_JSON), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(runDir, REPORT_MD), renderMarkdown(report));
  writeFileSync(join(runDir, REPORT_HTML), renderHtml(report));
}

type JourneyContext = {
  runId: string;
  runDir: string;
  store: RunStore;
  lease: Lease;
  device: DeviceLike;
  deps: RunDeps;
  judgeModel: string;
  plan: AppPlan;
  hook: (name: 'beforeJourney', env: Record<string, string>) => Promise<string | undefined>;
  hookEnv: (extra?: Record<string, string>) => Record<string, string>;
  replayMode: ReplayMode;
  record: boolean;
};

async function runOneJourney(config: LoadedConfig, journey: LoadedJourney, c: JourneyContext): Promise<JourneyReport> {
  const { deps, store, device, lease } = c;
  const t0 = deps.now();
  const jstore = new RunStore(c.runDir, { journeyId: journey.id, now: deps.now });
  const sessionDir = join(c.runDir, 'sessions', journey.id);
  mkdirSync(sessionDir, { recursive: true });
  deps.log(`journey ${journey.id}: ${journey.title}`);
  jstore.audit.append({ type: 'journey_start', journeyId: journey.id });
  const env = c.hookEnv({ DIEMON_JOURNEY_ID: journey.id, DIEMON_SIMULATOR_UDID: lease.udid, DIEMON_SIMULATOR_DEVICE_SET: lease.deviceSet });

  let blocked: string | undefined = await c.hook('beforeJourney', env);
  if (blocked === undefined) {
    try {
      await device.openApp(config.app.bundleId, { relaunch: true });
    } catch (error) {
      blocked = `the app did not launch: ${errText(error)}`;
    }
  }
  if (blocked === undefined && journey.start === 'signed-in') {
    try {
      deps.log('  signing in (signIn macro)');
      await runSignIn(device, config.signIn?.steps ?? [], { vars: variableSource(config), neverPress: config.safety.neverPress });
      jstore.audit.append({ type: 'sign_in', ok: true });
    } catch (error) {
      blocked = `the signIn macro failed: ${errText(error)}`;
      jstore.audit.append({ type: 'sign_in', ok: false, error: blocked });
    }
  }

  let session: SessionResult | undefined;
  let state: ToolkitState | null = null;
  const after: AfterSession = {};
  const logMarks = markLogs(Object.fromEntries(Object.entries(config.logs).map(([k, p]) => [k, configPath(config, p)])));

  // replay: a current script replays with no model; `only` never calls the agent
  let script: ReplayScript | undefined;
  const replay: ReplayInfo = {};
  let mode: RunMode = 'live';
  if (c.replayMode === 'off') replay.why = 'replay is off';
  else {
    const loaded = loadScript(config.root, journey);
    if (loaded.ok) script = loaded.script;
    else replay.why = loaded.problem.reason;
  }
  if (blocked === undefined && c.replayMode === 'only' && script === undefined) blocked = `replay only: ${replay.why ?? 'no replay script'}`;

  if (blocked === undefined) {
    const toolkitConfig: ToolkitConfig = {
      runDir: c.runDir,
      sessionDir,
      configFile: config.file,
      journeyPath: journey.file,
      bundleId: config.app.bundleId,
      udid: lease.udid,
      deviceSet: lease.deviceSet,
      session: sessionName(lease.id),
      neverPress: config.safety.neverPress,
      urlSchemes: config.app.urlSchemes,
      logMarks,
      maxCalls: Math.max(150, config.agent.maxTurns * 2),
    };
    let continuation: Continuation | undefined;
    if (script !== undefined) {
      mode = 'replay';
      const toolkit = createToolkit({
        device,
        store: jstore,
        journey,
        bundleId: config.app.bundleId,
        neverPress: config.safety.neverPress,
        urlSchemes: config.app.urlSchemes,
        logMarks,
        // the replay polls with snapshots: up to ~12 calls a step on top of the agent's budget
        maxCalls: Math.min(10_000, toolkitConfig.maxCalls + script.steps.length * 12),
        saveState: (st) => writeToolkitState(sessionDir, st),
        ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
      });
      writeToolkitState(sessionDir, toolkit.state());
      deps.log(`  replaying ${script.steps.length} recorded steps (no model)...`);
      jstore.audit.append({ type: 'replay_start', steps: script.steps.length, source: script.source.runId });
      const out = await replayScript({ toolkit, script, journey, ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }), now: () => deps.now().getTime(), log: deps.log });
      Object.assign(replay, { steps: out.total, replayed: out.done, replayMs: out.durationMs });
      jstore.audit.append({ type: 'replay_end', completed: out.completed, done: out.done, total: out.total, durationMs: out.durationMs, ...(out.stale === undefined ? {} : { staleStep: out.stale.index + 1, reason: out.stale.reason }) });
      if (out.completed) {
        deps.log(`  replayed all ${out.total} steps in ${Math.round(out.durationMs / 100) / 10} s`);
        session = { status: 'finished', turns: 0, finishedVia: 'finish', summary: `Replayed the recorded path (${out.total} steps) with no model.`, streamPath: '' };
      } else if (out.stale !== undefined) {
        replay.stale = { step: out.stale.index + 1, what: describeStep(out.stale.step), reason: out.stale.reason };
        if (c.replayMode === 'only') {
          session = { status: 'blocked', turns: 0, reason: `replay stopped at step ${out.stale.index + 1} of ${out.total} (${describeStep(out.stale.step)}): ${out.stale.reason}; replay only does not call the agent`, streamPath: '' };
        } else {
          mode = 'replay+fallback';
          continuation = {
            done: script.steps.slice(0, out.done).map(describeStep),
            stale: describeStep(out.stale.step),
            reason: out.stale.reason,
            checks: toolkit.state().checks.map((r) => ({ id: r.id, result: r.passed === null ? 'pending review' : r.passed ? 'pass' : 'fail' })),
          };
          toolkitConfig.resume = true;
          // the agent gets its whole budget on top of the calls the replay made
          toolkitConfig.maxCalls = Math.min(10_000, toolkitConfig.maxCalls + toolkit.state().callCount);
          const typed = toolkit.typedTexts();
          if (typed.length > 0) toolkitConfig.typed = typed;
        }
      }
    }
    if (session === undefined) {
      const toolkitConfigPath = join(sessionDir, 'toolkit-config.json');
      writeFileSync(toolkitConfigPath, `${JSON.stringify(toolkitConfig, null, 2)}\n`);
      const mcpConfigPath = join(sessionDir, 'mcp-config.json');
      writeFileSync(mcpConfigPath, `${JSON.stringify({ mcpServers: { [TOOLKIT_SERVER]: { command: process.execPath, args: [c.deps.toolkitEntry, toolkitConfigPath], env: {} } } }, null, 2)}\n`);
      const a0 = deps.now().getTime();
      try {
        const prompt = buildJourneyPrompt(journey, { signedIn: journey.start === 'signed-in', ...(continuation === undefined ? {} : { continuation }) });
        deps.log(`  agent session${continuation === undefined ? '' : ' (continuing the replay)'} (claude -p, model ${config.agent.model})...`);
        session = await deps.runAgent({ prompt, mcpConfigPath, toolkitConfigPath, cwd: sessionDir, maxTurns: config.agent.maxTurns, wallClockMs: config.agent.timeoutMinutes * 60_000, model: config.agent.model });
        deps.log(`  session ${session.status} after ${session.turns} turns${session.reason === undefined ? '' : `: ${redact(session.reason).slice(0, 200)}`}`);
      } catch (error) {
        blocked = `the agent session could not start: ${errText(error)}`;
      }
      replay.agentMs = deps.now().getTime() - a0;
    }
    try {
      state = readToolkitState(sessionDir);
    } catch (error) {
      jstore.audit.append({ type: 'toolkit_state_unreadable', error: errText(error) });
    }
    if (session?.status === 'blocked' && (session as { authFailure?: boolean }).authFailure === true) blocked = session.reason ?? 'authentication failed';
  }

  let finalScreenshot: string | undefined;
  const judgedUsage: Usage[] = [];
  if (blocked === undefined) {
    try {
      const shot = await device.screenshot();
      finalScreenshot = shot.path;
    } catch (error) {
      jstore.audit.append({ type: 'final_screenshot_failed', error: errText(error) });
    }

    // Diemon's own end-of-journey checks: log checks the agent never checked, and every command check
    for (const check of journey.checks) {
      const kind = checkKind(check);
      if ('log' in check.expect && kind === 'log' && !(state?.checks ?? []).some((r) => r.id === check.id)) {
        const mark = logMarks[check.expect.log.source];
        if (mark === undefined) continue;
        const slice = readLogSince(mark);
        const ref = jstore.evidence.put('log', slice.text);
        after[check.id] = { outcome: evaluateLog(check.expect.log, jstore.evidence.readText(ref.id)), evidenceIds: [ref.id] };
      } else if ('command' in check.expect) {
        deps.log(`  command check ${check.id}: ${check.expect.command.run}`);
        const r = await evaluateCommand(deps.exec, check.expect.command, { cwd: config.root, env });
        const ref = jstore.evidence.put('command_output', r.output);
        after[check.id] = { outcome: { passed: r.passed, detail: r.detail }, evidenceIds: [ref.id] };
      }
    }

    // judged checks: one isolated review of the latest screenshot recorded for each
    for (const check of journey.checks) {
      if (!('judged' in check.expect)) continue;
      const rec = [...(state?.checks ?? [])].reverse().find((r) => r.id === check.id && r.evidenceIds.length > 0);
      const shotId = rec?.evidenceIds[0];
      const ref = shotId === undefined ? undefined : jstore.evidence.ref(shotId);
      if (ref === undefined || ref.kind !== 'screenshot') continue;
      deps.log(`  reviewing judged check ${check.id} (model ${c.judgeModel})`);
      const answer = await deps.reviewer({ question: check.expect.judged.question, description: check.description, screenshotPath: join(c.runDir, ref.path), workDir: join(sessionDir, 'judged', check.id), model: c.judgeModel });
      if (answer.usage !== undefined) judgedUsage.push(answer.usage);
      jstore.audit.append({ type: 'judged_review', checkId: check.id, evidenceId: ref.id, ...('problem' in answer ? { problem: answer.problem } : { passed: answer.passed, detail: answer.detail }) });
      if (!('problem' in answer)) after[check.id] = { outcome: { passed: answer.passed, detail: answer.detail }, evidenceIds: [ref.id] };
    }
  }

  const checks = finalizeChecks(journey, state?.checks ?? [], jstore.evidence, config.app.bundleId, after);
  const finished = session?.status === 'finished';
  const { verdict, reasons } = journeyVerdict(checks, { finished, ...(session?.reason === undefined ? {} : { reason: redact(session.reason).slice(0, 300) }) }, blocked);

  // evidence paths for everything cited
  const evidencePaths: Record<string, string> = {};
  const cite = (id: string): void => {
    const ref = jstore.evidence.ref(id);
    if (ref !== undefined) evidencePaths[id] = ref.path;
  };
  checks.forEach((r) => r.evidenceIds.forEach(cite));
  (state?.findings ?? []).forEach((f) => f.evidenceIds.forEach(cite));
  (state?.uxNotes ?? []).forEach((n) => n.evidenceIds.forEach(cite));
  const failureScreenshots: Record<string, string> = {};
  for (const s of state?.screenshots ?? []) {
    if (s.checkId !== undefined) {
      failureScreenshots[s.checkId] = s.evidenceId;
      cite(s.evidenceId);
    }
  }

  // bug drafts for each failed required check
  const bugs: string[] = [];
  if (verdict === 'fail') {
    const bugsDir = join(c.runDir, BUGS_DIR);
    mkdirSync(bugsDir, { recursive: true });
    for (const result of checks.filter((r) => r.required && r.outcome === 'fail')) {
      const check = journey.checks.find((x) => x.id === result.id);
      if (check === undefined) continue;
      const shotId = failureScreenshots[result.id];
      const screenshot = shotId !== undefined ? evidencePaths[shotId] : (result.evidenceIds.map((id) => jstore.evidence.ref(id)).find((r) => r?.kind === 'screenshot')?.path ?? finalScreenshot);
      let n = 1;
      while (existsSync(join(bugsDir, `${n}.md`))) n += 1;
      const rel = `${BUGS_DIR}/${n}.md`;
      writeFileSync(join(c.runDir, rel), redact(renderBug({ journey, check, result, ...(screenshot === undefined ? {} : { screenshot }), runId: c.runId, bundleId: config.app.bundleId, device: config.simulator.device })));
      bugs.push(rel);
    }
  }

  // cost, the comparison with the last live pass, and the recording of a clean pass
  const usage = addUsage(session?.usage, ...judgedUsage);
  const durationMs = deps.now().getTime() - t0.getTime();
  if (mode !== 'live' && script?.baseline !== undefined) {
    const b = script.baseline;
    replay.saved = { tokens: totalTokens(b.usage) - totalTokens(usage), usd: Math.round((b.usage.costUsd - usage.costUsd) * 1e6) / 1e6, baselineRunId: b.runId, baselineTokens: totalTokens(b.usage), baselineMs: b.durationMs };
  }
  if (verdict === 'pass' && c.record && mode !== 'replay' && state !== null) {
    const previous = previousBaseline(config.root, journey.id);
    const compiled = compileScript({ journey, state, runId: c.runId, mode, at: deps.now(), usage, durationMs, ...(previous === undefined ? {} : { previous }) });
    if (compiled.ok) {
      try {
        saveScript(config.root, compiled.script);
        replay.recording = `recorded ${relative(config.root, replayPath(config.root, journey.id))} (${compiled.script.steps.length} steps)`;
      } catch (error) {
        replay.recording = `not recorded: ${errText(error)}`;
      }
    } else replay.recording = `not recorded: ${compiled.reason}`;
    jstore.audit.append({ type: 'replay_record', result: replay.recording });
    deps.log(`  ${replay.recording}`);
  }

  jstore.audit.append({ type: 'journey_end', journeyId: journey.id, verdict, reasons, mode, ...(usage.calls === 0 ? {} : { costUsd: usage.costUsd, tokens: totalTokens(usage) }) });
  deps.log(`  ${verdict.toUpperCase()}${reasons.length === 0 ? '' : `: ${reasons[0]}`} (${mode}${usage.calls === 0 ? '' : `, ${formatUsd(usage.costUsd)}`})`);
  void store;
  return {
    id: journey.id,
    title: journey.title,
    file: relative(config.root, journey.file),
    intent: journey.intent,
    tags: journey.tags,
    start: journey.start,
    verdict: verdict as Verdict,
    reasons,
    startedAt: t0.toISOString(),
    durationMs,
    session: sessionSummary(session, blocked),
    checks,
    findings: state?.findings ?? [],
    uxNotes: state?.uxNotes ?? [],
    evidencePaths,
    ...(finalScreenshot === undefined ? {} : { finalScreenshot }),
    failureScreenshots,
    bugs,
    refusals: state?.refusals.length ?? 0,
    toolCalls: state?.callCount ?? 0,
    mode,
    replay,
    usage,
  };
}
