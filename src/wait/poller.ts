import type { DeviceSession, Snapshot } from "../session.js";

const POLL_INTERVAL_MS = 150;

type Subscriber = (snap: Snapshot) => void;

/**
 * One shared poll loop per device session. Concurrent wait_for calls
 * subscribe predicates; the loop runs only while subscribers exist and each
 * tick performs exactly one tree fetch regardless of subscriber count.
 */
export class Poller {
  private subscribers = new Set<Subscriber>();
  private running = false;

  constructor(private session: DeviceSession) {}

  subscribe(fn: Subscriber): () => void {
    this.subscribers.add(fn);
    void this.run();
    return () => this.subscribers.delete(fn);
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.subscribers.size > 0) {
        const started = Date.now();
        let snap: Snapshot;
        try {
          snap = await this.session.snapshot();
        } catch {
          // Transient fetch failure (mid-animation, server hiccup) — skip this tick.
          await sleep(POLL_INTERVAL_MS);
          continue;
        }
        for (const fn of [...this.subscribers]) fn(snap);
        const elapsed = Date.now() - started;
        await sleep(Math.max(0, POLL_INTERVAL_MS - elapsed));
      }
    } finally {
      this.running = false;
    }
  }
}

const pollers = new WeakMap<DeviceSession, Poller>();

export function pollerFor(session: DeviceSession): Poller {
  let poller = pollers.get(session);
  if (!poller) {
    poller = new Poller(session);
    pollers.set(session, poller);
  }
  return poller;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
