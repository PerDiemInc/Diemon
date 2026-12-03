/**
 * The neverPress guard: button labels the agent may never press (`safety.neverPress` in the config,
 * case-insensitive label PREFIXES such as "Pay", "Delete account", "Buy").
 *
 * A press target is either a ref from the latest snapshot (`@e8`) or a selector
 * (`label="Pay now"`). For a ref the guard looks up what the agent was shown for it (label and
 * identifier); a ref it has never seen is refused (take a snapshot first), so a guard that cannot
 * tell what a ref is never lets it through. For a selector every quoted value is checked.
 */

export const DEFAULT_NEVER_PRESS: readonly string[] = ['Pay', 'Place order', 'Buy', 'Purchase', 'Delete account', 'Subscribe'];

/** One line of a snapshot as the toolkit renders it: `@e8 [button] "Pay now" id=checkout`. */
const LINE = /@([A-Za-z0-9~_-]+)\s+\[[^\]]*\](?:\s+"((?:[^"\\]|\\.)*)")?(?:.*?\bid=(\S+))?/;

/** Remembers the label and identifier of every ref the agent has been shown. */
export class RefLabels {
  private readonly labels = new Map<string, string[]>();

  /** Replaces what is known with the refs of a new snapshot text. */
  setSnapshot(text: string): void {
    this.labels.clear();
    this.add(text.split('\n'));
  }

  /** Adds the refs a settle diff reported (`+ @e1~s66 [button] "Next"`). */
  addLines(lines: readonly string[] | undefined): void {
    if (lines !== undefined) this.add(lines);
  }

  private add(lines: readonly string[]): void {
    for (const line of lines) {
      const m = LINE.exec(line);
      if (m === null) continue;
      const names = [m[2], m[3]].filter((v): v is string => v !== undefined && v !== '');
      this.labels.set(m[1] as string, names);
    }
  }

  /** What the ref stands for: its label and identifier; undefined when it was never shown. */
  lookup(ref: string): string[] | undefined {
    const key = ref.replace(/^@/, '').trim();
    return this.labels.get(key) ?? this.labels.get(key.split('~')[0] as string);
  }
}

/** Whether `label` starts with one of the prefixes, ignoring case and leading whitespace. */
export function matchesNeverPress(label: string, prefixes: readonly string[]): string | undefined {
  const l = label.trim().toLowerCase();
  return prefixes.find((p) => p.trim() !== '' && l.startsWith(p.trim().toLowerCase()));
}

/** The quoted values of a selector: `label="Pay now" role=button` -> ["Pay now", "button"]. Unquoted values are included too. */
export function selectorValues(selector: string): string[] {
  const values: string[] = [];
  const re = /([A-Za-z]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+))/g;
  for (const m of selector.matchAll(re)) values.push((m[2] ?? m[3] ?? m[4] ?? '').replace(/\\(.)/g, '$1'));
  if (values.length === 0) values.push(selector);
  return values;
}

/**
 * Why pressing `target` is refused, or undefined when it may be pressed.
 */
export function neverPressDenial(target: string, prefixes: readonly string[], refs: RefLabels): string | undefined {
  if (prefixes.length === 0) return undefined;
  const t = target.trim();
  if (t.startsWith('@')) {
    const names = refs.lookup(t);
    if (names === undefined) return `refusing to press ${t}: it is not in the latest snapshot, so the safety guard cannot tell what it is. Take a snapshot first.`;
    for (const name of names) {
      const hit = matchesNeverPress(name, prefixes);
      if (hit !== undefined) return `refusing to press ${t} ("${name}"): labels starting with "${hit}" are on the neverPress list of this project.`;
    }
    return undefined;
  }
  for (const value of selectorValues(t)) {
    const hit = matchesNeverPress(value, prefixes);
    if (hit !== undefined) return `refusing to press ${JSON.stringify(t)}: labels starting with "${hit}" are on the neverPress list of this project.`;
  }
  return undefined;
}
