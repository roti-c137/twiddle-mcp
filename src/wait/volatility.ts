import { touchedKeys, type TreeDiff } from "../tree/diff.js";

const WINDOW = 4;
const THRESHOLD = 2;

/**
 * Tracks which elements change so often they are noise (clocks, spinners,
 * blinking cursors, progress bars): an element touched by >= THRESHOLD of the
 * last WINDOW diffs is volatile. Volatile elements are excluded from
 * wait_for_idle's change detection and de-emphasized in reported diffs.
 */
export class VolatilityTracker {
  private history: Set<string>[] = [];

  update(diff: TreeDiff): void {
    this.history.push(touchedKeys(diff));
    if (this.history.length > WINDOW) this.history.shift();
  }

  isVolatile = (key: string): boolean => {
    let hits = 0;
    for (const touched of this.history) {
      if (touched.has(key)) hits++;
    }
    return hits >= THRESHOLD;
  };

  reset(): void {
    this.history = [];
  }
}
