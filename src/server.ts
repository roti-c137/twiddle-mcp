import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { listAndroidDevices } from "./drivers/android/adb.js";
import { listSimulators } from "./drivers/ios/simctl.js";
import type { ButtonName } from "./drivers/types.js";
import { SessionManager, type DeviceSession } from "./session.js";
import { diffTrees, isEmptyDiff, renderDiff } from "./tree/diff.js";
import type { UINode } from "./tree/model.js";
import { describeNode, queryTree, renderTree, type Selector } from "./tree/render.js";
import { findAlertButton } from "./tree/alerts.js";
import { waitForIdle } from "./wait/idle.js";
import { sleep } from "./wait/poller.js";
import { scrollUntilVisible } from "./wait/scroll.js";
import { waitFor } from "./wait/wait-for.js";

const deviceParam = z
  .string()
  .optional()
  .describe("Device id from list_devices. Optional when exactly one device is booted.");

const selectorShape = z
  .object({
    role: z.string().optional().describe("Normalized role, e.g. button, text, textfield, cell"),
    label: z.string().optional().describe("Exact accessibility label / content-desc"),
    identifier: z.string().optional().describe("accessibilityIdentifier / resource-id (without package prefix)"),
    text: z.string().optional().describe("Exact visible text"),
    textContains: z.string().optional().describe("Case-insensitive substring of text or label"),
  })
  .optional();

function text(s: string) {
  return { content: [{ type: "text" as const, text: s }] };
}

function errorText(s: string) {
  return { content: [{ type: "text" as const, text: s }], isError: true };
}

/**
 * Resolve a tap/type target from ref | selector | coordinates against a
 * FRESH tree (refs from stale snapshots re-resolve by identity key).
 * Returns null with a structured message when the target is gone/ambiguous.
 */
async function resolveTarget(
  session: DeviceSession,
  args: { ref?: string; selector?: Selector; x?: number; y?: number; scroll?: boolean },
): Promise<{ x: number; y: number; node?: UINode; scrolled?: number } | { error: string }> {
  if (args.x !== undefined && args.y !== undefined) return { x: args.x, y: args.y };

  const snap = await session.snapshot();
  let node: UINode | undefined;
  let scrolled = 0;

  if (args.ref) {
    node = snap.byRef.get(args.ref);
    if (!node) {
      return {
        error:
          `Element [ref=${args.ref}] is no longer on screen.\n\nCurrent UI:\n` +
          renderTree(snap.tree),
      };
    }
  } else if (args.selector) {
    let matches = queryTree(snap.tree, args.selector);
    if (matches.length === 0 && args.scroll) {
      const search = await scrollUntilVisible(session, args.selector);
      matches = search.matches;
      scrolled = search.swipes;
      if (matches.length === 0) {
        return {
          error:
            `No element matches the selector after scrolling ${search.swipes} time(s)` +
            `${search.exhausted ? " (reached the end of the scrollable content)" : ""}.\n\nCurrent UI:\n` +
            renderTree((session.latest ?? snap).tree),
        };
      }
    }
    if (matches.length === 0) {
      return { error: `No element matches the selector.\n\nCurrent UI:\n` + renderTree(snap.tree) };
    }
    if (matches.length > 1) {
      return {
        error:
          `Selector is ambiguous — ${matches.length} matches:\n` +
          matches.map((m) => `  ${describeNode(m)}`).join("\n") +
          `\nRefine the selector or use a ref.`,
      };
    }
    node = matches[0];
  } else {
    return { error: "Provide ref, selector, or x/y coordinates." };
  }

  return { x: node!.frame.x + node!.frame.w / 2, y: node!.frame.y + node!.frame.h / 2, node, scrolled };
}

/** One settle-poll after an action so the agent sees what changed. */
async function actionDiff(session: DeviceSession): Promise<string> {
  const before = session.latest;
  await sleep(350);
  const after = await session.snapshot();
  const diff = before ? diffTrees(before.tree, after.tree) : after.diff;
  return renderDiff(diff);
}

export function createServer(): McpServer {
  const server = new McpServer({ name: "twiddle-mcp", version: "0.1.0" });
  const sessions = new SessionManager();

  // ── Verify primitives ────────────────────────────────────────────────

  server.registerTool(
    "wait_for",
    {
      description:
        "BLOCK until text or an element appears (or disappears with state:'gone') — use this instead of screenshot+sleep loops. " +
        "Returns immediately when the condition is met, with elapsed time and a semantic diff of what changed. " +
        "On timeout it returns matched:false plus the current UI tree (never throws) so you can see what IS on screen.",
      inputSchema: {
        device: deviceParam,
        text: z.string().optional().describe("Substring to wait for anywhere on screen"),
        selector: selectorShape,
        state: z.enum(["visible", "gone"]).optional().describe("Default 'visible'"),
        timeoutMs: z.number().optional().describe("Default 15000, max 120000"),
      },
    },
    async (args) => {
      if (!args.text && !args.selector) return errorText("Provide `text` and/or `selector`.");
      const session = await sessions.get(args.device);
      const result = await waitFor(session, args);
      const header = result.matched
        ? `MATCHED in ${result.elapsedMs}ms: ${result.matches.map(describeNode).join(", ") || "condition met"}`
        : `TIMEOUT after ${result.elapsedMs}ms — condition not met.`;
      return text(`${header}\n\nChanges while waiting:\n${result.diff}\n\nCurrent UI:\n${result.snapshot}`);
    },
  );

  server.registerTool(
    "wait_for_idle",
    {
      description:
        "BLOCK until the UI stops changing (animations/loads settled). Volatile elements like clocks and spinners marked noisy are ignored. Use after navigation before reading the screen.",
      inputSchema: {
        device: deviceParam,
        quietMs: z.number().optional().describe("Quiet window, default 500ms"),
        timeoutMs: z.number().optional().describe("Default 15000, max 120000"),
      },
    },
    async (args) => {
      const session = await sessions.get(args.device);
      const result = await waitForIdle(session, args);
      const header = result.idle
        ? `IDLE after ${result.elapsedMs}ms (quiet for ${result.lastChangeMs}ms)`
        : `STILL CHANGING after ${result.elapsedMs}ms (timeout).`;
      return text(`${header}\n\nCurrent UI:\n${result.snapshot}`);
    },
  );

  server.registerTool(
    "get_ui_tree",
    {
      description:
        "Get the current accessibility tree as structured text with [ref=eN] markers usable in tap/type_text. Much cheaper and more precise than a screenshot.",
      inputSchema: {
        device: deviceParam,
        filter: z.enum(["interactive", "all"]).optional().describe("Default 'interactive'"),
      },
    },
    async (args) => {
      const session = await sessions.get(args.device);
      const snap = await session.snapshot();
      return text(renderTree(snap.tree, { filter: args.filter ?? "interactive" }));
    },
  );

  server.registerTool(
    "ui_diff",
    {
      description:
        "Semantic diff of the current UI vs a previous snapshot (default: the last one this server took). Answers 'what changed?' without comparing screenshots.",
      inputSchema: {
        device: deviceParam,
        sinceSnapshotId: z.number().optional().describe("Snapshot id to diff against (server keeps the last 5)"),
      },
    },
    async (args) => {
      const session = await sessions.get(args.device);
      const base = args.sinceSnapshotId
        ? session.snapshots.find((s) => s.id === args.sinceSnapshotId)
        : session.latest;
      if (!base) return errorText("No prior snapshot to diff against — call get_ui_tree first.");
      const current = await session.snapshot();
      const diff = diffTrees(base.tree, current.tree);
      return text(`Diff vs snapshot #${base.id}:\n${renderDiff(diff)}\n\n(current snapshot id: #${current.id})`);
    },
  );

  // ── Driver surface ───────────────────────────────────────────────────

  server.registerTool(
    "list_devices",
    {
      description:
        "List iOS simulators and Android emulators/devices. Booted devices first; use the returned id with every other tool.",
      inputSchema: {},
    },
    async () => {
      const [ios, android] = await Promise.all([listSimulators(), listAndroidDevices()]);
      const all = [...ios, ...android].sort((a, b) =>
        a.state === b.state ? 0 : a.state === "booted" ? -1 : 1,
      );
      if (all.length === 0) {
        return errorText("No devices found. Check that Xcode (xcrun simctl) and/or the Android SDK (adb) are installed.");
      }
      const lines = all.map(
        (d) =>
          `${d.state === "booted" ? "● " : "  "}${d.platform} ${d.name}${d.osVersion ? ` (${d.osVersion})` : ""} — id: ${d.id} [${d.state}]`,
      );
      return text(lines.join("\n"));
    },
  );

  server.registerTool(
    "launch_app",
    {
      description: "Launch an app by iOS bundle id or Android package name.",
      inputSchema: {
        device: deviceParam,
        appId: z.string().describe("Bundle id (com.example.App) or package name (com.example.app)"),
        relaunch: z.boolean().optional().describe("Terminate first if already running"),
      },
    },
    async (args) => {
      const session = await sessions.get(args.device);
      await session.driver.launchApp(args.appId, args.relaunch);
      return text(`Launched ${args.appId}. Changes:\n${await actionDiff(session)}`);
    },
  );

  server.registerTool(
    "terminate_app",
    {
      description: "Terminate a running app.",
      inputSchema: { device: deviceParam, appId: z.string() },
    },
    async (args) => {
      const session = await sessions.get(args.device);
      await session.driver.terminateApp(args.appId);
      return text(`Terminated ${args.appId}.`);
    },
  );

  server.registerTool(
    "tap",
    {
      description:
        "Tap an element by [ref=eN] from get_ui_tree/wait_for, by selector, or by x/y. Refs re-resolve against the live tree; if the element is gone you get the current tree instead of a blind tap. With scroll:true, a selector that isn't on screen is searched for by scrolling through the content first. Returns a mini-diff of what the tap changed.",
      inputSchema: {
        device: deviceParam,
        ref: z.string().optional(),
        selector: selectorShape,
        x: z.number().optional(),
        y: z.number().optional(),
        scroll: z.boolean().optional().describe("Scroll to find the selector if it's not currently visible"),
      },
    },
    async (args) => {
      const session = await sessions.get(args.device);
      const target = await resolveTarget(session, args);
      if ("error" in target) return errorText(target.error);
      await session.driver.tap(target.x, target.y);
      const what = target.node ? describeNode(target.node) : `(${target.x}, ${target.y})`;
      const scrollNote = target.scrolled ? ` (after scrolling ${target.scrolled}×)` : "";
      return text(`Tapped ${what}${scrollNote}. Changes:\n${await actionDiff(session)}`);
    },
  );

  server.registerTool(
    "type_text",
    {
      description: "Type text into the focused field (optionally tap a field first via ref/selector). submit presses Enter/Return.",
      inputSchema: {
        device: deviceParam,
        text: z.string(),
        ref: z.string().optional().describe("Field to tap before typing"),
        selector: selectorShape,
        submit: z.boolean().optional(),
      },
    },
    async (args) => {
      const session = await sessions.get(args.device);
      if (args.ref || args.selector) {
        const target = await resolveTarget(session, args);
        if ("error" in target) return errorText(target.error);
        await session.driver.tap(target.x, target.y);
        await sleep(300); // keyboard focus
      }
      await session.driver.typeText(args.text, args.submit);
      return text(`Typed ${JSON.stringify(args.text)}. Changes:\n${await actionDiff(session)}`);
    },
  );

  server.registerTool(
    "swipe",
    {
      description: "Swipe in a direction (from screen center) or between explicit points.",
      inputSchema: {
        device: deviceParam,
        direction: z.enum(["up", "down", "left", "right"]).optional(),
        from: z.object({ x: z.number(), y: z.number() }).optional(),
        to: z.object({ x: z.number(), y: z.number() }).optional(),
        durationMs: z.number().optional().describe("Default 300"),
      },
    },
    async (args) => {
      const session = await sessions.get(args.device);
      let from = args.from;
      let to = args.to;
      if (!from || !to) {
        if (!args.direction) return errorText("Provide direction, or from+to points.");
        const snap = session.latest ?? (await session.snapshot());
        const { w, h } = snap.tree.frame;
        const cx = w / 2 || 200;
        const cy = h / 2 || 400;
        const d = Math.min(cx, cy) * 0.8;
        const deltas = { up: [0, -d], down: [0, d], left: [-d, 0], right: [d, 0] } as const;
        const [dx, dy] = deltas[args.direction];
        from = { x: cx - dx / 2, y: cy - dy / 2 };
        to = { x: cx + dx / 2, y: cy + dy / 2 };
      }
      await session.driver.swipe(from, to, args.durationMs ?? 300);
      return text(`Swiped. Changes:\n${await actionDiff(session)}`);
    },
  );

  server.registerTool(
    "press_button",
    {
      description: "Press a device button (home, back [Android], volumeUp, volumeDown, enter).",
      inputSchema: {
        device: deviceParam,
        button: z.enum(["home", "back", "volumeUp", "volumeDown", "enter"]),
      },
    },
    async (args) => {
      const session = await sessions.get(args.device);
      await session.driver.pressButton(args.button as ButtonName);
      return text(`Pressed ${args.button}. Changes:\n${await actionDiff(session)}`);
    },
  );

  server.registerTool(
    "handle_alert",
    {
      description:
        "Accept or dismiss a blocking alert/dialog (system permission prompts, 'Open in …?' sheets, in-app modals). Finds the right button from the current UI tree — no coordinates needed. Use buttonText for a specific button. Returns what was tapped and what changed; if no alert is present you get the current tree.",
      inputSchema: {
        device: deviceParam,
        action: z.enum(["accept", "dismiss"]).optional().describe("Default 'dismiss' (the safe choice)"),
        buttonText: z.string().optional().describe("Tap this specific button instead of the action vocabulary"),
      },
    },
    async (args) => {
      const session = await sessions.get(args.device);
      const snap = await session.snapshot();
      const action = args.action ?? "dismiss";
      const match = findAlertButton(snap.tree, action, args.buttonText);
      if (!match) {
        return errorText(
          `No alert button found${args.buttonText ? ` matching ${JSON.stringify(args.buttonText)}` : ` for "${action}"`}.\n\nCurrent UI:\n` +
            renderTree(snap.tree),
        );
      }
      const { ref } = match.button;
      // Two hazards an agent hits that a human never does:
      // 1. We can catch the dialog mid-entrance-animation, so a captured
      //    frame is stale by tap time — settle first, and re-resolve fresh
      //    coordinates on every attempt.
      // 2. System dialogs drop taps inside their tap-jacking cooldown —
      //    back off between retries.
      const settleDeadline = Date.now() + 2_000;
      let prev = snap;
      while (Date.now() < settleDeadline) {
        await sleep(200);
        const next = await session.snapshot();
        if (isEmptyDiff(diffTrees(prev.tree, next.tree))) break;
        prev = next;
      }
      const RETRY_DELAYS = [400, 1_500, 2_500];
      let attempts = 0;
      let dismissed = false;
      for (const delay of RETRY_DELAYS) {
        await sleep(delay);
        const fresh = session.latest!.byRef.get(ref) ?? (await session.snapshot()).byRef.get(ref);
        if (!fresh) {
          dismissed = true;
          break;
        }
        attempts++;
        await session.driver.tap(fresh.frame.x + fresh.frame.w / 2, fresh.frame.y + fresh.frame.h / 2);
        await sleep(650);
        dismissed = !(await session.snapshot()).byRef.has(ref);
        if (dismissed) break;
      }
      const others = match.candidates
        .filter((b) => b.ref !== ref)
        .map(describeNode)
        .join(", ");
      const retryNote = attempts > 1 ? ` (needed ${attempts} taps — dialog tap-cooldown)` : "";
      if (!dismissed) {
        return errorText(
          `Tapped ${describeNode(match.button)} ${attempts}× but the dialog is still on screen.\n\nCurrent UI:\n` +
            renderTree(session.latest!.tree),
        );
      }
      return text(
        `Tapped ${describeNode(match.button)}${retryNote}${others ? ` (other buttons were: ${others})` : ""}. Changes:\n${await actionDiff(session)}`,
      );
    },
  );

  server.registerTool(
    "screenshot",
    {
      description:
        "PNG screenshot — the fallback for purely visual checks (colors, images, layout polish). For text/structure, prefer get_ui_tree or wait_for: cheaper and more precise.",
      inputSchema: { device: deviceParam },
    },
    async (args) => {
      const session = await sessions.get(args.device);
      const png = await session.driver.screenshotPng();
      return {
        content: [{ type: "image" as const, data: png.toString("base64"), mimeType: "image/png" }],
      };
    },
  );

  return server;
}
