import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Driver } from "../src/drivers/types.js";
import { DeviceSession } from "../src/session.js";
import { findAlertButton } from "../src/tree/alerts.js";
import { makeNode, type UINode } from "../src/tree/model.js";
import { normalizeIos, type WdaNode } from "../src/tree/normalize-ios.js";
import { assignRefs, RefMap } from "../src/tree/refs.js";
import { scrollUntilVisible } from "../src/wait/scroll.js";

const fixture = (name: string) =>
  JSON.parse(readFileSync(join(__dirname, "fixtures", name), "utf8")) as WdaNode;

function tree(name: string): UINode {
  const root = normalizeIos(fixture(name))!;
  assignRefs(root, new RefMap());
  return root;
}

describe("findAlertButton", () => {
  it("dismiss picks the negative button inside the alert", () => {
    const match = findAlertButton(tree("ios-alert.json"), "dismiss");
    expect(match?.button.label).toBe("Don’t Allow");
  });

  it("accept picks the positive button", () => {
    const match = findAlertButton(tree("ios-alert.json"), "accept");
    expect(match?.button.label).toBe("Allow");
  });

  it("buttonText overrides the vocabulary", () => {
    const match = findAlertButton(tree("ios-alert.json"), "dismiss", "allow");
    expect(match?.button.label).toBe("Allow");
  });

  it("falls back to whole-tree buttons when there is no alert role (SpringBoard sheets)", () => {
    // "Open in Fiber?" style: Cancel/Open buttons with no alert container.
    const sheet = makeNode({
      role: "group",
      frame: { x: 0, y: 0, w: 393, h: 852 },
      children: [
        makeNode({ role: "button", label: "Cancel", frame: { x: 40, y: 700, w: 150, h: 44 } }),
        makeNode({ role: "button", label: "Open", frame: { x: 200, y: 700, w: 150, h: 44 } }),
      ],
    });
    assignRefs(sheet, new RefMap());
    expect(findAlertButton(sheet, "dismiss")?.button.label).toBe("Cancel");
    expect(findAlertButton(sheet, "accept")?.button.label).toBe("Open");
  });

  it("returns null when nothing matches", () => {
    expect(findAlertButton(tree("ios-loading.json"), "dismiss")).toBeNull();
  });
});

describe("scrollUntilVisible", () => {
  /** Driver whose tree gains "Row N" items per swipe; target appears at swipe N. */
  function scrollingDriver(targetAtSwipe: number): Driver & { swipes: () => number } {
    let swipeCount = 0;
    const page = (): UINode => {
      const children = [
        makeNode({ role: "text", text: `Page marker ${swipeCount}`, frame: { x: 0, y: 100, w: 300, h: 30 } }),
      ];
      if (swipeCount >= targetAtSwipe) {
        children.push(makeNode({ role: "button", label: "Deep Item", frame: { x: 0, y: 500, w: 300, h: 44 } }));
      }
      return makeNode({ role: "group", frame: { x: 0, y: 0, w: 400, h: 800 }, children });
    };
    return {
      device: { id: "fake", platform: "android", name: "Fake", state: "booted" },
      swipes: () => swipeCount,
      getTree: async () => page(),
      swipe: async () => {
        swipeCount++;
      },
      tap: async () => {},
      typeText: async () => {},
      pressButton: async () => {},
      screenshotPng: async () => Buffer.alloc(0),
      launchApp: async () => {},
      terminateApp: async () => {},
      dispose: async () => {},
    };
  }

  it("finds a target revealed after several swipes", async () => {
    const driver = scrollingDriver(3);
    const session = new DeviceSession(driver.device, driver);
    const result = await scrollUntilVisible(session, { label: "Deep Item" });
    expect(result.matches.length).toBe(1);
    expect(result.swipes).toBe(3);
    expect(result.exhausted).toBe(false);
  }, 15_000);

  it("returns immediately without swiping when already visible", async () => {
    const driver = scrollingDriver(0);
    const session = new DeviceSession(driver.device, driver);
    const result = await scrollUntilVisible(session, { label: "Deep Item" });
    expect(result.swipes).toBe(0);
    expect(driver.swipes()).toBe(0);
  });

  it("stops when the list stops changing (end reached)", async () => {
    // Driver whose tree never changes after the first swipe.
    let swipeCount = 0;
    const still = makeNode({
      role: "group",
      frame: { x: 0, y: 0, w: 400, h: 800 },
      children: [makeNode({ role: "text", text: "Static content", frame: { x: 0, y: 100, w: 300, h: 30 } })],
    });
    const driver: Driver = {
      device: { id: "fake", platform: "android", name: "Fake", state: "booted" },
      getTree: async () => structuredClone(still),
      swipe: async () => {
        swipeCount++;
      },
      tap: async () => {},
      typeText: async () => {},
      pressButton: async () => {},
      screenshotPng: async () => Buffer.alloc(0),
      launchApp: async () => {},
      terminateApp: async () => {},
      dispose: async () => {},
    };
    const session = new DeviceSession(driver.device, driver);
    const result = await scrollUntilVisible(session, { label: "Nope" });
    expect(result.exhausted).toBe(true);
    expect(swipeCount).toBe(1); // one probe swipe, then stop
  }, 15_000);
});
