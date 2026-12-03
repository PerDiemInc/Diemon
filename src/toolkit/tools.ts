import { z } from 'zod';
import type { RunStore } from '../audit/store.js';
import { evaluateElement } from '../checks/element.js';
import { type LogMarks, evaluateLog, readLogSince } from '../checks/log.js';
import { compileTextPattern } from '../checks/pattern.js';
import { brief } from '../checks/types.js';
import { type ParsedSnapshot, type SnapshotNode, findBlockingAlert, parseSnapshot } from '../device/snapshot.js';
import type { ActionResult, DeviceLike, SnapshotResult } from '../device/types.js';
import { type Check, type Journey, checkKind } from '../journey/schema.js';
import { RefLabels, neverPressDenial } from '../safety/neverPress.js';
import { redact, registerSecret, scrub } from '../safety/redact.js';
import { alternativesFor, parseAlternative } from '../replay/selector.js';
import { type Finding, type RecordedAction, type RecordedCheck, type ToolkitState, type UxNote, emptyState } from './state.js';

export const TOOL_NAMES = [
  'snapshot',
  'screenshot',
  'press',
  'type',
  'scroll',
  'swipe',
  'back',
  'wait',
  'relaunch_app',
  'open_deep_link',
  'check',
  'note_finding',
  'note_ux',
  'finish',
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export const MAX_CHECKS_PER_ID = 3;
export const MAX_FINDINGS = 20;
export const MAX_UX_NOTES = 10;
export const MAX_AUTO_SCREENSHOTS = 10;
export const MAX_WAIT_SECONDS_TOTAL = 120;
export const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MIN_TRACKED_TYPED_CHARS = 3;
/** One line of a settle diff: `+ @e1~s66 [button] "Next" id=next`. */
const DIFF_LINE = /@([A-Za-z0-9~_-]+)\s+\[([^\]]*)\](?:\s+"((?:[^"\\]|\\.)*)")?(?:.*?\bid=(\S+))?/;
/** Whitespace, backslash, controls and invisible or bidi formatting characters: never in a URL the agent opens. */
const UNSAFE_URL_CHARS = new RegExp('[\\s\\\\\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2066-\\u2069]');

export type ToolResult = { text: string; isError?: boolean; image?: { data: string; mimeType: string } };

export type ToolDef = {
  readonly name: ToolName;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  readonly jsonSchema: Record<string, unknown>;
  readonly handler: (args: never) => Promise<ToolResult>;
};

export type ToolkitDeps = {
  device: DeviceLike;
  store: RunStore;
  journey: Journey;
  bundleId: string;
  neverPress: readonly string[];
  /** The app's own URL schemes; open_deep_link opens nothing else. */
  urlSchemes: readonly string[];
  logMarks: LogMarks;
  maxCalls: number;
  /** Called after every call with the current state (the MCP process writes it to disk). */
  saveState?: (state: ToolkitState) => void;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Continue from this state (a replay handed over to the agent): its checks, actions and call count carry on. */
  initialState?: ToolkitState;
  /** Text already typed this journey (by the replay), for the typed-echo guard. */
  initialTyped?: readonly string[];
};

export type Toolkit = {
  readonly tools: readonly ToolDef[];
  call(name: string, args: unknown): Promise<ToolResult>;
  state(): ToolkitState;
  /**
   * Evaluates a check against the app right now WITHOUT recording anything (no result, no budget used). Used by
   * the replay to see whether the recorded moment has been reached before it calls `check`. Not a tool.
   */
  preview(checkId: string): Promise<{ passed: boolean; detail: string }>;
  /** The nodes of the latest `snapshot` call (with refs), for the replay to find its targets. */
  latestNodes(): SnapshotNode[];
  /** Text typed this journey (for handing over to the agent's toolkit). */
  typedTexts(): string[];
};

/** The agent asked for something the toolkit will not do (policy, input, budget). Audited as a refusal. */
class Refusal extends Error {}

const target = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((t) => !t.includes('\0') && !t.startsWith('-'), { message: 'must not start with "-" or contain NUL' });
const direction = z.enum(['up', 'down', 'left', 'right']);

function defineTool<S extends z.ZodType>(name: ToolName, description: string, inputSchema: S, handler: (args: z.infer<S>) => Promise<ToolResult>): ToolDef {
  const { $schema: _dropped, ...jsonSchema } = z.toJSONSchema(inputSchema, { io: 'input' }) as Record<string, unknown>;
  return { name, description, inputSchema, jsonSchema, handler: handler as ToolDef['handler'] };
}

function screenChanges(result: ActionResult): string {
  if (result.diff === undefined || result.diff.length === 0) return '(no screen changes reported; take a snapshot to see the screen)';
  return ['Screen changes:', ...result.diff.map((l) => redact(l))].join('\n');
}

const actionText = (done: string, r: ActionResult): string => `${redact(r.message === undefined || r.message === '' ? done : r.message)}\n${screenChanges(r)}`;

/**
 * The toolkit: the ONLY way the agent touches the app. No shell, no files, nothing but `deps`.
 *
 * EVIDENCE INTEGRITY. `check(id)` makes the toolkit capture its own evidence (a full snapshot for an
 * element check, the journey's log slice for a log check, a screenshot for a judged one) and evaluate
 * it with code. The agent supplies neither evidence nor result.
 *
 * GUARDS on `check`: the foreground app must be the app under test (a snapshot of the home screen
 * would pass every `absent` check); no system alert may be on screen; an element check whose text an
 * agent-typed string would satisfy is refused (the app may echo what was typed).
 *
 * SAFETY: `press` refuses labels on the neverPress list; `open_deep_link` opens only the app's own
 * schemes; typed text is never echoed or logged.
 */
export function createToolkit(deps: ToolkitDeps): Toolkit {
  const { device, store, journey, bundleId } = deps;
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const checksById = new Map<string, Check>(journey.checks.map((c) => [c.id, c]));
  const schemes = new Set(deps.urlSchemes.map((s) => s.toLowerCase()));
  const refs = new RefLabels();
  const typed = new Set<string>(deps.initialTyped ?? []);
  const state: ToolkitState = deps.initialState === undefined ? emptyState(journey.id) : { ...structuredClone(deps.initialState), finished: null };
  state.actions ??= [];
  state.errors ??= 0;
  /** What each ref of the latest snapshot (and of later settle diffs) is, to name it by selector in a recorded action. */
  const refNodes = new Map<string, Pick<SnapshotNode, 'label' | 'identifier' | 'kind' | 'type'>>();
  let lastNodes: SnapshotNode[] = [];
  let waited = 0;
  let busy = false;

  const audit = (event: { type: string } & Record<string, unknown>): void => store.audit.append(event);

  function rememberNodes(evidenceId: string): void {
    refNodes.clear();
    try {
      lastNodes = parseSnapshot(store.evidence.readText(evidenceId)).nodes;
    } catch {
      lastNodes = [];
    }
    for (const n of lastNodes) if (n.ref !== undefined) refNodes.set(n.ref.replace(/^@/, ''), n);
  }

  /** Refs a settle diff reported (`+ @e1~s66 [button] "Next" id=next`). */
  function rememberDiff(lines: readonly string[] | undefined): void {
    for (const line of lines ?? []) {
      const m = DIFF_LINE.exec(line);
      if (m === null || !line.trimStart().startsWith('+')) continue;
      const label = m[3]?.replace(/\\(.)/g, '$1');
      refNodes.set(m[1] as string, { kind: m[2] as string, ...(label === undefined ? {} : { label }), ...(m[4] === undefined ? {} : { identifier: m[4] }) });
    }
  }

  /** The selector alternatives of a press/type target, or why it cannot go into a script. */
  function nameTarget(target: string): Pick<RecordedAction, 'storable' | 'why' | 'target'> {
    let alts: string[];
    if (target.startsWith('@')) {
      const key = target.slice(1).trim();
      const node = refNodes.get(key) ?? refNodes.get(key.split('~')[0] as string);
      if (node === undefined) return { storable: false, why: 'pressed a ref that no snapshot named' };
      alts = alternativesFor(node);
      if (alts.length === 0) return { storable: false, why: 'the element has neither label nor identifier' };
    } else {
      if (parseAlternative(target) === undefined) return { storable: false, why: 'a selector the replay cannot verify' };
      alts = [target];
    }
    const safe = alts.filter((a) => redact(a) === a);
    if (safe.length === 0) return { storable: false, why: 'the element is named by text that redaction rewrites' };
    return { storable: true, target: safe };
  }

  /** Where `text` sits in the journey's intent (typed text is only ever stored as such a span). */
  function intentSpan(text: string): Pick<RecordedAction, 'storable' | 'why' | 'intentSpan'> {
    if (text === '') return { storable: true, intentSpan: { start: 0, length: 0 } };
    const start = journey.intent.indexOf(text);
    if (start < 0) return { storable: false, why: 'typed text that is not in the journey intent' };
    return { storable: true, intentSpan: { start, length: text.length } };
  }

  /** The action a served call becomes in a replay script (computed BEFORE the call: refs belong to the screen it acted on). */
  function actionFor(name: string, args: Record<string, unknown>): RecordedAction | undefined {
    switch (name) {
      case 'press':
        return { tool: 'press', ...nameTarget(String(args.target)) };
      case 'type': {
        const t = nameTarget(String(args.target));
        const span = intentSpan(String(args.text));
        const storable = t.storable && span.storable;
        return { tool: 'type', storable, ...(storable ? {} : { why: t.why ?? span.why }), ...(t.target === undefined ? {} : { target: t.target }), ...(span.intentSpan === undefined ? {} : { intentSpan: span.intentSpan }) };
      }
      case 'scroll':
      case 'swipe':
        return { tool: name, storable: true, direction: args.direction as RecordedAction['direction'] };
      case 'back':
      case 'relaunch_app':
        return { tool: name, storable: true };
      case 'wait':
        return { tool: 'wait', storable: true, seconds: Number(args.seconds) };
      case 'open_deep_link': {
        const url = String(args.url);
        return redact(url) === url ? { tool: 'open_deep_link', storable: true, url } : { tool: 'open_deep_link', storable: false, why: 'a link that redaction rewrites' };
      }
      case 'check':
        return { tool: 'check', storable: true, checkId: String(args.id) };
      default:
        return undefined;
    }
  }

  // ---- observation ---------------------------------------------------------------------------

  const snapshot = defineTool(
    'snapshot',
    'Take a snapshot of the screen: one line per element, like `@e8 [button] "General"`. Use the @refs (or a selector such as label="General") with press and type. Its evidence id (ev_N) is in the first line. Refs belong to the latest snapshot.',
    z.strictObject({}),
    async () => {
      const snap = await device.snapshot();
      refs.setSnapshot(snap.text);
      rememberNodes(snap.ref.id);
      return { text: `Snapshot ${snap.ref.id}\n${redact(snap.text)}` };
    },
  );

  const screenshot = defineTool('screenshot', 'Take a screenshot (stored as evidence; the image is attached).', z.strictObject({}), async () => {
    const ref = await device.screenshot();
    let image: ToolResult['image'];
    try {
      const bytes = store.evidence.readBytes(ref.id);
      if (bytes.length <= MAX_IMAGE_BYTES) image = { data: bytes.toString('base64'), mimeType: 'image/png' };
    } catch {
      // the stored evidence is what counts; the attachment is a convenience
    }
    return { text: `Screenshot stored as ${ref.id}.`, ...(image === undefined ? {} : { image }) };
  });

  // ---- actions -------------------------------------------------------------------------------

  const press = defineTool(
    'press',
    'Tap an element: an @ref from the latest snapshot (`@e8`) or a selector (`label="General"`). Reports what changed on screen.',
    z.strictObject({ target }),
    async (args) => {
      const denial = neverPressDenial(args.target, deps.neverPress, refs);
      if (denial !== undefined) {
        audit({ type: 'never_press_refused', target: args.target });
        throw new Refusal(denial);
      }
      const r = await device.press(args.target);
      refs.addLines(r.diff);
      rememberDiff(r.diff);
      return { text: actionText(`Pressed ${args.target}.`, r) };
    },
  );

  const typeTool = defineTool(
    'type',
    'Type text into a field (an @ref or selector), replacing what is there; empty text clears it. The reply never repeats what you typed.',
    z.strictObject({ target, text: z.string().max(2000) }),
    async (args) => {
      if (args.text.length >= 6) registerSecret(args.text);
      const r = await device.fill(args.target, args.text);
      refs.addLines(r.diff);
      rememberDiff(r.diff);
      for (const t of [args.text, args.text.trim()]) if (t.length >= MIN_TRACKED_TYPED_CHARS) typed.add(t);
      const said = args.text === '' ? `Cleared ${args.target}.` : `Typed ${[...args.text].length} characters into ${args.target}.`;
      return { text: `${said}\n${scrub(screenChanges(r), [args.text])}` };
    },
  );

  const scroll = defineTool('scroll', 'Scroll the content: `down` reveals what is further down, `up` what is above.', z.strictObject({ direction }), async (args) => {
    const r = await device.scroll(args.direction);
    refs.addLines(r.diff);
      rememberDiff(r.diff);
    return { text: actionText(`Scrolled ${args.direction}.`, r) };
  });

  const swipe = defineTool('swipe', 'Swipe the screen in a direction (same as scroll; `up` at the top of a list pulls to refresh).', z.strictObject({ direction }), async (args) => {
    const r = await device.scroll(args.direction);
    refs.addLines(r.diff);
      rememberDiff(r.diff);
    return { text: actionText(`Swiped ${args.direction}.`, r) };
  });

  const back = defineTool('back', 'Go back (the navigation back action).', z.strictObject({}), async () => {
    const r = await device.back();
    refs.addLines(r.diff);
      rememberDiff(r.diff);
    return { text: actionText('Went back.', r) };
  });

  const wait = defineTool('wait', `Wait 1 to 30 seconds without touching the app (at most ${MAX_WAIT_SECONDS_TOTAL} s per journey).`, z.strictObject({ seconds: z.number().int().min(1).max(30) }), async (args) => {
    if (waited + args.seconds > MAX_WAIT_SECONDS_TOTAL) throw new Refusal(`wait is limited to ${MAX_WAIT_SECONDS_TOTAL} s per journey (${waited} s used)`);
    await sleep(args.seconds * 1000);
    waited += args.seconds;
    return { text: `Waited ${args.seconds} s. Take a snapshot to see the screen.` };
  });

  const relaunch = defineTool('relaunch_app', 'Kill and restart the app under test, to start again from its first screen.', z.strictObject({}), async () => {
    await device.openApp(bundleId, { relaunch: true });
    return { text: `Relaunched ${bundleId}. Take a snapshot to see the screen.` };
  });

  const openDeepLink = defineTool(
    'open_deep_link',
    `Open a deep link into the app. Only the app's own URL schemes are opened (${schemes.size === 0 ? 'none are configured, so every link is refused' : [...schemes].map((s) => `${s}:`).join(', ')}); web links and everything else are refused.`,
    z.strictObject({ url: z.string().min(1).max(2000) }),
    async (args) => {
      if (UNSAFE_URL_CHARS.test(args.url)) throw new Refusal('refusing the URL: it contains whitespace, a backslash or an invisible character');
      const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(args.url)?.[1]?.toLowerCase();
      if (scheme === undefined) throw new Refusal('refusing the URL: it has no scheme');
      if (!schemes.has(scheme)) throw new Refusal(`refusing the URL: "${scheme}:" is not one of the app's own schemes (${schemes.size === 0 ? 'none configured' : [...schemes].join(', ')})`);
      let parsed: URL;
      try {
        parsed = new URL(args.url);
      } catch {
        throw new Refusal('refusing the URL: it does not parse');
      }
      if (parsed.username !== '' || parsed.password !== '') throw new Refusal('refusing the URL: it carries credentials');
      await device.openUrl(parsed.href);
      return { text: `Opened ${redact(parsed.href)}. Take a snapshot to see the screen.` };
    },
  );

  // ---- checks --------------------------------------------------------------------------------

  const recorded = (id: string): number => state.checks.filter((c) => c.id === id).length;

  function requireForeground(snap: { appBundleId?: string | undefined; ref: { id: string } }, checkId: string): void {
    if (snap.appBundleId === bundleId) return;
    const shown = snap.appBundleId === undefined ? 'unknown' : brief(redact(snap.appBundleId), 100);
    audit({ type: 'foreground_mismatch', checkId, foreground: shown, expected: bundleId, evidenceId: snap.ref.id });
    throw new Refusal(`the app in front is ${shown}, not ${bundleId}. Nothing was recorded: bring the app to the front (relaunch_app if it is not running) and check again.`);
  }

  function requireNoAlert(parsed: ParsedSnapshot, evidenceId: string, checkId: string): void {
    const alert = findBlockingAlert(parsed.nodes);
    if (alert === undefined) return;
    const what = alert.label ?? alert.identifier;
    audit({ type: 'alert_on_screen', checkId, evidenceId, ...(what === undefined ? {} : { alert: brief(redact(what), 120) }) });
    throw new Refusal(`a system alert is on screen${what === undefined ? '' : ` (${JSON.stringify(brief(redact(what), 120))})`}. Nothing was recorded: dismiss it, then check again.`);
  }

  /** The app may show typed text back, so a check that typed text would satisfy is refused. */
  function refuseTypedEcho(check: Check): void {
    if (!('element' in check.expect) || typed.size === 0 || check.expect.state !== 'present') return;
    const m = check.expect.element;
    const exact = [m.text, m.label].some((t) => t !== undefined && typed.has(t));
    let pattern = false;
    if (m.labelPattern !== undefined) {
      const c = compileTextPattern(m.labelPattern);
      pattern = !c.ok || [...typed].some((t) => c.regex.test(t));
    }
    if (exact || pattern) throw new Refusal(`refusing check ${check.id}: its expected text ${exact ? 'equals' : 'matches'} text you typed this journey, so typing could satisfy it. Nothing was recorded.`);
  }

  async function autoScreenshot(checkId: string, reason: string): Promise<string | undefined> {
    if (state.screenshots.length >= MAX_AUTO_SCREENSHOTS || state.screenshots.some((s) => s.checkId === checkId)) return undefined;
    try {
      const shot = await device.screenshot();
      state.screenshots.push({ evidenceId: shot.id, checkId, reason });
      return shot.id;
    } catch (error) {
      audit({ type: 'auto_screenshot_failed', checkId, error: brief(String(error), 200) });
      return undefined;
    }
  }

  const checkTool = defineTool(
    'check',
    `Ask Diemon to evaluate one of the journey's checks against the app RIGHT NOW. Give only the check id: Diemon captures the evidence itself and evaluates it. The reply shows what it found (at most ${MAX_CHECKS_PER_ID} checks per id). Element checks take a full snapshot, which numbers @refs differently: take a snapshot before pressing by @ref again.`,
    z.strictObject({ id: z.string().min(1).max(100) }),
    async (args) => {
      const check = checksById.get(args.id);
      if (check === undefined) throw new Refusal(`unknown check id ${JSON.stringify(brief(args.id, 60))}. This journey's check ids: ${[...checksById.keys()].join(', ')}`);
      const kind = checkKind(check);
      if (kind === 'command') throw new Refusal(`check ${check.id} is a command check: Diemon runs it on the host after you finish. You do not need to check it.`);
      const n = recorded(check.id);
      if (n >= MAX_CHECKS_PER_ID) throw new Refusal(`check ${check.id} already has ${MAX_CHECKS_PER_ID} results, the most allowed. Move on or call finish.`);
      const at = now().toISOString();
      const budget = `Results recorded for this check: ${n + 1} of ${MAX_CHECKS_PER_ID}.`;

      if (kind === 'judged') {
        const front = await device.snapshot();
        refs.setSnapshot(front.text);
        requireForeground(front, check.id);
        const shot = await device.screenshot();
        state.checks.push({ id: check.id, kind, evidenceIds: [shot.id], passed: null, detail: 'pending review of the screenshot', at });
        return { text: `check ${check.id}: PENDING REVIEW. It is about how the screen looks, so it is reviewed separately from screenshot ${shot.id}. ${budget}` };
      }

      if (kind === 'log' && 'log' in check.expect) {
        const log = check.expect.log;
        const mark = deps.logMarks[log.source];
        if (mark === undefined) throw new Refusal(`check ${check.id} reads log "${log.source}", which is not configured`);
        const slice = readLogSince(mark);
        const ref = store.evidence.put('log', slice.text);
        const outcome = evaluateLog(log, store.evidence.readText(ref.id));
        state.checks.push({ id: check.id, kind, evidenceIds: [ref.id], passed: outcome.passed, detail: outcome.detail, at });
        return { text: `check ${check.id}: ${outcome.passed ? 'PASS' : 'FAIL'}\n${redact(outcome.detail)}${slice.note === undefined ? '' : ` (${slice.note})`}\nEvidence: ${ref.id}. ${budget}` };
      }

      // element
      if (!('element' in check.expect)) throw new Refusal(`check ${check.id} cannot be evaluated here`);
      refuseTypedEcho(check);
      const snap: SnapshotResult = await device.snapshot({ full: true });
      const text = store.evidence.readText(snap.ref.id);
      let parsed: ParsedSnapshot | undefined;
      try {
        parsed = parseSnapshot(text);
      } catch {
        parsed = undefined;
      }
      if (parsed !== undefined) requireNoAlert(parsed, snap.ref.id, check.id);
      requireForeground(snap, check.id);
      const outcome = evaluateElement(check.expect, text);
      state.checks.push({ id: check.id, kind, evidenceIds: [snap.ref.id], passed: outcome.passed, detail: outcome.detail, at });
      let picture = '';
      if (check.required && !outcome.passed) {
        const id = await autoScreenshot(check.id, 'required check failed');
        if (id !== undefined) picture = `\nA screenshot was stored as ${id} for the report.`;
      }
      return { text: `check ${check.id}: ${outcome.passed ? 'PASS' : 'FAIL'}\n${redact(outcome.detail)}\nEvidence: ${snap.ref.id}. ${budget} This was a full snapshot: take a snapshot before you press by @ref again.${picture}` };
    },
  );

  // ---- notes ---------------------------------------------------------------------------------

  const evidenceIds = z.array(z.string().min(1).max(100)).max(20);

  const noteFinding = defineTool(
    'note_finding',
    'Report a defect you saw (an error, a wrong value, a dead control, a crash), citing evidence ids (ev_N). It is an observation for triage; it does not change the result.',
    z.strictObject({ title: z.string().trim().min(1).max(200), detail: z.string().trim().min(1).max(4000), evidenceIds }),
    async (args) => {
      const unknown = args.evidenceIds.filter((id) => !store.evidence.has(id));
      if (unknown.length > 0) throw new Refusal(`unknown evidence ids: ${unknown.join(', ')}`);
      if (state.findings.length >= MAX_FINDINGS) throw new Refusal(`at most ${MAX_FINDINGS} findings per journey`);
      const ids = [...new Set(args.evidenceIds)];
      if (!ids.some((id) => store.evidence.ref(id)?.kind === 'screenshot')) {
        try {
          const shot = await device.screenshot();
          ids.push(shot.id);
        } catch {
          // a finding without a picture is still a finding
        }
      }
      const finding: Finding = { title: redact(args.title), detail: redact(args.detail), evidenceIds: ids };
      state.findings.push(finding);
      return { text: `Finding ${state.findings.length} recorded as an observation.` };
    },
  );

  const noteUx = defineTool(
    'note_ux',
    `Record what a user would find confusing, hard to read or tap, without feedback, or clearly good, on the screen you see (cite snapshot or screenshot ids). An opinion: it never changes the result. At most ${MAX_UX_NOTES}.`,
    z.strictObject({ screen: z.string().trim().min(1).max(80), sentiment: z.enum(['problem', 'good']), observation: z.string().trim().min(1).max(600), evidenceIds }),
    async (args) => {
      const unknown = args.evidenceIds.filter((id) => !store.evidence.has(id));
      if (unknown.length > 0) throw new Refusal(`unknown evidence ids: ${unknown.join(', ')}`);
      if (state.uxNotes.length >= MAX_UX_NOTES) throw new Refusal(`at most ${MAX_UX_NOTES} UX notes per journey`);
      const note: UxNote = { screen: redact(args.screen), sentiment: args.sentiment, observation: redact(args.observation), evidenceIds: [...new Set(args.evidenceIds)] };
      state.uxNotes.push(note);
      return { text: `UX note ${state.uxNotes.length} recorded.` };
    },
  );

  const finish = defineTool(
    'finish',
    'End the journey with a short factual summary of what you did and saw. Call it once. It does not decide the result.',
    z.strictObject({ summary: z.string().trim().min(1).max(4000) }),
    async (args) => {
      if (state.finished !== null) throw new Refusal('finish was already called');
      state.finished = { summary: redact(args.summary) };
      return { text: 'Journey finished. Stop now.' };
    },
  );

  async function preview(id: string): Promise<{ passed: boolean; detail: string }> {
    const check = checksById.get(id);
    if (check === undefined) return { passed: false, detail: `unknown check ${id}` };
    try {
      const kind = checkKind(check);
      if (kind === 'command') return { passed: false, detail: 'a command check runs on the host after the session' };
      if (kind === 'judged') {
        const front = await device.snapshot();
        refs.setSnapshot(front.text);
        requireForeground(front, check.id);
        return { passed: true, detail: 'the app is in front (the screenshot is reviewed later)' };
      }
      if (kind === 'log' && 'log' in check.expect) {
        const mark = deps.logMarks[check.expect.log.source];
        if (mark === undefined) return { passed: false, detail: `log ${check.expect.log.source} is not configured` };
        return evaluateLog(check.expect.log, readLogSince(mark).text);
      }
      if (!('element' in check.expect)) return { passed: false, detail: 'cannot be evaluated here' };
      refuseTypedEcho(check);
      const snap = await device.snapshot({ full: true });
      const text = store.evidence.readText(snap.ref.id);
      try {
        requireNoAlert(parseSnapshot(text), snap.ref.id, check.id);
      } catch (error) {
        if (error instanceof Refusal) throw error;
      }
      requireForeground(snap, check.id);
      return evaluateElement(check.expect, text);
    } catch (error) {
      return { passed: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  const tools: ToolDef[] = [snapshot, screenshot, press, typeTool, scroll, swipe, back, wait, relaunch, openDeepLink, checkTool, noteFinding, noteUx, finish];
  const byName = new Map<string, ToolDef>(tools.map((t) => [t.name, t]));

  const save = (): void => {
    try {
      deps.saveState?.(state);
    } catch (error) {
      process.stderr.write(`diemon toolkit: could not save state: ${String(error)}\n`);
    }
  };

  async function call(name: string, raw: unknown): Promise<ToolResult> {
    state.callCount += 1;
    const callNo = state.callCount;
    const started = performance.now();
    const auditArgs = name === 'type' && typeof raw === 'object' && raw !== null ? { ...(raw as Record<string, unknown>), text: '[withheld]' } : raw;
    const refuse = (reason: string): ToolResult => {
      state.refusals.push({ call: callNo, tool: brief(name, 40), reason: brief(reason, 300) });
      audit({ type: 'tool', tool: brief(name, 40), call: callNo, args: auditArgs, outcome: 'refused', reason, durationMs: Math.round(performance.now() - started) });
      save();
      return { text: `Refused: ${reason}`, isError: true };
    };
    if (busy) return refuse('another call is still running: calls are served one at a time');
    const tool = byName.get(name);
    if (tool === undefined) return refuse(`unknown tool ${JSON.stringify(brief(name, 40))}`);
    if (state.finished !== null && name !== 'finish') return refuse('the journey is finished; no more calls are taken');
    if (callNo > deps.maxCalls && name !== 'finish') return refuse(`the call budget of ${deps.maxCalls} is used up: call finish`);
    const parsed = tool.inputSchema.safeParse(raw ?? {});
    if (!parsed.success) return refuse(`invalid input: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`);
    busy = true;
    const action = actionFor(name, parsed.data as Record<string, unknown>);
    try {
      const result = await tool.handler(parsed.data as never);
      if (action !== undefined && result.isError !== true) state.actions?.push(action);
      audit({ type: 'tool', tool: name, call: callNo, args: auditArgs, outcome: 'ok', summary: brief(result.text.split('\n')[0] ?? '', 200), durationMs: Math.round(performance.now() - started) });
      save();
      return result;
    } catch (error) {
      if (error instanceof Refusal) return refuse(error.message);
      const typedNow = name === 'type' && typeof (parsed.data as { text?: unknown }).text === 'string' ? [(parsed.data as { text: string }).text] : [];
      const message = redact(scrub(error instanceof Error ? error.message : String(error), typedNow)).slice(0, 2000);
      state.errors = (state.errors ?? 0) + 1;
      audit({ type: 'tool', tool: name, call: callNo, args: auditArgs, outcome: 'error', error: message, durationMs: Math.round(performance.now() - started) });
      save();
      return { text: `Error: ${message}`, isError: true };
    } finally {
      busy = false;
    }
  }

  return { tools, call, state: () => state, preview, latestNodes: () => lastNodes, typedTexts: () => [...typed] };
}

export type { RecordedCheck };
