import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * The leases THIS project's Diemon runs hold, so `diemon clean` can release the ones a crashed
 * or killed run left behind without touching leases of other tools or other projects.
 * Stored in `.diemon/leases.json` next to the config.
 */

export type HeldLease = { leaseId: string; udid: string; deviceSet: string; pid: number; runId: string; startedAt: string; kept?: boolean };

export function registryFile(root: string): string {
  return join(root, '.diemon', 'leases.json');
}

export function readRegistry(root: string): HeldLease[] {
  const file = registryFile(root);
  if (!existsSync(file)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? (parsed as HeldLease[]).filter((l) => typeof l?.leaseId === 'string') : [];
  } catch {
    return [];
  }
}

function writeRegistry(root: string, leases: HeldLease[]): void {
  const file = registryFile(root);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(leases, null, 2)}\n`);
  renameSync(tmp, file);
}

export function recordLease(root: string, lease: HeldLease): void {
  writeRegistry(root, [...readRegistry(root).filter((l) => l.leaseId !== lease.leaseId), lease]);
}

export function markKept(root: string, leaseId: string): void {
  writeRegistry(
    root,
    readRegistry(root).map((l) => (l.leaseId === leaseId ? { ...l, kept: true } : l)),
  );
}

export function forgetLease(root: string, leaseId: string): void {
  writeRegistry(
    root,
    readRegistry(root).filter((l) => l.leaseId !== leaseId),
  );
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Leases whose run is gone (its process is not alive), or that were kept with --keep-sim. */
export function staleLeases(root: string, alive: (pid: number) => boolean = processAlive): HeldLease[] {
  return readRegistry(root).filter((l) => l.kept === true || !alive(l.pid));
}
