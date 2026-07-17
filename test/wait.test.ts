import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Driver } from "../src/drivers/types.js";
import { DeviceSession } from "../src/session.js";
import type { UINode } from "../src/tree/model.js";
import { normalizeIos, type WdaNode } from "../src/tree/normalize-ios.js";
import { waitForIdle } from "../src/wait/idle.js";
import { waitFor } from "../src/wait/wait-for.js";

const fixture = (name: string) =>
  JSON.parse(readFileSync(join(__dirname, "fixtures", name), "utf8")) as WdaNode;

function mutateClock(raw: WdaNode, label: string): WdaNode {
  const visit = (n: WdaNode): void => {
    if (n.name === "clock") n.label = label;
    n.children?.forEach(visit);
  };
  visit(raw);
  return raw;
}

/** Driver whose getTree() returns trees from a script; last entry repeats. */
function fakeDriver(script: (() => UINode)[]): Driver & { calls: () => number } {
  let i = 0;
  return {
    device: { id: "fake", platform: "ios", name: "Fake", state: "booted" },
    calls: () => i,
    async getTree() {
      const step = script[Math.min(i, script.length - 1)]!;
      i++;
      return step();
    },
    tap: async () => {},
    typeText: async () => {},
    swipe: async () => {},
    pressButton: async () => {},
    screenshotPng: async () => Buffer.alloc(0),
    launchApp: async () => {},
    terminateApp: async () => {},
    dispose: async () => {},
  };
}

const loading = () => normalizeIos(fixture("ios-loading.json"))!;
const loaded = () => normalizeIos(fixture("ios-loaded.json"))!;

describe("waitFor", () => {
  it("resolves when text appears and reports the diff", async () => {
    const driver = fakeDriver([loading, loading, loading, loaded]);
    const session = new DeviceSession(driver.device, driver);
    const result = await waitFor(session, { text: "Welcome back", timeoutMs: 5_000 });
    expect(result.matched).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.elapsedMs).toBeLessThan(3_000);
    expect(result.diff).toContain("Welcome back");
  });

  it("resolves immediately when the condition already holds", async () => {
    const driver = fakeDriver([loaded]);
    const session = new DeviceSession(driver.device, driver);
    const result = await waitFor(session, { text: "Welcome back" });
    expect(result.matched).toBe(true);
    expect(driver.calls()).toBe(1); // no polling needed
  });

  it("waits for state:'gone'", async () => {
    const driver = fakeDriver([loading, loading, loaded]);
    const session = new DeviceSession(driver.device, driver);
    const result = await waitFor(session, {
      selector: { identifier: "spinner" },
      state: "gone",
      timeoutMs: 5_000,
    });
    expect(result.matched).toBe(true);
  });

  it("returns matched:false with the current tree on timeout — never throws", async () => {
    const driver = fakeDriver([loading]);
    const session = new DeviceSession(driver.device, driver);
    const result = await waitFor(session, { text: "Flux Capacitor", timeoutMs: 600 });
    expect(result.matched).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.snapshot).toContain("Load Data"); // agent sees what IS on screen
  });

  it("concurrent waits share one poll loop (one getTree per tick)", async () => {
    const driver = fakeDriver([loading]);
    const session = new DeviceSession(driver.device, driver);
    const [a, b] = await Promise.all([
      waitFor(session, { text: "Nope A", timeoutMs: 700 }),
      waitFor(session, { text: "Nope B", timeoutMs: 700 }),
    ]);
    expect(a.matched).toBe(false);
    expect(b.matched).toBe(false);
    // ~700ms at 150ms/tick ≈ 5 ticks (+2 initial checks). Two independent
    // pollers would double this; assert well under that.
    expect(driver.calls()).toBeLessThanOrEqual(9);
  });
});

describe("waitForIdle", () => {
  it("reaches idle despite a ticking clock (volatility suppression)", async () => {
    let minute = 40;
    const tick = () => normalizeIos(mutateClock(fixture("ios-loading.json"), `9:${minute++}`))!;
    const driver = fakeDriver([tick, tick, tick, tick, tick, tick, tick, tick, tick, tick]);
    const session = new DeviceSession(driver.device, driver);
    const result = await waitForIdle(session, { quietMs: 400, timeoutMs: 5_000 });
    expect(result.idle).toBe(true);
    expect(result.timedOut).toBe(false);
  }, 10_000);

  it("times out while the UI keeps meaningfully changing", async () => {
    // A single element mutating every poll would be (correctly) classified
    // as volatile; genuinely busy UI grows NEW elements each tick instead.
    let n = 0;
    const changing = () => {
      const raw = fixture("ios-loading.json");
      const items: WdaNode[] = Array.from({ length: ++n }, (_, i) => ({
        type: "XCUIElementTypeStaticText",
        label: `Row ${i} of batch ${n}`,
        rect: { x: 0, y: 600 + i * 30, width: 300, height: 28 },
        isEnabled: "1" as const,
        isVisible: "1" as const,
      }));
      raw.children![0]!.children![0]!.children!.push(...items);
      return normalizeIos(raw)!;
    };
    const driver = fakeDriver([changing]);
    const session = new DeviceSession(driver.device, driver);
    const result = await waitForIdle(session, { quietMs: 400, timeoutMs: 1_200 });
    expect(result.idle).toBe(false);
    expect(result.timedOut).toBe(true);
  });
});
