#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Usage, addUsage, formatUsage, formatUsd } from './agent/usage.js';
import { USAGE, UsageError, parseArgs } from './cliArgs.js';
import { type CheckResult, formatDoctor, runDoctor, simulatorChecks } from './commands/doctor.js';
import { authorJourney } from './commands/author.js';
import { exploreApp } from './commands/explore.js';
import { syncJourneys } from './commands/sync.js';
import { init, newJourney } from './commands/init.js';
import { lastVerdicts, listRunIds, readRunReport, runsDir } from './commands/runs.js';
import { ConfigError, findConfig, loadConfig } from './config/load.js';
import type { LoadedConfig } from './config/schema.js';
import { forgetLease, staleLeases } from './device/leaseRegistry.js';
import { releaseLease } from './device/simlock.js';
import { killAllTracked, realExec } from './exec.js';
import { JourneyError, journeyConfigProblems, loadJourneys, proposedEdits, selectJourneys } from './journey/load.js';
import { packageVersion } from './paths.js';
import { REPORT_HTML, REPORT_MD } from './report/model.js';
import { describePlan, runJourneys } from './run/orchestrator.js';
import { appendCost, readCosts } from './run/costs.js';
import { realDeps } from './run/realDeps.js';
import { EXIT_CODES, EXIT_USAGE } from './run/verdict.js';
import { startUi } from './ui/server.js';

type Io = { out: (s: string) => void; err: (s: string) => void; cwd: string };

const defaultIo: Io = { out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`), cwd: process.cwd() };

function configFor(path: string | undefined, io: Io): LoadedConfig {
  return loadConfig(path ?? findConfig(io.cwd));
}

/** Adds what a command's model calls cost to .diemon/costs.jsonl and says it. */
function recordCost(config: LoadedConfig, command: 'author' | 'sync' | 'explore', parts: readonly Usage[], journeys: string[] | undefined, io: Io): void {
  if (parts.length === 0) return;
  const usage = addUsage(...parts);
  appendCost(config.root, { at: new Date().toISOString(), command, usage, ...(journeys === undefined ? {} : { journeys }) });
  io.err(`cost: ${formatUsage(usage)}`);
}

/** Runs one CLI invocation; resolves to the exit code. */
export async function main(argv: readonly string[], io: Io = defaultIo): Promise<number> {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    io.err(`diemon: ${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  try {
    switch (args.command) {
      case 'help':
        io.out(USAGE);
        return 0;
      case 'version':
        io.out(packageVersion());
        return 0;

      case 'init': {
        const r = await init({ dir: io.cwd, ...(args.example === undefined ? {} : { example: args.example }), ...(args.app === undefined ? {} : { app: args.app }), force: args.force, exec: realExec });
        for (const f of r.written) io.out(`wrote ${f}`);
        if (r.gitignore.length > 0) io.out(`added to .gitignore: ${r.gitignore.join(' ')}`);
        for (const n of r.notes) io.out(`note: ${n}`);
        io.out('\nNext: diemon doctor, then diemon run');
        return 0;
      }

      case 'doctor': {
        const extra: CheckResult[] = [];
        const file = args.config ?? findConfig(io.cwd);
        if (file !== undefined) {
          try {
            const config = loadConfig(file);
            const { journeys, errors } = loadJourneys(config);
            const problems = [...errors, ...journeys.flatMap((j) => journeyConfigProblems(j, config))];
            extra.push(...(await simulatorChecks(realExec, config.simulator)));
            extra.push(
              problems.length === 0
                ? { name: 'project', ok: true, detail: `${relative(io.cwd, config.file) || config.file}: ${journeys.length} journeys, app ${config.app.bundleId}` }
                : { name: 'project', ok: false, detail: problems.join('; ') },
            );
          } catch (error) {
            extra.push({ name: 'project', ok: false, detail: error instanceof Error ? error.message : String(error) });
          }
        } else {
          extra.push({ name: 'project', ok: true, warn: true, detail: 'no diemon.config.yaml here (run diemon init)' });
        }
        const results = await runDoctor(realExec, { deep: args.deep, extra });
        io.out(formatDoctor(results));
        return results.every((r) => r.ok) ? 0 : 1;
      }

      case 'list': {
        const config = configFor(args.config, io);
        const { journeys, errors } = loadJourneys(config);
        const last = lastVerdicts(runsDir(config));
        for (const e of errors) io.err(`invalid: ${e}`);
        if (journeys.length === 0) io.out('no journeys (diemon new <id>)');
        const width = Math.max(0, ...journeys.map((j) => j.id.length));
        for (const j of journeys) {
          const l = last.get(j.id);
          io.out(`${j.id.padEnd(width)}  ${j.status.padEnd(11)}  ${(l === undefined ? '-' : l.verdict.toUpperCase()).padEnd(12)}  ${j.tags.length === 0 ? '' : `[${j.tags.join(', ')}] `}${j.title}`);
        }
        const proposed = proposedEdits(config);
        if (proposed.length > 0) io.out(`\n${proposed.length} proposed edit${proposed.length === 1 ? '' : 's'} from diemon sync waiting for review: ${proposed.map((f) => `journeys/${f}`).join(', ')}`);
        return errors.length === 0 ? 0 : 1;
      }

      case 'new': {
        const config = configFor(args.config, io);
        const file = newJourney({ root: config.root, id: args.positionals[0] as string, force: args.force });
        io.out(`wrote ${relative(io.cwd, file)} (status: draft; set it to active when it is ready)`);
        return 0;
      }

      case 'author': {
        const config = configFor(args.config, io);
        io.err('drafting a journey with one claude -p call (no simulator is used)...');
        const spent: Usage[] = [];
        let r;
        try {
          r = await authorJourney({ description: args.positionals[0] as string, config, force: args.force, onUsage: (u) => spent.push(u), ...(args.id === undefined ? {} : { id: args.id }) });
        } finally {
          recordCost(config, 'author', spent, r === undefined ? undefined : [r.journey.id], io);
        }
        const rel = relative(io.cwd, r.file) || r.file;
        io.out(`wrote ${rel} (status: draft, ${r.journey.checks.length} check${r.journey.checks.length === 1 ? '' : 's'}: ${r.journey.checks.map((c) => c.id).join(', ')})`);
        for (const n of r.notes) io.out(`review: ${n}`);
        io.out(`\nNext: read ${rel}, then diemon run --journey ${r.journey.id}; set status: active when it passes for the right reason`);
        return 0;
      }

      case 'sync': {
        const config = configFor(args.config, io);
        const { journeys: all, errors } = loadJourneys(config);
        for (const e of errors) io.err(`invalid journey (left out of the sync): ${e}`);
        io.err('reading git changes; one claude -p call (no simulator is used)...');
        const spent: Usage[] = [];
        let r;
        try {
          r = await syncJourneys({ config, journeys: all, exec: realExec, onUsage: (u) => spent.push(u), ...(args.repo === undefined ? {} : { repo: resolve(io.cwd, args.repo) }), ...(args.since === undefined ? {} : { since: args.since }) });
        } finally {
          recordCost(config, 'sync', spent, r === undefined ? undefined : [...r.plan.affected.map((a) => a.id), ...r.plan.newJourneys.map((n) => n.journey.id)], io);
        }
        if (r.upToDate) {
          io.out(`up to date: nothing new since ${r.changes.baseLabel}`);
          return 0;
        }
        io.out(`${r.changes.commits} commit(s), ${r.changes.files.length} file(s) since ${r.changes.baseLabel}`);
        if (r.plan.summary !== '') io.out(r.plan.summary);
        io.out(`affected: ${r.plan.affected.length === 0 ? 'none' : r.plan.affected.map((a) => a.id).join(', ')}`);
        for (const a of r.plan.affected) io.out(`  ${a.id}: ${a.why}`);
        for (const f of r.written) io.out(`wrote ${f}`);
        for (const n of r.plan.notes) io.out(`review: ${n}`);
        io.out(`report: ${r.reportFile}`);
        if (!args.run) return 0;
        const journeys = all.filter((j) => r.runnable.includes(j.id));
        if (journeys.length === 0) {
          io.out('--run: no affected active journey to run');
          return 0;
        }
        io.out(`\n--run: ${journeys.map((j) => j.id).join(', ')}`);
        const { report, runDir } = await runJourneys(config, { journeys }, realDeps(config, (line) => io.err(line)));
        io.out(`\n${report.verdict.toUpperCase()}: ${report.journeys.map((j) => `${j.id} ${j.verdict}`).join(', ')}`);
        io.out(`report: ${join(relative(io.cwd, runDir) || runDir, REPORT_MD)}`);
        return EXIT_CODES[report.verdict];
      }

      case 'explore': {
        const config = configFor(args.config, io);
        const minutes = args.minutes ?? 10;
        const existingIds = loadJourneys(config).journeys.map((j) => j.id);
        const deps = realDeps(config, (line) => io.err(line));
        const spent: Usage[] = [];
        let r;
        try {
          r = await exploreApp(config, { minutes, existingIds, onUsage: (u) => spent.push(u), ...(args.focus === undefined ? {} : { focus: args.focus }) }, deps);
        } finally {
          recordCost(config, 'explore', spent, undefined, io);
        }
        io.out(`app map: ${r.appMapFile}`);
        for (const f of r.written) io.out(`wrote ${f} (status: draft)`);
        if (r.findings > 0) io.out(`${r.findings} finding(s) noted: see ${r.appMapFile}`);
        for (const n of r.notes) io.out(`review: ${n}`);
        io.out(`\nNext: review the drafts, then diemon run --journey <id>; evidence in ${r.exploreDir}`);
        return 0;
      }

      case 'report': {
        const config = configFor(args.config, io);
        const dir = runsDir(config);
        const runId = args.positionals[0] ?? listRunIds(dir)[0];
        if (runId === undefined) {
          io.err('no runs yet (diemon run)');
          return 1;
        }
        readRunReport(dir, runId);
        io.out(readFileSync(join(dir, runId, REPORT_MD), 'utf8'));
        if (args.open) {
          const html = join(dir, runId, REPORT_HTML);
          await realExec(process.platform === 'darwin' ? 'open' : 'xdg-open', [html], { timeoutMs: 10_000 });
          io.out(`opened ${html}`);
        }
        return 0;
      }

      case 'clean': {
        const config = configFor(args.config, io);
        const stale = staleLeases(config.root);
        if (stale.length === 0) io.out('no stale simulator leases');
        let failed = 0;
        for (const l of stale) {
          const r = await releaseLease(realExec, l.leaseId);
          if (r.ok) {
            forgetLease(config.root, l.leaseId);
            io.out(`released ${l.leaseId} (run ${l.runId}${l.kept === true ? ', kept with --keep-sim' : ''})`);
          } else {
            failed += 1;
            io.err(`could not release ${l.leaseId}: ${r.error ?? 'unknown error'}`);
          }
        }
        return failed === 0 ? 0 : 1;
      }

      case 'ui': {
        const config = configFor(args.config, io);
        const { url } = await startUi({ port: args.port ?? 4400, runsDir: runsDir(config), journeys: () => loadJourneys(config), costs: () => readCosts(config.root) });
        io.out(`Diemon dashboard: ${url} (Ctrl-C to stop)`);
        await new Promise<void>(() => {});
        return 0;
      }

      case 'run': {
        const config = configFor(args.config, io);
        const { journeys: all, errors } = loadJourneys(config);
        if (errors.length > 0) {
          for (const e of errors) io.err(`invalid journey: ${e}`);
          return EXIT_USAGE;
        }
        const journeys = selectJourneys(all, { ids: args.journeys, tags: args.tags });
        if (journeys.length === 0) {
          io.err(all.length === 0 ? 'no journeys in journeys/ (diemon new <id>)' : 'no journey selected (only active journeys run by default; name others with --journey)');
          return EXIT_USAGE;
        }
        const problems = journeys.flatMap((j) => journeyConfigProblems(j, config));
        if (args.dryRun) {
          for (const line of describePlan(config, journeys)) io.out(line);
          for (const p of problems) io.err(`problem: ${p}`);
          io.out(problems.length === 0 ? '\ndry run: the config and journeys are valid; nothing was leased, installed or run' : '\ndry run: fix the problems above');
          return problems.length === 0 ? 0 : EXIT_USAGE;
        }
        const deps = realDeps(config, (line) => io.err(line));
        let interrupted = false;
        const onSignal = (): void => {
          if (interrupted) {
            killAllTracked();
            process.exit(130);
          }
          interrupted = true;
          io.err('interrupted: stopping (Ctrl-C again to quit at once; `diemon clean` releases a leftover simulator)');
          killAllTracked('SIGTERM');
        };
        process.on('SIGINT', onSignal);
        try {
          const { report, runDir } = await runJourneys(
            config,
            { journeys, keepSim: args.keepSim, ...(args.replay === undefined ? {} : { replay: args.replay }), ...(args.maxCost === undefined ? {} : { maxCostUsd: args.maxCost }), ...(args.noBuildCache ? { buildCache: false } : {}) },
            deps,
          );
          io.out(`\n${report.verdict.toUpperCase()}: ${report.journeys.map((j) => `${j.id} ${j.verdict}${j.mode === undefined || j.mode === 'live' ? '' : ` (${j.mode})`}`).join(', ')}`);
          io.out(`cost: ${formatUsage(report.usage)}${report.budget?.stopped === true ? ` (--max-cost ${formatUsd(report.budget.maxCostUsd)} reached)` : ''}`);
          io.out(`report: ${join(relative(io.cwd, runDir) || runDir, REPORT_MD)} (diemon report --open for the HTML)`);
          return interrupted ? 130 : EXIT_CODES[report.verdict];
        } finally {
          process.off('SIGINT', onSignal);
        }
      }
    }
  } catch (error) {
    const usage = error instanceof ConfigError || error instanceof JourneyError || error instanceof UsageError;
    io.err(`diemon: ${error instanceof Error ? error.message : String(error)}`);
    return usage ? EXIT_USAGE : 1;
  }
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
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`diemon: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}

