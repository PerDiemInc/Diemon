/** What evaluating one check found. `passed: null` is undecided (a judged check nobody reviewed). */
export type CheckOutcome = { passed: boolean; detail: string };

/** One line of at most `max` characters, so a long or hostile string cannot flood a report. */
export function brief(text: string, max = 80): string {
  const oneLine = text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ');
  return oneLine.length > max ? `${oneLine.slice(0, max - 3)}...` : oneLine;
}
