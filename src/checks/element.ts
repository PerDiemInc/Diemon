import { Script } from 'node:vm';
import { type ParsedSnapshot, type SnapshotNode, SnapshotParseError, parseSnapshot } from '../device/snapshot.js';
import type { ElementMatch } from '../journey/schema.js';
import { compileTextPattern } from './pattern.js';
import { runScan } from './scan.js';
import { type CheckOutcome, brief } from './types.js';

/** Element types that hold what the user (or the agent) typed: their value is never matched. */
const TEXT_INPUT_TYPES: ReadonlySet<string> = new Set(['TextField', 'SecureTextField', 'SearchField', 'TextView']);

function holdsTypedText(node: SnapshotNode): boolean {
  return node.editable === true || node.password === true || (node.type !== undefined && TEXT_INPUT_TYPES.has(node.type));
}

/** The texts `text:` compares with: label, value (unless typed), identifier. */
export function visibleTexts(node: SnapshotNode): string[] {
  const texts = holdsTypedText(node) ? [node.label, node.identifier] : [node.label, node.value, node.identifier];
  return texts.filter((t): t is string => t !== undefined && t !== '');
}

const sameIgnoringCase = (a: string | undefined, b: string): boolean => a !== undefined && a.toLowerCase() === b.toLowerCase();

function nodeMatches(node: SnapshotNode, m: ElementMatch): boolean {
  if (m.text !== undefined && !visibleTexts(node).includes(m.text)) return false;
  if (m.label !== undefined && node.label !== m.label) return false;
  if (m.identifier !== undefined && node.identifier !== m.identifier) return false;
  if (m.role !== undefined && !sameIgnoringCase(node.role, m.role) && !sameIgnoringCase(node.type, m.role) && !sameIgnoringCase(node.kind, m.role)) return false;
  if (m.selected !== undefined && (node.selected === true) !== m.selected) return false;
  if (m.enabled !== undefined && (node.enabled !== false) !== m.enabled) return false;
  return true;
}

const MATCH_LABELS = new Script(`(() => {
  const re = new RegExp(pattern);
  const hits = [];
  for (let i = 0; i < labels.length; i += 1) if (labels[i] !== null && re.test(labels[i])) hits.push(i);
  return hits;
})()`);

/** The nodes `m` finds, or why the search could not be done (a pattern that was refused or timed out). */
export function findNodes(nodes: readonly SnapshotNode[], m: ElementMatch): { nodes: SnapshotNode[] } | { problem: string } {
  const exact = nodes.filter((n) => nodeMatches(n, m));
  if (m.labelPattern === undefined) return { nodes: exact };
  const compiled = compileTextPattern(m.labelPattern);
  if (!compiled.ok) return { problem: `labelPattern rejected: ${compiled.problem}` };
  const scanned = runScan<ArrayLike<number>>(MATCH_LABELS, { pattern: m.labelPattern, labels: exact.map((n) => n.label ?? null) });
  if (!scanned.ok) return { problem: scanned.problem };
  return { nodes: Array.from(scanned.value).map((i) => exact[i] as SnapshotNode) };
}

export function describeMatch(m: ElementMatch): string {
  const shown: Record<string, string> = {};
  for (const key of ['text', 'label', 'labelPattern', 'identifier', 'role'] as const) {
    const v = m[key];
    if (v !== undefined) shown[key] = brief(v, 60);
  }
  for (const key of ['selected', 'enabled'] as const) {
    const v = m[key];
    if (v !== undefined) shown[key] = String(v);
  }
  return JSON.stringify(shown);
}

const isStaticText = (n: SnapshotNode): boolean => n.type === 'StaticText' || n.kind === 'text';
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * Evaluates an element check against snapshot JSON (a FULL snapshot, as the toolkit takes for `check`).
 *
 * `present`: some node matches. `absent`: no node matches AND the snapshot proves it saw the whole
 * visible screen: it says `truncated: false`, dropped no node for an unexplained reason, and is a
 * full snapshot (it has StaticText nodes). Anything less fails: a partial tree proves nothing.
 * An unreadable snapshot fails; nothing here ever throws for bad evidence.
 */
export function evaluateElement(expect: { element: ElementMatch; state: 'present' | 'absent' }, snapshotText: string): CheckOutcome {
  let parsed: ParsedSnapshot;
  try {
    parsed = parseSnapshot(snapshotText);
  } catch (error) {
    return { passed: false, detail: `snapshot is unreadable: ${error instanceof SnapshotParseError ? error.message : 'unexpected content'}` };
  }
  return evaluateElementOn(expect, parsed);
}

export function evaluateElementOn(expect: { element: ElementMatch; state: 'present' | 'absent' }, parsed: ParsedSnapshot): CheckOutcome {
  const { nodes } = parsed;
  const wanted = describeMatch(expect.element);
  const found = findNodes(nodes, expect.element);
  if ('problem' in found) return { passed: false, detail: `element ${wanted}: ${found.problem}` };
  const matching = found.nodes;
  const firstLabel = matching[0] === undefined ? '' : brief(matching[0].label ?? matching[0].identifier ?? matching[0].value ?? '', 60);
  if (expect.state === 'present') {
    if (matching.length > 0) return { passed: true, detail: `found ${plural(matching.length, 'element', 'elements')} matching ${wanted}${firstLabel === '' ? '' : ` (first: "${firstLabel}")`}` };
    if (nodes.length === 0) return { passed: false, detail: `the snapshot has no elements, so ${wanted} is not present` };
    return { passed: false, detail: `no element matches ${wanted} among ${nodes.length} elements${parsed.truncated === true ? ' (the snapshot is truncated)' : ''}` };
  }
  if (matching.length > 0) return { passed: false, detail: `found ${plural(matching.length, 'element', 'elements')} matching ${wanted}${firstLabel === '' ? '' : ` ("${firstLabel}")`}, but it should be absent` };
  if (nodes.length === 0) return { passed: false, detail: `the snapshot has no elements, so the absence of ${wanted} cannot be shown` };
  if (parsed.truncated !== false) return { passed: false, detail: `the snapshot ${parsed.truncated === true ? 'is truncated' : 'does not say it is complete'}, so the absence of ${wanted} cannot be shown` };
  if (parsed.unexplainedDrops > 0) return { passed: false, detail: `the device dropped ${plural(parsed.unexplainedDrops, 'element', 'elements')}, so the absence of ${wanted} cannot be shown` };
  if (!nodes.some(isStaticText)) return { passed: false, detail: 'absent needs a full snapshot (this one has no StaticText elements)' };
  return { passed: true, detail: `${wanted} is absent from the visible screen${parsed.scrollHidden ? ' (content scrolled out of view is not covered)' : ''} (checked ${nodes.length} elements)` };
}
