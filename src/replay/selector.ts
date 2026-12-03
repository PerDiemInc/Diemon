import type { SnapshotNode } from '../device/snapshot.js';

/**
 * Element targets of a replay script. A target is an ordered list of selector ALTERNATIVES, most specific first
 * (`id="general-cell"`, `role="cell" label="General"`, `label="General"`): never a ref (`@e8` means nothing after the
 * next snapshot) and never a point. The replay acts only when exactly ONE element of the current snapshot matches an
 * alternative, tried in order: it fails closed (and hands over to the agent) rather than tap a look-alike. Pure.
 */

const KEYS = ['id', 'role', 'label', 'text'] as const;
type Key = (typeof KEYS)[number];
export type Alternative = Partial<Record<Key, string>>;

const quote = (v: string): string => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

export function formatAlternative(a: Alternative): string {
  return KEYS.filter((k) => a[k] !== undefined).map((k) => `${k}=${quote(a[k] as string)}`).join(' ');
}

/** `key="value"` pairs with keys id, label, role, text; at least one of id, label, text. Undefined for anything else. */
export function parseAlternative(s: string): Alternative | undefined {
  const out: Alternative = {};
  let i = 0;
  const t = s.trim();
  if (t === '' || t.length > 500) return undefined;
  while (i < t.length) {
    while (t[i] === ' ') i += 1;
    if (i >= t.length) break;
    const m = /^([a-z]+)=/.exec(t.slice(i));
    if (m === null) return undefined;
    const key = m[1] as string;
    if (!(KEYS as readonly string[]).includes(key) || out[key as Key] !== undefined) return undefined;
    i += m[0].length;
    if (t[i] !== '"') return undefined;
    i += 1;
    let value = '';
    let closed = false;
    while (i < t.length) {
      const c = t[i] as string;
      if (c === '\\' && i + 1 < t.length) {
        value += t[i + 1] as string;
        i += 2;
        continue;
      }
      if (c === '"') {
        closed = true;
        i += 1;
        break;
      }
      value += c;
      i += 1;
    }
    if (!closed || value === '' || value.includes('\0')) return undefined;
    out[key as Key] = value;
    if (i < t.length && t[i] !== ' ') return undefined;
  }
  return out.id !== undefined || out.label !== undefined || out.text !== undefined ? out : undefined;
}

type Named = Pick<SnapshotNode, 'label' | 'identifier' | 'kind' | 'type'>;

/** The alternatives that name a node, most specific first; empty when it has neither label nor identifier. */
export function alternativesFor(node: Named): string[] {
  const alts: Alternative[] = [];
  const label = node.label?.trim() === '' ? undefined : node.label;
  const role = node.kind ?? node.type;
  if (node.identifier !== undefined && node.identifier !== '' && node.identifier !== label) alts.push({ id: node.identifier });
  if (label !== undefined && role !== undefined) alts.push({ role, label });
  if (label !== undefined) alts.push({ label });
  if (alts.length === 0 && node.identifier !== undefined && node.identifier !== '') alts.push({ id: node.identifier });
  return alts.map(formatAlternative);
}

const eqi = (a: string | undefined, b: string): boolean => a !== undefined && a.toLowerCase() === b.toLowerCase();

export function matches(a: Alternative, node: SnapshotNode): boolean {
  if (a.id !== undefined && node.identifier !== a.id) return false;
  if (a.label !== undefined && node.label !== a.label) return false;
  if (a.role !== undefined && !(eqi(node.kind, a.role) || eqi(node.type, a.role) || eqi(node.role, a.role))) return false;
  if (a.text !== undefined && node.label !== a.text && node.value !== a.text && node.identifier !== a.text) return false;
  return true;
}

/** The ONE node with a ref that the first decisive alternative names, or why there is none. */
export function resolveTarget(alternatives: readonly string[], nodes: readonly SnapshotNode[]): { ok: true; node: SnapshotNode & { ref: string }; alternative: string } | { ok: false; reason: 'not-found' | 'ambiguous' } {
  let ambiguous = false;
  for (const alt of alternatives) {
    const a = parseAlternative(alt);
    if (a === undefined) continue;
    const hits = nodes.filter((n) => n.ref !== undefined && matches(a, n));
    if (hits.length === 1) return { ok: true, node: hits[0] as SnapshotNode & { ref: string }, alternative: alt };
    if (hits.length > 1) ambiguous = true;
  }
  return { ok: false, reason: ambiguous ? 'ambiguous' : 'not-found' };
}
