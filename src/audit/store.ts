import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { redact, redactDeep } from '../safety/redact.js';

/**
 * A run directory's evidence and audit log. Both the orchestrator and the toolkit process (the
 * MCP server the agent talks to) write here, one after the other: ids are allocated by creating
 * the evidence file exclusively, so two writers can never take the same id.
 *
 *   runs/<id>/audit.jsonl            one JSON event per line (redacted)
 *   runs/<id>/evidence-index.jsonl   one line per stored evidence
 *   runs/<id>/snapshots/ev_N.json    accessibility snapshots (redacted)
 *   runs/<id>/screenshots/ev_N.png   screenshots
 *   runs/<id>/logs/ev_N.txt          log slices, device logs, command output (redacted)
 */

export type EvidenceKind = 'snapshot' | 'screenshot' | 'log' | 'device_log' | 'command_output';

export type EvidenceRef = {
  id: string;
  kind: EvidenceKind;
  /** Relative to the run directory, with `/`. */
  path: string;
  takenAt: string;
  journeyId?: string;
};

const DIR: Record<EvidenceKind, string> = { snapshot: 'snapshots', screenshot: 'screenshots', log: 'logs', device_log: 'logs', command_output: 'logs' };
const EXT: Record<EvidenceKind, string> = { snapshot: 'json', screenshot: 'png', log: 'txt', device_log: 'txt', command_output: 'txt' };

export const AUDIT_FILE = 'audit.jsonl';
export const EVIDENCE_INDEX = 'evidence-index.jsonl';

export class RunStore {
  readonly evidence: EvidenceStore;
  readonly audit: AuditLog;

  constructor(
    readonly dir: string,
    opts: { journeyId?: string; now?: () => Date } = {},
  ) {
    mkdirSync(dir, { recursive: true });
    const now = opts.now ?? (() => new Date());
    this.evidence = new EvidenceStore(dir, now, opts.journeyId);
    this.audit = new AuditLog(join(dir, AUDIT_FILE), now, opts.journeyId);
  }
}

export class AuditLog {
  constructor(
    private readonly file: string,
    private readonly now: () => Date,
    private readonly journeyId?: string,
  ) {}

  append(event: { type: string } & Record<string, unknown>): void {
    let line: string;
    try {
      line = JSON.stringify(redactDeep({ ts: this.now().toISOString(), ...(this.journeyId === undefined ? {} : { journey: this.journeyId }), ...event }));
    } catch (error) {
      line = JSON.stringify({ ts: this.now().toISOString(), type: 'audit_error', reason: String(error).slice(0, 200) });
    }
    appendFileSync(this.file, `${line}\n`);
  }
}

export class EvidenceStore {
  constructor(
    private readonly dir: string,
    private readonly now: () => Date,
    private readonly journeyId?: string,
  ) {}

  private index(): EvidenceRef[] {
    const file = join(this.dir, EVIDENCE_INDEX);
    if (!existsSync(file)) return [];
    const refs: EvidenceRef[] = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.trim() === '') continue;
      try {
        refs.push(JSON.parse(line) as EvidenceRef);
      } catch {
        // a torn line is skipped
      }
    }
    return refs;
  }

  /** Stores evidence; text is redacted on write (screenshots are stored as they are). */
  put(kind: EvidenceKind, content: string | Uint8Array): EvidenceRef {
    const sub = DIR[kind];
    mkdirSync(join(this.dir, sub), { recursive: true });
    const data = typeof content === 'string' ? redact(content) : content;
    let n = this.index().reduce((max, r) => Math.max(max, Number(/^ev_(\d+)$/.exec(r.id)?.[1] ?? 0)), 0) + 1;
    for (;;) {
      const id = `ev_${n}`;
      const path = `${sub}/${id}.${EXT[kind]}`;
      let fd: number;
      try {
        fd = openSync(join(this.dir, path), 'wx');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          n += 1;
          continue;
        }
        throw error;
      }
      try {
        if (typeof data === 'string') writeSync(fd, data);
        else writeSync(fd, data);
      } finally {
        closeSync(fd);
      }
      const ref: EvidenceRef = { id, kind, path, takenAt: this.now().toISOString(), ...(this.journeyId === undefined ? {} : { journeyId: this.journeyId }) };
      appendFileSync(join(this.dir, EVIDENCE_INDEX), `${JSON.stringify(ref)}\n`);
      return ref;
    }
  }

  ref(id: string): EvidenceRef | undefined {
    return this.index().find((r) => r.id === id);
  }

  has(id: string): boolean {
    return this.ref(id) !== undefined;
  }

  all(): EvidenceRef[] {
    return this.index();
  }

  readText(id: string): string {
    const ref = this.ref(id);
    if (ref === undefined) throw new Error(`unknown evidence ${id}`);
    return readFileSync(join(this.dir, ref.path), 'utf8');
  }

  readBytes(id: string): Buffer {
    const ref = this.ref(id);
    if (ref === undefined) throw new Error(`unknown evidence ${id}`);
    return readFileSync(join(this.dir, ref.path));
  }
}
