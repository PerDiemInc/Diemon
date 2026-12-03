import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EvidenceRef, RunStore } from '../audit/store.js';
import type { Exec, ExecResult } from '../exec.js';
import { redact, scrub } from '../safety/redact.js';
import {
  COMMAND_TIMEOUT_MS,
  type DeviceTarget,
  type Direction,
  MAX_FILL_BYTES,
  OPEN_TIMEOUT_MS,
  ad,
  agentDevice,
  assertBundleId,
  assertDirection,
  assertTarget,
  assertToken,
} from './commands.js';
import type { Lease } from './simlock.js';
import { renderSnapshotText } from './snapshot.js';
import { type ActionResult, DeviceCommandError, type DeviceLike, type SnapshotFlavour, type SnapshotResult } from './types.js';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const FAILURE_CHARS = 2000;
const MAX_DIFF_LINES = 80;

/** The JSON object on stdout (a banner line may come first). */
export function parseJsonOutput(stdout: string): { value: unknown; text: string } | undefined {
  const trimmed = stdout.trim();
  if (trimmed === '') return undefined;
  const lines = trimmed.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0 && !lines[i]?.trimStart().startsWith('{')) continue;
    const candidate = (i === 0 ? trimmed : lines.slice(i).join('\n')).trim();
    if (!candidate.startsWith('{')) continue;
    try {
      return { value: JSON.parse(candidate), text: candidate };
    } catch {
      // try the next line that starts an object
    }
  }
  return undefined;
}

function envelopeError(json: unknown): { code?: string; message?: string; hint?: string } | undefined {
  if (!isRecord(json) || json.success !== false || !isRecord(json.error)) return undefined;
  const { code, message, hint } = json.error;
  return { ...(typeof code === 'string' ? { code } : {}), ...(typeof message === 'string' ? { message } : {}), ...(typeof hint === 'string' ? { hint } : {}) };
}

/** The message and settle diff a press/fill/scroll/back reported. */
export function actionResultOf(json: unknown): ActionResult {
  const data = isRecord(json) && isRecord(json.data) ? json.data : {};
  const out: ActionResult = {};
  if (typeof data.message === 'string' && data.message !== '') out.message = data.message.slice(0, 300);
  const settle = isRecord(data.settle) ? data.settle : undefined;
  const diff = settle !== undefined && isRecord(settle.diff) ? settle.diff : undefined;
  const lines = diff !== undefined && Array.isArray(diff.lines) ? diff.lines : [];
  const rendered: string[] = [];
  for (const line of lines) {
    if (!isRecord(line) || typeof line.text !== 'string') continue;
    rendered.push(`${line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : '~'} ${line.text}`);
  }
  if (rendered.length > 0) out.diff = rendered.length > MAX_DIFF_LINES ? [...rendered.slice(0, MAX_DIFF_LINES), `... ${rendered.length - MAX_DIFF_LINES} more lines`] : rendered;
  return out;
}

/** The agent-device session of a lease: `diemon-<lease id>`. The orchestrator and the toolkit process both use it. */
export function sessionName(leaseId: string): string {
  return `diemon-${leaseId.replace(/^lse_/, '').replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

/**
 * agent-device behind a validated, shell-free, audited interface. Every call carries
 * `--ios-simulator-device-set <set> --udid <udid> --session <name> --json`. Commands are serial
 * per session: do not call two methods at once.
 */
export class AgentDevice implements DeviceLike {
  private readonly target: DeviceTarget;
  private closed = false;

  constructor(
    lease: Pick<Lease, 'udid' | 'deviceSet'> & { id: string },
    private readonly exec: Exec,
    private readonly store: RunStore,
    opts: { session?: string } = {},
  ) {
    const session = opts.session ?? sessionName(lease.id);
    assertToken(session, 'session');
    assertToken(lease.udid, 'udid');
    this.target = { udid: lease.udid, deviceSet: lease.deviceSet, session };
  }

  private async invoke<T>(
    logical: string[],
    opts: { auditArgs?: string[]; input?: string; secrets?: string[]; timeoutMs?: number },
    onSuccess: (json: unknown, jsonText: string | undefined, r: ExecResult) => { value: T; audit?: Record<string, unknown> },
  ): Promise<T> {
    const inv = agentDevice(logical, this.target);
    const command = logical[0] ?? '?';
    const started = performance.now();
    let r: ExecResult;
    try {
      r = await this.exec(inv.cmd, inv.args, { cwd: inv.cwd, timeoutMs: opts.timeoutMs ?? COMMAND_TIMEOUT_MS, ...(inv.env === undefined ? {} : { env: inv.env }), ...(opts.input === undefined ? {} : { input: opts.input }) });
    } catch (error) {
      r = { code: 1, stdout: '', stderr: error instanceof Error ? error.message : String(error) };
    }
    const durationMs = Math.round(performance.now() - started);
    const parsed = parseJsonOutput(r.stdout);
    const base = { type: 'device', command, args: opts.auditArgs ?? logical.slice(1).filter((a) => a !== '--settle' && a !== '--no-record'), exitCode: r.code, durationMs };
    if (r.code !== 0 || (isRecord(parsed?.value) && parsed.value.success === false)) {
      const env = envelopeError(parsed?.value);
      const parts = [env === undefined ? undefined : `${env.code ?? 'ERROR'}: ${env.message ?? '(no message)'}${env.hint === undefined ? '' : ` (hint: ${env.hint})`}`, r.stderr.trim() || undefined].filter(
        (p): p is string => p !== undefined,
      );
      if (parts.length === 0) parts.push(r.stdout.trim() || 'no output');
      const detail = redact(scrub(parts.join(' | '), opts.secrets ?? [])).slice(0, FAILURE_CHARS);
      const hint = r.code === 127 ? ' (agent-device is not installed: run npm install in the Diemon package)' : '';
      const message = `agent-device ${command} failed (exit ${r.code}): ${detail}${hint}`;
      this.store.audit.append({ ...base, ok: false, error: message });
      throw new DeviceCommandError(message, command, r.code, env?.code);
    }
    const success = onSuccess(parsed?.value, parsed?.text, r);
    this.store.audit.append({ ...base, ok: true, ...success.audit });
    return success.value;
  }

  private act(logical: string[], auditArgs?: string[]): Promise<ActionResult> {
    return this.invoke(logical, auditArgs === undefined ? {} : { auditArgs }, (json) => ({ value: actionResultOf(json) }));
  }

  async snapshot(opts: { full?: boolean } = {}): Promise<SnapshotResult> {
    const flavour: SnapshotFlavour = opts.full === true ? 'full' : 'interactive';
    return this.invoke(ad.snapshot(flavour === 'full'), { auditArgs: [flavour] }, (json, jsonText, r) => {
      if (jsonText === undefined || !isRecord(json)) throw new Error(`snapshot output was not JSON: ${redact(r.stdout.trim()).slice(0, 200)}`);
      const ref = this.store.evidence.put('snapshot', jsonText);
      const rendered = renderSnapshotText(jsonText, flavour);
      return {
        value: { ref, text: rendered.text, flavour, ...(rendered.appBundleId === undefined ? {} : { appBundleId: rendered.appBundleId }) },
        audit: { evidenceId: ref.id, flavour, ...(rendered.appBundleId === undefined ? {} : { appBundleId: rendered.appBundleId }) },
      };
    });
  }

  async screenshot(): Promise<EvidenceRef> {
    const dir = mkdtempSync(join(tmpdir(), 'diemon-shot-'));
    const path = join(dir, 'screen.png');
    try {
      return await this.invoke(ad.screenshot(path), { auditArgs: [] }, () => {
        const bytes = readFileSync(path);
        const ref = this.store.evidence.put('screenshot', bytes);
        return { value: ref, audit: { evidenceId: ref.id, bytes: bytes.length } };
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async press(target: string): Promise<ActionResult> {
    assertTarget(target);
    return this.act(ad.press(target));
  }

  async fill(target: string, text: string): Promise<ActionResult> {
    assertTarget(target);
    if (typeof text !== 'string') throw new Error('text must be a string');
    if (Buffer.byteLength(text) > MAX_FILL_BYTES) throw new Error('text is over the 64 KiB limit');
    if (text === '') return this.invoke(ad.clear(target), { auditArgs: [target, ''] }, (json) => ({ value: actionResultOf(json) }));
    return this.invoke(ad.fill(target), { auditArgs: [target, '[typed text withheld]'], input: text, secrets: [text] }, (json) => {
      const result = actionResultOf(json);
      // the diff can echo what was typed: drop those lines
      if (result.diff !== undefined) result.diff = result.diff.map((l) => (l.includes(text) ? '[line withheld: it shows the typed text; take a snapshot]' : l));
      return { value: result, audit: { chars: [...text].length } };
    });
  }

  async scroll(dir: Direction): Promise<ActionResult> {
    return this.act(ad.scroll(assertDirection(dir)));
  }

  async back(): Promise<ActionResult> {
    return this.act(ad.back());
  }

  async openApp(bundleId: string, opts: { relaunch?: boolean } = {}): Promise<void> {
    assertBundleId(bundleId);
    await this.invoke(ad.open(bundleId, opts.relaunch === true), { timeoutMs: OPEN_TIMEOUT_MS }, () => ({ value: undefined }));
    this.closed = false;
  }

  async openUrl(url: string): Promise<void> {
    if (typeof url !== 'string' || url.startsWith('-') || /[\s\0]/.test(url)) throw new Error('url must not start with "-" or contain whitespace');
    await this.invoke(ad.open(url, false), { timeoutMs: OPEN_TIMEOUT_MS }, () => ({ value: undefined }));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.invoke(ad.close(), {}, () => ({ value: undefined }));
    } catch {
      // already closed, or never opened: nothing to do
    }
  }
}
