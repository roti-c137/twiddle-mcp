import type { DeviceSession } from "../session.js";
import { isEmptyDiff } from "../tree/diff.js";
import { renderTree } from "../tree/render.js";
import { pollerFor } from "./poller.js";
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from "./wait-for.js";

export interface WaitForIdleOptions {
  /** How long the (volatility-filtered) tree must stay unchanged. */
  quietMs?: number;
  timeoutMs?: number;
}

export interface WaitForIdleResult {
  idle: boolean;
  elapsedMs: number;
  /** ms since the last significant change when we declared idle. */
  lastChangeMs: number;
  snapshot: string;
  timedOut: boolean;
}

/**
 * Blocks until the UI has had no significant changes for quietMs. Volatile
 * elements (clocks, spinners already marked noisy) don't reset the quiet
 * window, so a ticking status bar never prevents idle.
 */
export async function waitForIdle(session: DeviceSession, opts: WaitForIdleOptions = {}): Promise<WaitForIdleResult> {
  const quietMs = opts.quietMs ?? 500;
  const timeoutMs = Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const started = Date.now();

  await session.snapshot(); // baseline
  let lastChangeAt = Date.now();

  return new Promise((resolve) => {
    const poller = pollerFor(session);
    let done = false;

    const finish = (idle: boolean) => {
      if (done) return;
      done = true;
      unsubscribe();
      clearTimeout(timer);
      clearInterval(checker);
      const snap = session.latest;
      resolve({
        idle,
        elapsedMs: Date.now() - started,
        lastChangeMs: Date.now() - lastChangeAt,
        snapshot: snap ? renderTree(snap.tree) : "(no snapshot available)",
        timedOut: !idle,
      });
    };

    const unsubscribe = poller.subscribe((snap) => {
      if (!isEmptyDiff(snap.diff)) lastChangeAt = Date.now();
    });

    // Check the quiet window on a fine interval, independent of poll cadence.
    const checker = setInterval(() => {
      if (Date.now() - lastChangeAt >= quietMs) finish(true);
    }, 50);

    const timer = setTimeout(() => finish(false), timeoutMs);
  });
}
