import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EvidenceRef, RunStore } from '../src/audit/store.js';
import type { Direction } from '../src/device/commands.js';
import { renderSnapshotText } from '../src/device/snapshot.js';
import type { ActionResult, DeviceLike, SnapshotResult } from '../src/device/types.js';

export const SETTINGS_SNAPSHOT = readFileSync(join(import.meta.dirname, 'fixtures', 'snapshot-settings.json'), 'utf8');

export function tempDir(prefix = 'diemon-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

type NodeSpec = { type?: string; kind?: string; label?: string; identifier?: string; value?: string; editable?: boolean; selected?: boolean; enabled?: boolean; role?: string };

/** A snapshot envelope as agent-device prints it. */
export function snapshotJson(nodes: NodeSpec[], o: { app?: string; truncated?: boolean; dropped?: number } = {}): string {
  return JSON.stringify({
    success: true,
    data: {
      nodes: nodes.map((n, i) => ({ index: i, ref: `e${i + 1}`, ...n })),
      ...(o.truncated === undefined ? { truncated: false } : { truncated: o.truncated }),
      appBundleId: o.app ?? 'com.apple.Preferences',
      ...(o.dropped === undefined ? {} : { snapshotQualityNotes: [{ code: 'unknown', droppedNodeCount: o.dropped }] }),
    },
  });
}

export const ABOUT_PAGE = snapshotJson([
  { type: 'NavigationBar', kind: 'navigation-bar', identifier: 'About' },
  { type: 'StaticText', kind: 'text', label: 'About' },
  { type: 'Button', kind: 'button', label: 'Name', value: 'iPhone' },
  { type: 'StaticText', kind: 'text', label: 'iOS Version', value: '26.4' },
  { type: 'StaticText', kind: 'text', label: 'Model Name', value: 'iPhone 16' },
]);

/**
 * A device that serves scripted screens: `press` of a label moves to the screen named by `routes`.
 * Every call stores evidence and audits like the real one.
 */
export class FakeDevice implements DeviceLike {
  screen: string;
  readonly pressed: string[] = [];
  readonly typed: string[] = [];
  opened = 0;
  closed = false;
  constructor(
    private readonly store: RunStore,
    private readonly screens: Record<string, string>,
    private readonly routes: Record<string, string> = {},
    start = 'home',
  ) {
    this.screen = start;
  }

  async snapshot(opts: { full?: boolean } = {}): Promise<SnapshotResult> {
    const json = this.screens[this.screen] ?? snapshotJson([]);
    const ref = this.store.evidence.put('snapshot', json);
    const r = renderSnapshotText(json, opts.full === true ? 'full' : 'interactive');
    this.store.audit.append({ type: 'device', command: 'snapshot', ok: true, evidenceId: ref.id });
    return { ref, text: r.text, flavour: opts.full === true ? 'full' : 'interactive', ...(r.appBundleId === undefined ? {} : { appBundleId: r.appBundleId }) };
  }

  async screenshot(): Promise<EvidenceRef> {
    return this.store.evidence.put('screenshot', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }

  async press(target: string): Promise<ActionResult> {
    this.pressed.push(target);
    const label = target.startsWith('@') ? (this.refLabel(target.slice(1)) ?? target) : (/"([^"]*)"/.exec(target)?.[1] ?? target);
    const next = this.routes[label] ?? this.routes[target];
    if (next !== undefined) this.screen = next;
    return { message: `Tapped ${target}` };
  }

  /** The label of a ref on the current screen. */
  refLabel(ref: string): string | undefined {
    const nodes = (JSON.parse(this.screens[this.screen] ?? '{"data":{"nodes":[]}}') as { data: { nodes: { ref?: string; label?: string; identifier?: string }[] } }).data.nodes;
    const n = nodes.find((x) => x.ref === ref);
    return n?.label ?? n?.identifier;
  }

  async fill(_target: string, text: string): Promise<ActionResult> {
    this.typed.push(text);
    return {};
  }

  async scroll(_dir: Direction): Promise<ActionResult> {
    return {};
  }

  async back(): Promise<ActionResult> {
    this.screen = 'home';
    return {};
  }

  async openApp(): Promise<void> {
    this.opened += 1;
    this.screen = 'home';
  }

  async openUrl(): Promise<void> {}

  async close(): Promise<void> {
    this.closed = true;
  }
}
