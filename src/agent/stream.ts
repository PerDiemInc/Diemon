import { createHash } from 'node:crypto';
import { type Usage, usageFromResult } from './usage.js';
import { StringDecoder } from 'node:string_decoder';
import { redact, redactDeep } from '../safety/redact.js';
import { brief, isAuthFailureText } from './claude.js';

/** A single stdout line longer than this is dropped (counted, not parsed). */
export const MAX_LINE_CHARS = 5 * 1024 * 1024;

export type LineEvent = { kind: 'line'; text: string } | { kind: 'oversized'; chars: number };

/**
 * Splits a byte stream into lines without ever holding more than `MAX_LINE_CHARS` of one line:
 * longer lines are skipped to their newline and reported as `oversized`. Multi-byte characters that
 * arrive split across two chunks are put back together. A last line without a newline is delivered
 * by `end()`.
 */
export class LineSplitter {
  private readonly decoder = new StringDecoder('utf8');
  private parts: string[] = [];
  private length = 0;
  private dropping = false;
  private dropped = 0;

  push(chunk: Buffer | string, emit: (event: LineEvent) => void): void {
    this.consume(typeof chunk === 'string' ? chunk : this.decoder.write(chunk), emit);
  }

  end(emit: (event: LineEvent) => void): void {
    this.consume(this.decoder.end(), emit);
    if (this.dropping || this.length > 0) this.finishLine(emit);
  }

  private consume(text: string, emit: (event: LineEvent) => void): void {
    let from = 0;
    while (from < text.length) {
      const newline = text.indexOf('\n', from);
      const end = newline === -1 ? text.length : newline;
      this.append(text.slice(from, end));
      if (newline === -1) return;
      this.finishLine(emit);
      from = newline + 1;
    }
  }

  private append(piece: string): void {
    if (piece === '') return;
    if (this.dropping) {
      this.dropped += piece.length;
    } else if (this.length + piece.length > MAX_LINE_CHARS) {
      this.dropping = true;
      this.dropped = this.length + piece.length;
      this.parts = [];
      this.length = 0;
    } else {
      this.parts.push(piece);
      this.length += piece.length;
    }
  }

  private finishLine(emit: (event: LineEvent) => void): void {
    if (this.dropping) {
      emit({ kind: 'oversized', chars: this.dropped });
    } else {
      const text = this.parts.join('');
      emit({ kind: 'line', text: text.endsWith('\r') ? text.slice(0, -1) : text });
    }
    this.parts = [];
    this.length = 0;
    this.dropping = false;
    this.dropped = 0;
  }
}

// ---- what the events mean -------------------------------------------------------------------

export type StreamSignal =
  /** More assistant turns than `maxTurns`. */
  | { kind: 'budget'; reason: string }
  /** The same calls with the same results, over and over. */
  | { kind: 'stuck'; reason: string }
  /** The toolkit MCP server was not connected, with all its tools, when the session started. */
  | { kind: 'mcp_failed'; reason: string }
  /** The init event shows more (or different) than the isolation flags allow. Names only. */
  | { kind: 'isolation'; reason: string }
  /** The API keeps answering 401 to the CLI's retries: the subscription login does not work. */
  | { kind: 'auth'; reason: string }
  /** The toolkit's `finish` returned successfully. */
  | { kind: 'finish' }
  /** The final `result` event. */
  | { kind: 'result' };

export type InterpretOptions = {
  maxTurns: number;
  stuckAfterRepeats: number;
  /** The MCP server name the toolkit is registered under; its tools are `mcp__<name>__<tool>`. */
  server: string;
  /** Exactly the tools the session may have: the init event must list all of them and nothing else. */
  expectedTools: readonly string[];
};

/** A repeating pattern of up to this many calls counts as a loop (press, snapshot, press, snapshot ...). */
const MAX_LOOP_PERIOD = 4;
/**
 * The CLI answers a 401 with `api_retry` events (it can refresh an expired token and retry, up to 10
 * times). One or two are not a verdict; this many in a row, with no successful turn between, is.
 */
const AUTH_RETRIES_BEFORE_BLOCKED = 3;
/**
 * A swipe whose result says no screen change was reported is weak evidence of being stuck (a list
 * can scroll without the accessibility tree changing), so a loop made of such calls needs this many
 * times more repeats.
 */
const WEAK_REPEAT_FACTOR = 2;
const NO_SCREEN_CHANGE = /no screen changes reported/i;
/** Where a JSON line that is not a stream event keeps its value in the stream file. */
const MAX_NON_EVENT_CHARS = 100_000;
const MAX_PENDING_CALLS = 500;
const SUMMARY_CHARS = 4000;
const RESULT_TEXT_CHARS = 2000;
const IMAGE_PLACEHOLDER = (chars: number) => `[image data omitted: ${chars} characters]`;
const MAX_DEPTH = 60;

type Call = { name: string; label: string; key: string; summary?: string; swipe: boolean; snapshot: boolean; wait: boolean };

/**
 * Reads the CLI's stream-json events one line at a time and keeps what the runner needs: assistant
 * turns, which tool calls finished with which results, whether `finish` returned, how the
 * session ended, and whether it is going in circles.
 *
 * EVERYTHING IN THE STREAM IS DATA. What the model says and what tools return are only ever
 * compared and counted here; nothing is executed or obeyed. In particular the authentication
 * check looks at the CLI's own error events (an error `result`, an assistant message flagged as an
 * API error) and never at tool results, on-screen text or ordinary model text, which an app under
 * test could fill with "Please run /login".
 */
export class StreamInterpreter {
  turns = 0;
  /** Calls the model made to the toolkit's tools (`tool_use` blocks). */
  toolCalls = 0;
  /** Set when the toolkit's `finish` came back without error. */
  finished?: { summary: string };
  /** The final `result` event. */
  result?: { isError: boolean; text: string; subtype: string | undefined };
  /** What the session cost, from the `result` event (cost, tokens, turns). */
  usage?: Usage;
  /** Why the CLI's own error events say authentication failed. */
  authEvidence?: string;

  private authRetries = 0;
  private initSeen = false;
  private readonly seenMessages = new Set<string>();
  private readonly pending = new Map<string, Call>();
  private readonly history: { key: string; label: string; weak: boolean }[] = [];
  private stopped = false;

  constructor(private readonly opts: InterpretOptions) {}

  /** Interprets one stdout line: `record` is what to append to the stream file (redacted JSON, '' for a blank line). */
  line(text: string): { record: string; signals: StreamSignal[] } {
    if (text.trim() === '') return { record: '', signals: [] };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { record: garbage(text), signals: [] };
    }
    if (!isRecord(parsed) || typeof parsed.type !== 'string') return { record: nonEvent(parsed, text.length), signals: [] };

    const signals: StreamSignal[] = [];
    try {
      this.event(parsed, signals);
    } catch {
      // a shape this code does not expect is not worth ending the session over
    }
    return { record: sanitise(parsed), signals };
  }

  private event(event: Record<string, unknown>, signals: StreamSignal[]): void {
    switch (event.type) {
      case 'system':
        return this.onSystem(event, signals);
      case 'assistant':
        return this.onAssistant(event, signals);
      case 'user':
        return this.onUser(event, signals);
      case 'result':
        return this.onResult(event, signals);
      default:
    }
  }

  private onSystem(event: Record<string, unknown>, signals: StreamSignal[]): void {
    if (event.subtype === 'api_retry') {
      if (event.error_status === 401 || event.error === 'authentication_failed') {
        this.authRetries += 1;
        if (this.authRetries >= AUTH_RETRIES_BEFORE_BLOCKED && !this.stopped && this.finished === undefined) {
          this.stopped = true;
          this.authEvidence ??= `the API answered 401 to ${this.authRetries} retries in a row`;
          signals.push({ kind: 'auth', reason: this.authEvidence });
        }
      }
      return;
    }
    if (event.subtype !== 'init') return;
    this.initSeen = true;
    const breach = this.isolationBreach(event);
    if (breach !== undefined) {
      this.stopped = true;
      signals.push({ kind: 'isolation', reason: `isolation breach: ${breach}` });
      return;
    }
    const notConnected = this.notConnected(event);
    if (notConnected !== undefined) {
      this.stopped = true;
      signals.push({ kind: 'mcp_failed', reason: `MCP server not connected at start: ${notConnected}` });
    }
  }

  /**
   * What the init event shows that must not be there. Names and values of CLI settings only, never
   * anything a tool or the model produced. Fails closed: a field that is missing is a breach.
   */
  private isolationBreach(event: Record<string, unknown>): string | undefined {
    const servers = Array.isArray(event.mcp_servers) ? event.mcp_servers : undefined;
    if (servers === undefined) return 'mcp_servers is missing from the init event';
    const names = servers.map((server) => (isRecord(server) && typeof server.name === 'string' ? server.name : '?'));
    const extra = names.filter((name) => name !== this.opts.server);
    if (extra.length > 0) return `unexpected MCP servers: ${brief(extra.join(', '), 200)}`;

    const tools = Array.isArray(event.tools) ? event.tools : undefined;
    if (tools === undefined) return 'tools is missing from the init event';
    const allowed = new Set(this.opts.expectedTools);
    const unexpected = tools.filter((tool) => typeof tool !== 'string' || !allowed.has(tool)).map((tool) => (typeof tool === 'string' ? tool : '?'));
    if (unexpected.length > 0) return `unexpected tools: ${brief(unexpected.join(', '), 200)}`;

    if (event.permissionMode !== 'dontAsk') return `permissionMode is ${brief(String(event.permissionMode), 40)}, expected dontAsk`;
    return undefined;
  }

  /** The toolkit must be connected, with every tool, before the first turn. */
  private notConnected(event: Record<string, unknown>): string | undefined {
    const servers = (event.mcp_servers as unknown[]).filter(isRecord);
    const qa = servers.find((server) => server.name === this.opts.server);
    if (qa === undefined) return `server "${this.opts.server}" is not in the init event`;
    if (qa.status !== 'connected') return `server "${this.opts.server}" has status ${brief(String(qa.status), 40)}`;
    const have = new Set(event.tools as unknown[]);
    const missing = this.opts.expectedTools.filter((tool) => !have.has(tool));
    if (missing.length > 0) return `${missing.length} of ${this.opts.expectedTools.length} tools are missing (${brief(missing.slice(0, 3).join(', '), 120)}...)`;
    return undefined;
  }

  private onAssistant(event: Record<string, unknown>, signals: StreamSignal[]): void {
    if (!this.initSeen && !this.stopped) {
      // nothing has shown which servers and tools this session has: do not let it carry on
      this.stopped = true;
      signals.push({ kind: 'isolation', reason: 'isolation breach: no init event before the first assistant message' });
    }
    const message = isRecord(event.message) ? event.message : {};
    const id = typeof message.id === 'string' ? message.id : undefined;
    if (id === undefined || !this.seenMessages.has(id)) {
      if (id !== undefined) this.seenMessages.add(id);
      this.turns += 1;
      if (this.turns > this.opts.maxTurns && !this.stopped && this.finished === undefined) {
        this.stopped = true;
        signals.push({ kind: 'budget', reason: `more than maxTurns (${this.opts.maxTurns}) assistant turns` });
      }
    }

    const blocks = Array.isArray(message.content) ? message.content : [];
    const texts: string[] = [];
    if (event.error === undefined) this.authRetries = 0; // a real turn: the login works
    for (const block of blocks) {
      if (!isRecord(block)) continue;
      if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        if (this.pending.size >= MAX_PENDING_CALLS) this.pending.delete(this.pending.keys().next().value as string);
        const input = block.input;
        const summary = this.isFinish(block.name) && isRecord(input) && typeof input.summary === 'string' ? input.summary : undefined;
        const canonical = canonicalJson(input);
        const prefix = `mcp__${this.opts.server}__`;
        if (block.name.startsWith(prefix)) this.toolCalls += 1;
        this.pending.set(block.id, {
          swipe: block.name === `${prefix}swipe` || block.name === `${prefix}scroll`,
          snapshot: block.name === `${prefix}snapshot`,
          wait: block.name === `${prefix}wait`,
          name: block.name,
          label: `${block.name.startsWith(prefix) ? block.name.slice(prefix.length) : block.name} ${brief(canonical.slice(0, 300), 120)}`.trim(),
          key: `${block.name}\u0000${sha(canonical)}`,
          ...(summary === undefined ? {} : { summary }),
        });
      } else if (block.type === 'text' && typeof block.text === 'string') {
        texts.push(block.text);
      }
    }

    // The CLI marks its own API errors (a rejected key, an expired login) on the assistant message.
    const flagged = typeof event.error === 'string' ? event.error : message.isApiErrorMessage === true || event.isApiErrorMessage === true ? 'api_error' : undefined;
    if (flagged !== undefined && this.authEvidence === undefined) {
      const text = `${flagged} ${texts.join(' ')}`;
      if (isAuthFailureText(text, { errorText: true })) this.authEvidence = brief(text, 300);
    }
  }

  private onUser(event: Record<string, unknown>, signals: StreamSignal[]): void {
    const message = isRecord(event.message) ? event.message : {};
    if (!Array.isArray(message.content)) return;
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
      const call = this.pending.get(block.tool_use_id);
      if (call === undefined) continue;
      this.pending.delete(block.tool_use_id);
      const isError = block.is_error === true;

      if (this.isFinish(call.name)) {
        if (!isError && this.finished === undefined) {
          this.finished = { summary: redact((call.summary ?? '').slice(0, SUMMARY_CHARS)) };
          signals.push({ kind: 'finish' });
        }
        continue;
      }
      if (this.finished !== undefined || this.stopped) continue;

      // A UX note is a remark, not an action on the screen: saying the same thing twice ("Already recorded") is not going round in circles, and a
      // session must never be stopped as stuck (a blocked session cannot pass) for what the agent said about the UX. The call budget bounds it.
      if (call.name === `mcp__${this.opts.server}__note_ux`) continue;
      // a `wait` repeated is the agent sitting out a timer (the tool itself caps the total)
      const weak = call.wait || (call.swipe && NO_SCREEN_CHANGE.test(resultText(block.content)));
      this.history.push({ key: `${call.key}\u0001${digest(block.content)}`, label: call.label, weak });
      if (this.history.length > MAX_LOOP_PERIOD * WEAK_REPEAT_FACTOR * Math.max(this.opts.stuckAfterRepeats, 2) + 4) this.history.shift();
      const loop = this.loop();
      if (loop !== undefined) {
        this.stopped = true;
        signals.push({ kind: 'stuck', reason: loop });
      }
    }
  }

  private onResult(event: Record<string, unknown>, signals: StreamSignal[]): void {
    const subtype = typeof event.subtype === 'string' ? event.subtype : undefined;
    const isError = event.is_error === true || (subtype !== undefined && subtype.startsWith('error'));
    const text = typeof event.result === 'string' ? event.result : '';
    this.result = { isError, text: brief(text, RESULT_TEXT_CHARS), subtype };
    const usage = usageFromResult(event);
    if (usage !== undefined) this.usage = usage;
    if (isError && this.authEvidence === undefined && (event.api_error_status === 401 || isAuthFailureText(text, { errorText: true }))) {
      this.authEvidence = brief(text || `api_error_status ${String(event.api_error_status)}`, 300);
    }
    signals.push({ kind: 'result' });
  }

  private isFinish(name: string): boolean {
    return name === `mcp__${this.opts.server}__finish`;
  }

  /**
   * "The same tool call with the same result N times in a row", widened to repeating patterns of up
   * to four calls: press, snapshot, press, snapshot ... is the usual way an agent goes round in
   * circles, and a snapshot never repeats byte for byte (its evidence id changes), so only the
   * pattern shows it. A call that gets a different result, or a different call, breaks the pattern.
   */
  private loop(): string | undefined {
    const h = this.history;
    for (let period = 1; period <= MAX_LOOP_PERIOD; period += 1) {
      // a block that contains a "swipe, nothing changed" call needs more repeats to count
      const weak = h.length >= period && h.slice(h.length - period).some((c) => c.weak);
      const repeats = this.opts.stuckAfterRepeats * (weak ? WEAK_REPEAT_FACTOR : 1);
      const need = period * repeats;
      if (h.length < need) continue;
      let periodic = true;
      for (let i = h.length - need + period; i < h.length; i += 1) {
        if (h[i]?.key !== h[i - period]?.key) {
          periodic = false;
          break;
        }
      }
      if (!periodic) continue;
      return period === 1
        ? `stuck: ${h[h.length - 1]?.label} returned the same result ${repeats} times in a row`
        : `stuck: the same ${period} calls (${h.slice(h.length - period).map((c) => c.label).join(' -> ')}) repeated ${repeats} times with the same results`;
    }
    return undefined;
  }
}

// ---- helpers --------------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** JSON with sorted keys, so `{a, b}` and `{b, a}` are the same call. */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > MAX_DEPTH) return '"[too deep]"';
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v, depth + 1)).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k], depth + 1)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const sha = (text: string) => createHash('sha1').update(text).digest('hex');

/**
 * What a tool result "is", for comparing two of them: its text with evidence ids (`ev_12`)
 * normalised, because a snapshot of an unchanged screen is a new evidence every time, plus a hash
 * of each image.
 */
function digest(content: unknown): string {
  const parts: string[] = [];
  if (typeof content === 'string') {
    parts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      else if (block.type === 'image') parts.push(`\u0000image:${sha(imageData(block) ?? '')}`);
    }
  }
  return sha(parts.join('\n').replace(/\bev_\d+\b/g, 'ev_#'));
}

/** The text blocks of a tool result, joined. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => (isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : '')).join('\n');
}

function imageData(block: Record<string, unknown>): string | undefined {
  if (typeof block.data === 'string') return block.data;
  return isRecord(block.source) && typeof block.source.data === 'string' ? block.source.data : undefined;
}

/** A line that is not a stream event, kept in the stream file as a valid JSON line. */
function garbage(text: string): string {
  return JSON.stringify({ type: 'diemon_non_json_line', chars: text.length, text: brief(text, 2000) });
}

/**
 * Valid JSON that is not a stream event (an array, a number, an object with no string `type`). Its
 * value goes through `redactDeep` as a value, never `redact` as text: redacting serialized JSON can
 * produce invalid JSON and misses escaped text. Too large a value is left out, with its size.
 */
function nonEvent(value: unknown, chars: number): string {
  try {
    const kept = chars <= MAX_NON_EVENT_CHARS ? { value: redactDeep(withoutImages(value, 0)) } : { valueOmitted: `${chars} characters` };
    return JSON.stringify({ type: 'diemon_non_event_json_line', chars, ...kept });
  } catch (error) {
    return JSON.stringify({ type: 'diemon_unrecordable_line', reason: error instanceof Error ? error.message : String(error) });
  }
}

/** The event as it goes in the stream file: image payloads left out, everything else redacted. */
function sanitise(event: Record<string, unknown>): string {
  try {
    return JSON.stringify(redactDeep(withoutImages(event, 0)));
  } catch (error) {
    return JSON.stringify({ type: 'diemon_unrecordable_line', reason: error instanceof Error ? error.message : String(error) });
  }
}

function withoutImages(value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) return '[too deep]';
  if (Array.isArray(value)) return value.map((v) => withoutImages(v, depth + 1));
  if (!isRecord(value)) return value;
  if (value.type === 'image') {
    const copy: Record<string, unknown> = { ...value };
    if (typeof copy.data === 'string') copy.data = IMAGE_PLACEHOLDER(copy.data.length);
    if (isRecord(copy.source)) {
      const source: Record<string, unknown> = { ...copy.source };
      if (typeof source.data === 'string') source.data = IMAGE_PLACEHOLDER(source.data.length);
      copy.source = source;
    }
    return copy;
  }
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) out[key] = withoutImages(inner, depth + 1);
  return out;
}

/** A marker for a line that was too long to read. */
export function oversizedRecord(chars: number): string {
  return JSON.stringify({ type: 'diemon_oversized_line', chars, limit: MAX_LINE_CHARS, note: 'dropped unread' });
}
