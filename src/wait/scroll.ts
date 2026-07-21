import type { DeviceSession } from "../session.js";
import { diffTrees, isEmptyDiff } from "../tree/diff.js";
import type { UINode } from "../tree/model.js";
import { queryTree, type Selector } from "../tree/render.js";
import { sleep } from "./poller.js";

export interface ScrollSearchResult {
  matches: UINode[];
  swipes: number;
  /** True when we stopped because the list stopped moving (end reached). */
  exhausted: boolean;
}

const MAX_SWIPES = 8;
const SETTLE_POLL_MS = 150;
const SETTLE_CAP_MS = 1_500;

/**
 * Wait until the tree stops changing after a swipe (fling deceleration).
 * Tapping a still-moving list is interpreted by Android/iOS as "stop
 * scrolling", not a click — coordinates must come from a settled tree.
 */
async function settleAfterSwipe(session: DeviceSession): Promise<void> {
  const deadline = Date.now() + SETTLE_CAP_MS;
  let prev = await session.snapshot();
  while (Date.now() < deadline) {
    await sleep(SETTLE_POLL_MS);
    const next = await session.snapshot();
    if (isEmptyDiff(diffTrees(prev.tree, next.tree))) return;
    prev = next;
  }
}

/**
 * SmartScroll-style search: if the selector isn't in the current tree, swipe
 * through the scrollable content and re-scan after each swipe. Stops when a
 * match appears, when a swipe produces no significant tree change (end of
 * list), or after MAX_SWIPES. Direction "down" means revealing content lower
 * on the page (swipe gesture moves up).
 */
export async function scrollUntilVisible(
  session: DeviceSession,
  selector: Selector,
  direction: "down" | "up" = "down",
): Promise<ScrollSearchResult> {
  let snap = await session.snapshot();
  let matches = queryTree(snap.tree, selector);
  if (matches.length) return { matches, swipes: 0, exhausted: false };

  const { w, h } = snap.tree.frame;
  const cx = (w || 400) / 2;
  const cy = (h || 800) / 2;
  const travel = (h || 800) * 0.4;
  const dy = direction === "down" ? -travel : travel;

  for (let swipes = 1; swipes <= MAX_SWIPES; swipes++) {
    const before = snap.tree;
    // 450ms swipe: slow enough to be a drag, not a fling.
    await session.driver.swipe({ x: cx, y: cy - dy / 2 }, { x: cx, y: cy + dy / 2 }, 450);
    await settleAfterSwipe(session);
    snap = session.latest!;
    matches = queryTree(snap.tree, selector);
    if (matches.length) return { matches, swipes, exhausted: false };
    if (isEmptyDiff(diffTrees(before, snap.tree))) {
      return { matches: [], swipes, exhausted: true };
    }
  }
  return { matches: [], swipes: MAX_SWIPES, exhausted: false };
}
