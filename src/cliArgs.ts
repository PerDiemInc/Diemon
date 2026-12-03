/** Command-line parsing for `diemon` (no dependency; tested in test/cliArgs.test.ts). */

export const COMMANDS = ['init', 'doctor', 'run', 'report', 'list', 'new', 'author', 'sync', 'explore', 'ui', 'clean', 'help', 'version'] as const;
export type Command = (typeof COMMANDS)[number];

export type ParsedArgs = {
  command: Command;
  /** Positional arguments after the command. */
  positionals: string[];
  journeys: string[];
  tags: string[];
  keepSim: boolean;
  dryRun: boolean;
  deep: boolean;
  open: boolean;
  force: boolean;
  port?: number;
  example?: string;
  app?: string;
  /** `author --id`: the id of the drafted journey. */
  id?: string;
  /** `sync --repo`: the app's git repository (default: the config's directory). */
  repo?: string;
  /** `sync --since`: a git ref to diff from (default: the last synced commit). */
  since?: string;
  /** `sync --run`: run the affected active journeys afterwards. */
  run: boolean;
  /** `explore --minutes`. */
  minutes?: number;
  /** `explore --focus`: an area to explore first. */
  focus?: string;
  /** `run --replay` (auto), `--replay-only` (only), `--no-replay` (off): overrides `run.replay`. */
  replay?: 'auto' | 'off' | 'only';
  /** `run --max-cost <usd>`. */
  maxCost?: number;
  /** `run --no-build-cache`. */
  noBuildCache: boolean;
  config?: string;
};

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

type FlagSpec = { takesValue: boolean; commands: readonly Command[] | 'all' };
const FLAGS: Record<string, FlagSpec> = {
  '--journey': { takesValue: true, commands: ['run'] },
  '--tag': { takesValue: true, commands: ['run'] },
  '--keep-sim': { takesValue: false, commands: ['run'] },
  '--dry-run': { takesValue: false, commands: ['run'] },
  '--deep': { takesValue: false, commands: ['doctor'] },
  '--open': { takesValue: false, commands: ['report'] },
  '--port': { takesValue: true, commands: ['ui'] },
  '--example': { takesValue: true, commands: ['init'] },
  '--app': { takesValue: true, commands: ['init'] },
  '--force': { takesValue: false, commands: ['init', 'new', 'author'] },
  '--id': { takesValue: true, commands: ['author'] },
  '--repo': { takesValue: true, commands: ['sync'] },
  '--since': { takesValue: true, commands: ['sync'] },
  '--run': { takesValue: false, commands: ['sync'] },
  '--minutes': { takesValue: true, commands: ['explore'] },
  '--focus': { takesValue: true, commands: ['explore'] },
  '--replay': { takesValue: false, commands: ['run'] },
  '--replay-only': { takesValue: false, commands: ['run'] },
  '--no-replay': { takesValue: false, commands: ['run'] },
  '--max-cost': { takesValue: true, commands: ['run'] },
  '--no-build-cache': { takesValue: false, commands: ['run'] },
  '--config': { takesValue: true, commands: 'all' },
};

const ALIASES: Record<string, string> = { '-j': '--journey', '-t': '--tag', '-h': '--help', '-v': '--version', '-c': '--config' };

const splitList = (v: string): string[] => v.split(',').map((s) => s.trim()).filter((s) => s !== '');

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const out: ParsedArgs = { command: 'help', positionals: [], journeys: [], tags: [], keepSim: false, dryRun: false, deep: false, open: false, force: false, run: false, noBuildCache: false };
  const args = [...argv];
  let commandSeen = false;
  while (args.length > 0) {
    let arg = args.shift() as string;
    if (arg === '--') {
      out.positionals.push(...args.splice(0));
      break;
    }
    if (ALIASES[arg] !== undefined) arg = ALIASES[arg] as string;
    if (arg === '--help') {
      out.command = 'help';
      return out;
    }
    if (arg === '--version') {
      out.command = 'version';
      return out;
    }
    if (arg.startsWith('-')) {
      let name = arg;
      let inline: string | undefined;
      const eq = arg.indexOf('=');
      if (arg.startsWith('--') && eq > 0) {
        name = arg.slice(0, eq);
        inline = arg.slice(eq + 1);
      }
      const spec = FLAGS[name];
      if (spec === undefined) throw new UsageError(`unknown option ${name}`);
      if (spec.commands !== 'all' && commandSeen && !spec.commands.includes(out.command)) throw new UsageError(`${name} does not apply to \`diemon ${out.command}\``);
      let value: string | undefined;
      if (spec.takesValue) {
        value = inline ?? args.shift();
        if (value === undefined || value === '' || (inline === undefined && value.startsWith('-'))) throw new UsageError(`${name} needs a value`);
      } else if (inline !== undefined) {
        throw new UsageError(`${name} takes no value`);
      }
      switch (name) {
        case '--journey':
          out.journeys.push(...splitList(value as string));
          break;
        case '--tag':
          out.tags.push(...splitList(value as string));
          break;
        case '--keep-sim':
          out.keepSim = true;
          break;
        case '--dry-run':
          out.dryRun = true;
          break;
        case '--deep':
          out.deep = true;
          break;
        case '--open':
          out.open = true;
          break;
        case '--force':
          out.force = true;
          break;
        case '--port': {
          const port = Number(value);
          if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError('--port must be a number from 1 to 65535');
          out.port = port;
          break;
        }
        case '--example':
          out.example = value as string;
          break;
        case '--app':
          out.app = value as string;
          break;
        case '--id':
          out.id = value as string;
          break;
        case '--repo':
          out.repo = value as string;
          break;
        case '--since':
          out.since = value as string;
          break;
        case '--run':
          out.run = true;
          break;
        case '--minutes': {
          const minutes = Number(value);
          if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) throw new UsageError('--minutes must be a whole number from 1 to 120');
          out.minutes = minutes;
          break;
        }
        case '--focus':
          out.focus = value as string;
          break;
        case '--replay':
        case '--replay-only':
        case '--no-replay': {
          const mode = name === '--replay' ? 'auto' : name === '--replay-only' ? 'only' : 'off';
          if (out.replay !== undefined && out.replay !== mode) throw new UsageError('use only one of --replay, --replay-only, --no-replay');
          out.replay = mode;
          break;
        }
        case '--max-cost': {
          const usd = Number((value as string).replace(/^\$/, ''));
          if (!Number.isFinite(usd) || usd < 0 || usd > 100_000) throw new UsageError('--max-cost must be an amount in USD, like 2.50');
          out.maxCost = usd;
          break;
        }
        case '--no-build-cache':
          out.noBuildCache = true;
          break;
        case '--config':
          out.config = value as string;
          break;
        default:
          throw new UsageError(`unknown option ${name}`);
      }
      continue;
    }
    if (!commandSeen) {
      if (!(COMMANDS as readonly string[]).includes(arg)) throw new UsageError(`unknown command "${arg}". Commands: ${COMMANDS.filter((c) => c !== 'version').join(', ')}`);
      out.command = arg as Command;
      commandSeen = true;
      continue;
    }
    out.positionals.push(arg);
  }
  if (out.command === 'new' && out.positionals.length !== 1) throw new UsageError('usage: diemon new <journey-id>');
  if (out.command === 'author') {
    const description = out.positionals.join(' ').trim();
    if (description === '') throw new UsageError('usage: diemon author "<what to test, in plain English>" [--id <id>] [--force]');
    out.positionals = [description];
  }
  if (out.command === 'report' && out.positionals.length > 1) throw new UsageError('usage: diemon report [<run id>] [--open]');
  if (!['new', 'report', 'author', 'help'].includes(out.command) && out.positionals.length > 0) throw new UsageError(`unexpected argument "${out.positionals[0]}"`);
  return out;
}

export const USAGE = `diemon: your AI QA engineer for iOS apps. The agent taps. Your checks decide.

Usage:
  diemon init [--example settings] [--app path/to/My.app] [--force]
                                       write diemon.config.yaml, journeys/, .gitignore lines
  diemon doctor [--deep]                check Node, Xcode, simctl, SimLock, agent-device, claude, disk
                                       (--deep: one tiny claude -p call)
  diemon run [--journey a,b] [--tag smoke] [--keep-sim] [--dry-run]
             [--replay | --replay-only | --no-replay] [--max-cost <usd>] [--no-build-cache]
                                       run journeys (active ones by default); exit 0 pass, 1 fail,
                                       3 blocked, 5 inconclusive, 2 usage error. Journeys with a
                                       recorded script replay with no model and fall back to the
                                       agent at the first stale step; --max-cost stops starting
                                       journeys once the run has spent more
  diemon report [<run id>] [--open]     print a run's report (latest by default); --open opens report.html
  diemon list                           journeys and their last verdict
  diemon new <id> [--force]             scaffold journeys/<id>.yaml
  diemon author "<what to test>" [--id <id>] [--force]
                                       draft journeys/<id>.yaml (status: draft) from plain English
                                       with one claude -p call; never touches a device
  diemon sync [--repo <app repo>] [--since <git ref>] [--run]
                                       read the app's git changes since the last sync; flag affected
                                       journeys, draft new ones, propose edits (<id>.proposed.yaml);
                                       --run then runs the affected active journeys
  diemon explore [--minutes 10] [--focus "<area>"]
                                       a live agent explores the app; writes .diemon/app-map.md and
                                       draft journeys for the main flows
  diemon ui [--port 4400]               local dashboard of runs, journeys, bugs and screenshots
  diemon clean                          release simulator leases left by crashed or --keep-sim runs

Options:
  --config <path>                      use this diemon.config.yaml (default: found from the current directory up)
  -h, --help    -v, --version
`;
