import type { DeviceSession, Snapshot } from "../session.js";
import { renderDiff, type TreeDiff } from "../tree/diff.js";
import type { UINode } from "../tree/model.js";
import { queryTree, renderTree, type Selector } from "../tree/render.js";
import { pollerFor } from "./poller.js";

export interface WaitForOptions {
  text?: string;
  selector?: Selector;
  /** "visible" (default): wait until present. "gone": wait until absent. */
  state?: "visible" | "gone";
  timeoutMs?: number;
}

export interface WaitForResult {
  matched: boolean;
  elapsedMs: number;
  /** Nodes that satisfied the condition (empty for state:"gone" or timeout). */
  matches: UINode[];
  /** Rendered tree at resolution time. */
  snapshot: string;
  /** Rendered semantic diff accumulated between first and last poll. */
  diff: string;
  timedOut: boolean;
}

export const DEFAULT_TIMEOUT_MS = 15_000;
export const MAX_TIMEOUT_MS = 120_000;

function findMatches(tree: UINode, opts: WaitForOptions): UINode[] {
  const selector: Selector = { ...(opts.selector ?? {}) };
  if (opts.text) selector.textContains = opts.text;
  return queryTree(tree, selector);
}

function conditionMet(tree: UINode, opts: WaitForOptions): UINode[] | null {
  const matches = findMatches(tree, opts);
  const wantGone = opts.state === "gone";
  if (wantGone) return matches.length === 0 ? [] : null;
  return matches.length > 0 ? matches : null;
}

function mergeDiffs(diffs: TreeDiff[]): string {
  const parts = diffs.map(renderDiff).filter((d) => d !== "(no changes)");
  return parts.length ? parts.join("\n") : "(no changes)";
}

/**
 * The core primitive: blocks until the condition is met or the timeout
 * elapses. A timeout is an answer, not an error — the result carries the
 * final tree so the agent can see what IS on screen.
 */
export async function waitFor(session: DeviceSession, opts: WaitForOptions): Promise<WaitForResult> {
  const timeoutMs = Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const started = Date.now();
  const diffs: TreeDiff[] = [];

  // Check the current state first — the condition may already hold.
  const first = await session.snapshot();
  diffs.push(first.diff);
  const immediate = conditionMet(first.tree, opts);
  if (immediate) {
    return {
      matched: true,
      elapsedMs: Date.now() - started,
      matches: immediate,
      snapshot: renderTree(first.tree),
      diff: mergeDiffs(diffs),
      timedOut: false,
    };
  }

  return new Promise((resolve) => {
    const poller = pollerFor(session);
    let done = false;

    const finish = (matched: boolean, matches: UINode[], snap: Snapshot) => {
      if (done) return;
      done = true;
      unsubscribe();
      clearTimeout(timer);
      resolve({
        matched,
        elapsedMs: Date.now() - started,
        matches,
        snapshot: renderTree(snap.tree),
        diff: mergeDiffs(diffs),
        timedOut: !matched,
      });
    };

    const unsubscribe = poller.subscribe((snap) => {
      diffs.push(snap.diff);
      const matches = conditionMet(snap.tree, opts);
      if (matches) finish(true, matches, snap);
    });

    const timer = setTimeout(() => {
      const last = session.latest;
      if (last) {
        finish(false, [], last);
      } else {
        done = true;
        unsubscribe();
        resolve({
          matched: false,
          elapsedMs: Date.now() - started,
          matches: [],
          snapshot: "(no snapshot available)",
          diff: mergeDiffs(diffs),
          timedOut: true,
        });
      }
    }, timeoutMs);
  });
}
