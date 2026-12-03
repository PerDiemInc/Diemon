import type { EvidenceRef } from '../audit/store.js';
import type { Direction } from './commands.js';

export type SnapshotFlavour = 'interactive' | 'full';

export type SnapshotResult = {
  /** The stored snapshot evidence (the JSON envelope, redacted on write). */
  ref: EvidenceRef;
  /** What the agent is shown: one line per element, `@e8 [button] "General"`. */
  text: string;
  flavour: SnapshotFlavour;
  /** The foreground app, when the snapshot names it. */
  appBundleId?: string;
};

/** What a state-changing command reported (best effort). */
export type ActionResult = {
  message?: string;
  /** The settle diff: `+ @e1 [navigation-bar] "General"`, `- ...`. */
  diff?: string[];
};

/**
 * The agent's eyes and hands on one leased simulator. Every method that talks to the device writes
 * one `device` audit event and throws `DeviceCommandError` when the command fails.
 */
export interface DeviceLike {
  snapshot(opts?: { full?: boolean }): Promise<SnapshotResult>;
  screenshot(): Promise<EvidenceRef>;
  press(target: string): Promise<ActionResult>;
  /** Types `text` into `target` (replacing what is there; '' clears). The text goes on stdin and is never logged. */
  fill(target: string, text: string): Promise<ActionResult>;
  scroll(dir: Direction): Promise<ActionResult>;
  back(): Promise<ActionResult>;
  openApp(bundleId: string, opts?: { relaunch?: boolean }): Promise<void>;
  openUrl(url: string): Promise<void>;
  /** Ends the agent-device session. Idempotent. */
  close(): Promise<void>;
}

export class DeviceCommandError extends Error {
  override readonly name = 'DeviceCommandError';
  constructor(
    message: string,
    readonly command: string,
    readonly exitCode: number,
    readonly errorCode?: string,
  ) {
    super(message);
  }
}
