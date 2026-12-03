import { z } from 'zod';

/**
 * An agent-device accessibility snapshot (`snapshot --json`). The snapshot is a FLAT list of nodes
 * (`parentIndex` and `depth` describe the tree). Every field but `index` may be missing on some
 * surface (a system alert has no `role`), and a missing field is never an error; a field that is
 * present with the wrong type is (`SnapshotParseError`), because silently dropping it could turn an
 * `absent` check into a pass.
 *
 * Visible text can live in `label`, `value` or `identifier` (a navigation bar title is only an
 * `identifier`). `role` is the UIKit/SwiftUI class; `type` is the XCUI element type (`Button`,
 * `StaticText`) and `kind` its lower-case alias (`button`, `text`).
 */
export type SnapshotNode = {
  index: number;
  parentIndex?: number;
  type?: string;
  kind?: string;
  role?: string;
  subrole?: string;
  label?: string;
  identifier?: string;
  value?: string;
  placeholder?: string;
  editable?: boolean;
  focused?: boolean;
  password?: boolean;
  selected?: boolean;
  rect?: { x: number; y: number; width: number; height: number };
  enabled?: boolean;
  depth?: number;
  hittable?: boolean;
  ref?: string;
};

export class SnapshotParseError extends Error {
  override readonly name = 'SnapshotParseError';
}

const rectSchema = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });
const nodeSchema = z.object({
  index: z.number().optional(),
  parentIndex: z.number().optional(),
  type: z.string().optional(),
  kind: z.string().optional(),
  role: z.string().optional(),
  subrole: z.string().optional(),
  label: z.string().optional(),
  identifier: z.string().optional(),
  value: z.string().optional(),
  placeholder: z.string().optional(),
  editable: z.boolean().optional(),
  focused: z.boolean().optional(),
  password: z.boolean().optional(),
  selected: z.boolean().optional(),
  rect: rectSchema.optional(),
  enabled: z.boolean().optional(),
  depth: z.number().optional(),
  hittable: z.boolean().optional(),
  ref: z.string().optional(),
});

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export type ParsedSnapshot = {
  nodes: SnapshotNode[];
  /** `true` if the device says the tree was cut; `undefined` if it did not say. Only `false` shows the tree is complete. */
  truncated: boolean | undefined;
  /** Content scrolled out of view is not in the tree. */
  scrollHidden: boolean;
  /** Nodes the device dropped for a reason other than lying outside the viewport. */
  unexplainedDrops: number;
  appBundleId?: string;
};

/**
 * Parses `{ success: true, data: { nodes } }` (or `data.snapshot.nodes`, as `open --json` nests it).
 * Throws `SnapshotParseError` when the text is not such an envelope.
 */
export function parseSnapshot(text: string): ParsedSnapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotParseError('not valid JSON');
  }
  if (!isRecord(raw)) throw new SnapshotParseError('expected a JSON object');
  if (raw.success !== true) throw new SnapshotParseError('the envelope does not report success: true');
  const data = raw.data;
  if (!isRecord(data)) throw new SnapshotParseError('envelope has no data object');
  const holder = Array.isArray(data.nodes) ? data : isRecord(data.snapshot) && Array.isArray(data.snapshot.nodes) ? data.snapshot : undefined;
  if (holder === undefined) throw new SnapshotParseError('envelope has no data.nodes list');
  const nodes: SnapshotNode[] = [];
  for (const [position, item] of (holder.nodes as unknown[]).entries()) {
    const parsed = nodeSchema.safeParse(item);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new SnapshotParseError(`node ${position}: ${issue?.path.join('.') || 'the node'}: ${issue?.message ?? 'invalid'}`);
    }
    nodes.push({ ...(parsed.data as Omit<SnapshotNode, 'index'>), index: parsed.data.index ?? position });
  }
  const levels = holder === data ? [data] : [data, holder];
  const flags: boolean[] = [];
  for (const level of levels) {
    if (!('truncated' in level)) continue;
    if (typeof level.truncated !== 'boolean') throw new SnapshotParseError('truncated must be true or false');
    flags.push(level.truncated);
  }
  const scrollHidden = levels.some(
    (l) => isRecord(l.visibility) && l.visibility.partial === true && Array.isArray(l.visibility.reasons) && l.visibility.reasons.some((r) => typeof r === 'string' && r.startsWith('scroll-hidden')),
  );
  let unexplainedDrops = 0;
  for (const level of levels) {
    const notes = level.snapshotQualityNotes;
    if (!Array.isArray(notes)) continue;
    for (const note of notes) {
      if (!isRecord(note) || typeof note.droppedNodeCount !== 'number') continue;
      if (note.droppedNodeCount > 0 && note.code !== 'regular-geometry-clipped') unexplainedDrops += note.droppedNodeCount;
    }
  }
  const app = bundleIdOf(raw);
  return {
    nodes,
    truncated: flags.length === 0 ? undefined : flags.includes(true),
    scrollHidden,
    unexplainedDrops,
    ...(app === undefined ? {} : { appBundleId: app }),
  };
}

/** `data.appBundleId` of a snapshot envelope (or `data.snapshot.appBundleId`). */
export function bundleIdOf(envelope: unknown): string | undefined {
  if (!isRecord(envelope) || !isRecord(envelope.data)) return undefined;
  const d = envelope.data;
  if (typeof d.appBundleId === 'string' && d.appBundleId !== '') return d.appBundleId;
  const nested = isRecord(d.snapshot) ? d.snapshot.appBundleId : undefined;
  return typeof nested === 'string' && nested !== '' ? nested : undefined;
}

/** A system alert or prompt (permission dialog, UIAlertController): drawn over the app, so no check may be recorded on it. */
export function isAlertNode(node: SnapshotNode): boolean {
  if (node.type?.toLowerCase() === 'alert' || node.kind?.toLowerCase() === 'alert') return true;
  if (node.role !== undefined && /alert/i.test(node.role)) return true;
  return node.subrole !== undefined && /alert|system-?dialog/i.test(node.subrole);
}

export function findBlockingAlert(nodes: readonly SnapshotNode[]): SnapshotNode | undefined {
  return nodes.find(isAlertNode);
}

const MAX_LINES = 500;
const MAX_NAME = 200;
const oneLine = (s: string): string => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_NAME ? `${flat.slice(0, MAX_NAME)}...` : flat;
};

/** `@e8 [button] "General" id=com.example.general`: one line per node, as the agent sees it. */
export function nodeLine(node: SnapshotNode): string {
  const name = node.label ?? node.identifier;
  let line = `${node.ref === undefined ? '' : `@${node.ref} `}[${node.kind ?? node.type ?? 'unknown'}]`;
  if (name !== undefined && name !== '') line += ` "${oneLine(name)}"`;
  if (node.value !== undefined && node.value !== '' && node.value !== name) line += node.password === true ? ' value="[hidden]"' : ` value="${oneLine(node.value)}"`;
  if (node.label !== undefined && node.identifier !== undefined && node.identifier !== node.label) line += ` id=${oneLine(node.identifier)}`;
  if (node.enabled === false) line += ' (disabled)';
  if (node.editable === true) line += ' (editable)';
  if (node.focused === true) line += ' (focused)';
  if (node.selected === true) line += ' (selected)';
  return line;
}

/** The text the agent is shown for a snapshot; the raw JSON when it cannot be parsed. */
export function renderSnapshotText(jsonText: string, flavour: 'interactive' | 'full'): { text: string; appBundleId?: string } {
  let parsed: ParsedSnapshot;
  try {
    parsed = parseSnapshot(jsonText);
  } catch {
    return { text: jsonText.slice(0, 20_000) };
  }
  const notes = [parsed.truncated === true ? 'truncated' : undefined, parsed.scrollHidden ? 'more content off screen (scroll)' : undefined].filter(Boolean);
  const lines = [
    `App: ${parsed.appBundleId ?? 'unknown'}`,
    `Snapshot (${flavour}): ${parsed.nodes.length} nodes${notes.length > 0 ? `; ${notes.join('; ')}` : ''}`,
    ...parsed.nodes.slice(0, MAX_LINES).map(nodeLine),
  ];
  if (parsed.nodes.length > MAX_LINES) lines.push(`... ${parsed.nodes.length - MAX_LINES} more nodes`);
  return { text: lines.join('\n'), ...(parsed.appBundleId === undefined ? {} : { appBundleId: parsed.appBundleId }) };
}
