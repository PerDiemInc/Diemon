import { redact } from '../safety/redact.js';

/**
 * How Diemon runs the `claude` CLI headlessly (`claude -p`), shared by the journey session, the
 * judged-check review and `doctor --deep`.
 *
 * AUTHENTICATION: whatever the Claude Code CLI on this machine is logged in with (a Claude
 * subscription login, `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, or `ANTHROPIC_API_KEY`).
 *
 * THE CHILD'S ENVIRONMENT IS AN ALLOWLIST: only the variables below reach claude (and through it
 * the toolkit MCP server). A Claude Code host's own session variables, cloud credentials and other
 * tools' tokens never do, and the variables that would switch on extra MCP servers or tools are
 * deleted whatever the caller passes.
 */
const ALLOWED_ENV: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'TERM',
  'TZ',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CONFIG_DIR',
  'ANTHROPIC_API_KEY',
  'XDG_CONFIG_HOME',
  'DEVELOPER_DIR',
]);

export function isAllowedEnvName(name: string): boolean {
  return ALLOWED_ENV.has(name) || name.startsWith('LC_');
}

/** Deleted from the child whatever the caller passes: other providers, gateways, host session plumbing, extra MCP servers. */
export const STRIPPED_ENV: readonly string[] = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_SIMPLE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDECODE',
  'CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH',
  'CLAUDE_CODE_ENABLE_CFC',
  'CLAUDE_CODE_ENABLE_DESIGN_MCP',
  'CLAUDE_CODE_TERMINAL_MCP_TOOLS',
  'CLAUDE_CODE_ENABLE_ASK_USER_QUESTION_TOOL',
];

/**
 * Set for every headless run, on top of `--setting-sources ""`: no CLAUDE.md, no auto-memory, and the
 * `--mcp-config` server connected BEFORE the first turn (by default it connects in the background, and
 * a model that starts without its tools answers in text and exits).
 */
export const FORCED_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  MCP_CONNECTION_NONBLOCKING: '0',
};

/** The env overlay for a `claude` child: delete what is not allowlisted, add `extra`, force, strip. */
export function claudeEnvOverlay(extra: Record<string, string | undefined> = {}, base: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const overlay: Record<string, string | undefined> = {};
  for (const name of Object.keys(base)) if (!isAllowedEnvName(name)) overlay[name] = undefined;
  Object.assign(overlay, extra, FORCED_ENV);
  for (const name of STRIPPED_ENV) overlay[name] = undefined;
  return overlay;
}

/**
 * Flags every headless run gets:
 *   --no-session-persistence   nothing goes to the user's session history
 *   --setting-sources ""       none of the user's, project's or local settings (CLAUDE.md, hooks, plugins, allow-lists)
 *   --permission-mode dontAsk  anything not allowed is denied; nothing waits for an answer nobody can give
 *   --strict-mcp-config        only the MCP servers given with --mcp-config
 *   --no-chrome, --disable-slash-commands
 *   --tools ""                 no built-in tool: no shell, no file access, no web
 * Never `--bare` (it ignores a subscription login), never `--dangerously-skip-permissions`.
 */
export const ISOLATION_ARGS: readonly string[] = [
  '--no-session-persistence',
  '--setting-sources',
  '',
  '--permission-mode',
  'dontAsk',
  '--strict-mcp-config',
  '--no-chrome',
  '--disable-slash-commands',
  '--tools',
  '',
];

export function modelArgs(model: string | undefined): string[] {
  if (model === undefined) return [];
  if (!/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/.test(model)) throw new Error(`invalid model name ${JSON.stringify(model.slice(0, 40))}`);
  return ['--model', model];
}

export const AUTH_FIX = 'headless `claude -p` could not authenticate: run `claude` once and log in, or `claude setup-token` and export CLAUDE_CODE_OAUTH_TOKEN, or set ANTHROPIC_API_KEY';

const STRICT_AUTH = [/invalid api key/i, /please run \/login/i, /not (?:logged|signed) in/i, /failed to authenticate/i, /authentication[_ ](?:failed|error)/i, /oauth token (?:has |is |was )?(?:expired|revoked|invalid)/i];
const BROAD_AUTH = [/\b401\b/, /authentication/i, /unauthori[sz]ed/i];

/**
 * Whether text says authentication failed. `errorText: true` only for the CLI's own error output;
 * never for tool results or on-screen text (an app could print "Please run /login").
 */
export function isAuthFailureText(text: string, opts: { errorText?: boolean } = {}): boolean {
  if (STRICT_AUTH.some((p) => p.test(text))) return true;
  return opts.errorText === true && BROAD_AUTH.some((p) => p.test(text));
}

export function tail(text: string, max: number): string {
  const r = redact(text.trim());
  return r.length > max ? r.slice(r.length - max) : r;
}

export function brief(text: string, max: number): string {
  const r = redact(text);
  return r.length > max ? `${r.slice(0, max)}...` : r;
}
