import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { diffTrees, filterDiff, isEmptyDiff, renderDiff } from "../src/tree/diff.js";
import type { UINode } from "../src/tree/model.js";
import { normalizeAndroid } from "../src/tree/normalize-android.js";
import { normalizeIos, type WdaNode } from "../src/tree/normalize-ios.js";
import { assignRefs, RefMap } from "../src/tree/refs.js";
import { findText, queryTree, renderTree } from "../src/tree/render.js";
import { VolatilityTracker } from "../src/wait/volatility.js";

const fixture = (name: string) => readFileSync(join(__dirname, "fixtures", name), "utf8");

function iosTree(name: string, refMap: RefMap): UINode {
  const root = normalizeIos(JSON.parse(fixture(name)) as WdaNode);
  expect(root).not.toBeNull();
  assignRefs(root!, refMap);
  return root!;
}

function androidTree(name: string, refMap: RefMap): UINode {
  const root = normalizeAndroid(fixture(name));
  expect(root).not.toBeNull();
  assignRefs(root!, refMap);
  return root!;
}

describe("normalize-ios", () => {
  it("maps roles, drops invisible nodes, collapses wrappers", () => {
    const tree = iosTree("ios-loading.json", new RefMap());
    const rendered = renderTree(tree, { filter: "all" });
    expect(rendered).toContain('button "Load Data" #loadButton');
    expect(rendered).toContain("spinner");
    expect(rendered).not.toContain("Hidden helper");
    // Anonymous Window/Other wrappers collapsed: button sits shallow.
    const buttons = queryTree(tree, { role: "button" });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.identifier).toBe("loadButton");
  });
});

describe("normalize-android", () => {
  it("parses bounds, resource-ids, and clickable Views as buttons", () => {
    const tree = androidTree("android-loading.xml", new RefMap());
    const button = queryTree(tree, { role: "button" })[0]!;
    expect(button.identifier).toBe("loadButton");
    expect(button.frame).toEqual({ x: 340, y: 1100, w: 400, h: 130 });
    expect(findText(tree, "Loading")).not.toHaveLength(0);
  });
});

describe("refs", () => {
  it("keeps refs stable across snapshots for identifier-keyed nodes", () => {
    const refMap = new RefMap();
    const before = iosTree("ios-loading.json", refMap);
    const after = iosTree("ios-loaded.json", refMap);
    const btnBefore = queryTree(before, { identifier: "loadButton" })[0]!;
    const btnAfter = queryTree(after, { identifier: "loadButton" })[0]!;
    expect(btnBefore.ref).toBe(btnAfter.ref);
    // statusLabel text changed but the ref survives (identifier-based key).
    const statusBefore = queryTree(before, { identifier: "statusLabel" })[0]!;
    const statusAfter = queryTree(after, { identifier: "statusLabel" })[0]!;
    expect(statusBefore.ref).toBe(statusAfter.ref);
  });

  it("disambiguates duplicate keys deterministically", () => {
    const refMap = new RefMap();
    const tree = iosTree("ios-loaded.json", refMap);
    const cells = queryTree(tree, { role: "cell" });
    expect(cells).toHaveLength(2);
    expect(new Set(cells.map((c) => c.ref)).size).toBe(2);
  });
});

describe("diff", () => {
  it("reports appeared, disappeared, and changed nodes (iOS)", () => {
    const refMap = new RefMap();
    const before = iosTree("ios-loading.json", refMap);
    const after = iosTree("ios-loaded.json", refMap);
    const diff = diffTrees(before, after);

    const appearedText = diff.appeared.map((n) => n.label ?? n.identifier ?? n.role);
    expect(appearedText).toContain("Item one");
    expect(diff.disappeared.some((n) => n.identifier === "spinner")).toBe(true);

    const status = diff.changed.find((c) => c.node.identifier === "statusLabel");
    expect(status).toBeDefined();
    expect(status!.before.label ?? status!.before.text).toContain("Loading");
    expect(status!.after.label ?? status!.after.text).toContain("Welcome back");

    const button = diff.changed.find((c) => c.node.identifier === "loadButton");
    expect(button?.what).toContain("states");

    const rendered = renderDiff(diff);
    expect(rendered).toContain("Welcome back");
    expect(rendered).toContain("disappeared");
  });

  it("reports the same semantic changes on Android", () => {
    const refMap = new RefMap();
    const before = androidTree("android-loading.xml", refMap);
    const after = androidTree("android-loaded.xml", refMap);
    const diff = diffTrees(before, after);
    expect(diff.changed.some((c) => c.node.identifier === "statusLabel")).toBe(true);
    expect(diff.disappeared.some((n) => n.identifier === "spinner")).toBe(true);
    expect(diff.appeared.some((n) => n.text === "Item one")).toBe(true);
  });

  it("suppresses child lines when a parent appeared", () => {
    const refMap = new RefMap();
    const before = iosTree("ios-loading.json", refMap);
    const after = iosTree("ios-loaded.json", refMap);
    const rendered = renderDiff(diffTrees(before, after));
    // The list appeared with its cells; cells must not get their own "+" lines.
    expect(rendered).toContain("resultsList");
    expect(rendered).toContain("(with children)");
    expect(rendered).not.toMatch(/\+ cell "Item one"/);
  });

  it("ignores frame jitter under the threshold", () => {
    const refMap = new RefMap();
    const a = iosTree("ios-loading.json", refMap);
    const b = iosTree("ios-loading.json", refMap);
    b.children![0]!.frame.x += 1; // 1px jitter
    const diff = diffTrees(a, b);
    expect(isEmptyDiff(diff)).toBe(true);
  });
});

describe("volatility", () => {
  it("marks a ticking clock volatile and filters it from diffs", () => {
    const refMap = new RefMap();
    const tracker = new VolatilityTracker();

    // Simulate 4 polls where only the clock changes each time.
    let prev = iosTree("ios-loading.json", refMap);
    for (let minute = 42; minute < 46; minute++) {
      const raw = JSON.parse(fixture("ios-loading.json")) as WdaNode;
      const findClock = (n: WdaNode): WdaNode | null => {
        if (n.name === "clock") return n;
        for (const c of n.children ?? []) {
          const hit = findClock(c);
          if (hit) return hit;
        }
        return null;
      };
      findClock(raw)!.label = `9:${minute}`;
      const next = normalizeIos(raw)!;
      assignRefs(next, refMap);
      const diff = diffTrees(prev, next);
      tracker.update(diff);
      prev = next;
    }

    // Clock key: role "text" + identifier "clock".
    expect(tracker.isVolatile("text#clock")).toBe(true);

    // A significant change (status label) is NOT filtered out.
    const loaded = iosTree("ios-loaded.json", refMap);
    const finalDiff = filterDiff(diffTrees(prev, loaded), tracker.isVolatile);
    expect(finalDiff.changed.some((c) => c.node.identifier === "clock")).toBe(false);
    expect(finalDiff.changed.some((c) => c.node.identifier === "statusLabel")).toBe(true);
  });
});

describe("render", () => {
  it("interactive filter keeps buttons and text, drops empty groups", () => {
    const refMap = new RefMap();
    const tree = iosTree("ios-loading.json", refMap);
    const rendered = renderTree(tree, { filter: "interactive" });
    expect(rendered).toContain("Load Data");
    expect(rendered).toContain("Loading…");
    expect(rendered).not.toMatch(/^- group \[/m);
  });
});
