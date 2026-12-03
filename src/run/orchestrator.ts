import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { SessionResult } from '../agent/session.js';
import { TOOLKIT_SERVER } from '../agent/session.js';
import { buildJourneyPrompt } from '../agent/prompt.js';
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
import type { Lease } from '../device/simlock.js';
import type { DeviceLike } from '../device/types.js';
import { type Exec, runShell } from '../exec.js';
import { type LoadedJourney, journeyConfigProblems } from '../journey/load.js';
import { checkKind } from '../journey/schema.js';
import { packageVersion } from '../paths.js';
import { BUGS_DIR, type JourneyReport, REPORT_HTML, REPORT_JSON, REPORT_MD, type RunReport, type SessionSummary } from '../report/model.js';
import { renderBug, renderHtml, renderMarkdown } from '../report/render.js';
import { redact, redactDeep } from '../safety/redact.js';
import { type ToolkitState, readToolkitState } from '../toolkit/state.js';
import type { ToolkitConfig } from '../toolkit/config.js';
import { registerRunSecrets } from './secrets.js';
import { type AfterSession, EXIT_CODES, type Verdict, finalizeChecks, journeyVerdict, runVerdict } from './verdict.js';

/** Everything the orchestrator does to the outside world, so tests can replace it. */
export type RunDeps = {
  exec: Exec;
  now: () => Date;
  lease: (o: { device: string; runtime?: string }) => Promise<Lease>;
  release: (lease: Lease) => Promise<{ ok: boolean; error?: string }>;
  device: (lease: Lease, store: RunStore) => DeviceLike;
  prepareApp: (plan: AppPlan) => Promise<void>;
  install: (lease: Lease, appPath: string) => Promise<void>;
  runAgent: (o: { prompt: string; mcpConfigPath: string; toolkitConfigPath: string; cwd: string; maxTurns: number; wallClockMs: number; model: string }) => Promise<SessionResult>;
  reviewer: JudgedReviewer;
  toolkitEntry: string;
  log: (line: string) => void;
};

export type RunOptions = { journeys: LoadedJourney[]; keepSim?: boolean; runId?: string };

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
    `hooks: beforeRun ${config.hooks.beforeRun === '' ? '(none)' : `\`${config.hooks.beforeRun}\``}, beforeJourney ${config.hooks.beforeJourney === '' ? '(none)' : `\`${config.hooks.beforeJourney}\``}, afterRun ${config.hooks.afterRun === '' ? '(none)' : `\`${config.hooks.afterRun}\``}`,
    `runs go to: ${configPath(config, config.runsDir)}`,
    `journeys (${journeys.length}):`,
  ];
  for (const j of journeys) {
    const prompt = buildJourneyPrompt(j, { signedIn: j.start === 'signed-in' });
    lines.push(`  - ${j.id} [${j.status}${j.start === 'signed-in' ? ', signed-in' : ''}] ${j.title} (prompt ${Buffer.byteLength(prompt)} bytes)`);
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
        await deps.prepareApp(plan);
      } catch (error) {
        setupProblem = `the app could not be prepared: ${errText(error)}`;
      }
    }
    if (setupProblem === undefined) {
      try {
        deps.log(`leasing a simulator (${config.simulator.device})...`);
        lease = await deps.lease({ device: config.simulator.device, ...(config.simulator.runtime === undefined ? {} : { runtime: config.simulator.runtime }) });
        recordLease(config.root, { leaseId: lease.id, udid: lease.udid, deviceSet: lease.deviceSet, pid: process.pid, runId, startedAt: deps.now().toISOString() });
        store.audit.append({ type: 'lease', leaseId: lease.id, udid: lease.udid });
        deps.log(`leased ${lease.id} (${lease.udid})`);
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
      if (stopAll !== undefined || lease === undefined || device === undefined) {
        reports.push(blockedReport(journey, stopAll ?? 'no simulator'));
        continue;
      }
      const report = await runOneJourney(config, journey, { runId, runDir, store, lease, device, deps, judgeModel, hook, hookEnv, plan });
      reports.push(report);
      if (report.verdict === 'blocked' && /authenticat/i.test(report.reasons.join(' '))) stopAll = report.reasons[0];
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
    const after = await hook('afterRun', hookEnv()).catch((e: unknown) => errText(e));
    if (after !== undefined) notes.push(after);
  }

  if (setupProblem !== undefined) notes.unshift(setupProblem);
  const verdict = runVerdict(reports.map((r) => r.verdict));
  const finished = deps.now();
  const report: RunReport = redactDeep({
    version: 1,
    tool: { name: 'diemon', version: packageVersion() },
    runId,
    startedAt: started.toISOString(),
    finishedAt: finished.toISOString(),
    durationMs: finished.getTime() - started.getTime(),
    app: { bundleId: config.app.bundleId, install: plan.kind === 'system' ? 'system' : plan.build === undefined ? 'installed' : 'built' },
    simulator: {
      device: config.simulator.device,
      ...(config.simulator.runtime === undefined ? {} : { runtime: config.simulator.runtime }),
      ...(lease === undefined ? {} : { leaseId: lease.id, udid: lease.udid }),
      ...(kept ? { kept: true } : {}),
    },
    agent: { model: config.agent.model, judgeModel },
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
    const toolkitConfigPath = join(sessionDir, 'toolkit-config.json');
    writeFileSync(toolkitConfigPath, `${JSON.stringify(toolkitConfig, null, 2)}\n`);
    const mcpConfigPath = join(sessionDir, 'mcp-config.json');
    writeFileSync(mcpConfigPath, `${JSON.stringify({ mcpServers: { [TOOLKIT_SERVER]: { command: process.execPath, args: [c.deps.toolkitEntry, toolkitConfigPath], env: {} } } }, null, 2)}\n`);
    try {
      const prompt = buildJourneyPrompt(journey, { signedIn: journey.start === 'signed-in' });
      deps.log(`  agent session (claude -p, model ${config.agent.model})...`);
      session = await deps.runAgent({ prompt, mcpConfigPath, toolkitConfigPath, cwd: sessionDir, maxTurns: config.agent.maxTurns, wallClockMs: config.agent.timeoutMinutes * 60_000, model: config.agent.model });
      deps.log(`  session ${session.status} after ${session.turns} turns${session.reason === undefined ? '' : `: ${redact(session.reason).slice(0, 200)}`}`);
    } catch (error) {
      blocked = `the agent session could not start: ${errText(error)}`;
    }
    try {
      state = readToolkitState(sessionDir);
    } catch (error) {
      jstore.audit.append({ type: 'toolkit_state_unreadable', error: errText(error) });
    }
    if (session?.status === 'blocked' && (session as { authFailure?: boolean }).authFailure === true) blocked = session.reason ?? 'authentication failed';
  }

  let finalScreenshot: string | undefined;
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
      jstore.audit.append({ type: 'judged_review', checkId: check.id, evidenceId: ref.id, ...('problem' in answer ? { problem: answer.problem } : { passed: answer.passed, detail: answer.detail }) });
      if (!('problem' in answer)) after[check.id] = { outcome: answer, evidenceIds: [ref.id] };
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

  jstore.audit.append({ type: 'journey_end', journeyId: journey.id, verdict, reasons });
  deps.log(`  ${verdict.toUpperCase()}${reasons.length === 0 ? '' : `: ${reasons[0]}`}`);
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
    durationMs: deps.now().getTime() - t0.getTime(),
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
  };
}
