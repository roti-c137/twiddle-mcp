/**
 * Mechanism benchmark — no LLM involved. Drives each MCP server over stdio
 * through the SAME task an agent would perform, following each tool's
 * canonical usage pattern, and measures the mechanism costs that dominate
 * real agent runs:
 *
 *   turns          — agent turns required (each tool result forces an LLM
 *                    round trip before the next call)
 *   toolMs         — measured wall-clock inside tool calls
 *   contextBytes   — measured bytes of tool results pushed into the context
 *   estTotalMs     — toolMs + turns × TURN_OVERHEAD_MS (documented model of
 *                    LLM round-trip latency between tool calls)
 *
 * Task: relaunch dev.mobileverify.demo, tap "Load Data", verify the async
 * result ("Welcome back, Tyler", ~2s later) is on screen. Run N times each.
 *
 * Canonical patterns:
 *   mobile-verify-mcp  tap(selector) → wait_for(text)                  [blocking]
 *   mobile-mcp         list_elements → click(x,y) → poll list_elements [1 poll/turn]
 *   maestro-mcp        run(launch+tap+assertVisible flow)              [blocking, 1 turn]
 *   baseline-adb       screenshot → tap → poll screenshot              [1 shot/turn]
 *
 * The complementary agent-level benchmark (bench/run.mjs) measures the same
 * tasks end-to-end through headless `claude -p` sessions.
 */
import { spawn, execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const RUNS = Number(process.argv.includes("--runs") ? process.argv[process.argv.indexOf("--runs") + 1] : 5);
const TURN_OVERHEAD_MS = 3_000;
const APP = "dev.mobileverify.demo";
const TARGET = "Welcome back, Tyler";
const TARGET_NEG = "Sync Complete"; // never appears — the failure-quality task
const SERIAL = "emulator-5554";

// ── tiny MCP stdio client ────────────────────────────────────────────────
function mcpClient(command, args) {
  const proc = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
  const rl = createInterface({ input: proc.stdout });
  const pending = new Map();
  let nextId = 1;
  rl.on("line", (line) => {
    try {
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    } catch {}
  });
  const rpc = (method, params, timeoutMs = 240_000) => {
    const id = nextId++;
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
      pending.set(id, (m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  };
  return {
    async init() {
      await rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "bench", version: "0" },
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    },
    /** Returns {text, bytes, ms}. Counts base64 images at full size (that's what enters context). */
    async call(name, args = {}) {
      const t0 = Date.now();
      const res = await rpc("tools/call", { name, arguments: args });
      const content = res.result?.content ?? [];
      let text = "";
      let bytes = 0;
      for (const c of content) {
        if (c.type === "text") {
          text += c.text;
          bytes += Buffer.byteLength(c.text);
        } else if (c.type === "image") {
          bytes += c.data?.length ?? 0;
        }
      }
      if (res.error) text += JSON.stringify(res.error);
      return { text, bytes, ms: Date.now() - t0 };
    },
    kill: () => proc.kill(),
  };
}

const relaunch = () => {
  execFileSync("adb", ["-s", SERIAL, "logcat", "-c"]); // reset ground-truth channel
  execFileSync("adb", ["-s", SERIAL, "shell", "am", "force-stop", APP]);
  execFileSync("adb", ["-s", SERIAL, "shell", "monkey", "-p", APP, "-c", "android.intent.category.LAUNCHER", "1"], { stdio: "ignore" });
};
/**
 * Kill any uiautomator2 instrumentation left behind by a contender —
 * `uiautomator dump` (and the next contender) can't run while another
 * process holds the device's UiAutomation connection.
 */
const cleanupInstrumentation = () => {
  // Maestro's driver (dev.mobile.maestro) stays resident after `maestro mcp`
  // exits and silently holds UiAutomation, breaking every other tool.
  for (const pkg of [
    "io.appium.uiautomator2.server",
    "io.appium.uiautomator2.server.test",
    "dev.mobile.maestro",
    "dev.mobile.maestro.test",
  ]) {
    try {
      execFileSync("adb", ["-s", SERIAL, "shell", "am", "force-stop", pkg]);
    } catch {}
  }
};

/**
 * Ground truth, checked AFTER the contender's flow ends and instrumentation
 * is killed (the demo app's status label persists until relaunch, so a
 * post-hoc check is valid). NOT charged to any contender.
 */
const groundTruth = () => {
  // The demo app logs status transitions; logcat is an independent channel
  // that no contender's automation stack can interfere with.
  try {
    const log = execFileSync("adb", ["-s", SERIAL, "logcat", "-d", "-s", "MobileVerifyDemo:I"], {
      encoding: "utf8", timeout: 10_000, maxBuffer: 4 * 1024 * 1024,
    });
    return log.includes(`status=${TARGET}`);
  } catch {
    return false;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const centerFromBounds = (text) => {
  // mobile-mcp: "Found these elements on screen: [{...,"label":"loadButton",
  // "coordinates":{"x":..,"y":..,"width":..,"height":..}}, ...]"
  const start = text.indexOf("[");
  if (start < 0) return null;
  try {
    const elements = JSON.parse(text.slice(start));
    const el = elements.find((e) => e.label === "loadButton" || e.text === "Load Data");
    if (!el?.coordinates) return null;
    const { x, y, width, height } = el.coordinates;
    return { x: x + width / 2, y: y + height / 2 };
  } catch {
    return null;
  }
};

// ── contender flows: return {turns, toolMs, contextBytes, verified} ─────
const FLOWS = {
  "mobile-verify-mcp": async () => {
    const c = mcpClient("node", [new URL("../dist/index.js", import.meta.url).pathname]);
    await c.init();
    try {
      relaunch();
      let turns = 0, toolMs = 0, bytes = 0;
      const tap = await c.call("tap", { device: SERIAL, selector: { text: "Load Data" } });
      turns++; toolMs += tap.ms; bytes += tap.bytes;
      const wait = await c.call("wait_for", { device: SERIAL, text: TARGET, timeoutMs: 15000 });
      turns++; toolMs += wait.ms; bytes += wait.bytes;
      return { turns, toolMs, contextBytes: bytes, selfVerified: wait.text.startsWith("MATCHED") };
    } finally {
      c.kill();
    }
  },

  "mobile-mcp": async () => {
    const c = mcpClient("npx", ["-y", "@mobilenext/mobile-mcp@latest"]);
    await c.init();
    try {
      relaunch();
      await sleep(1500); // give the activity time to render (list_elements has no wait)
      let turns = 0, toolMs = 0, bytes = 0;
      let coords = null;
      for (let attempt = 0; attempt < 3 && !coords; attempt++) {
        const list = await c.call("mobile_list_elements_on_screen", { device: SERIAL });
        turns++; toolMs += list.ms; bytes += list.bytes;
        coords = centerFromBounds(list.text);
        if (!coords) await sleep(TURN_OVERHEAD_MS);
      }
      if (!coords) return { turns, toolMs, contextBytes: bytes, selfVerified: false };
      const tap = await c.call("mobile_click_on_screen_at_coordinates", { device: SERIAL, x: coords.x, y: coords.y });
      turns++; toolMs += tap.ms; bytes += tap.bytes;
      // canonical agent pattern: re-list once per turn until the text shows up
      for (let i = 0; i < 10; i++) {
        const poll = await c.call("mobile_list_elements_on_screen", { device: SERIAL });
        turns++; toolMs += poll.ms; bytes += poll.bytes;
        if (poll.text.includes(TARGET)) return { turns, toolMs, contextBytes: bytes, selfVerified: true };
        await sleep(TURN_OVERHEAD_MS); // the LLM round trip IS the poll interval
      }
      return { turns, toolMs, contextBytes: bytes, selfVerified: false };
    } finally {
      c.kill();
    }
  },

  "maestro-mcp": async () => {
    const c = mcpClient("maestro", ["mcp"]);
    await c.init();
    try {
      relaunch();
      let turns = 0, toolMs = 0, bytes = 0;
      await sleep(1000); // parity with other contenders' render wait
      const flow = [
        `appId: ${APP}`,
        "---",
        `- tapOn: "Load Data"`,
        `- assertVisible: "${TARGET}"`,
      ].join("\n");
      const run = await c.call("run", { device_id: SERIAL, yaml: flow });
      turns++; toolMs += run.ms; bytes += run.bytes;
      const passed = /completed successfully|passed|"status"\s*:\s*"(success|passed)"/i.test(run.text) || !/fail|error/i.test(run.text);
      return { turns, toolMs, contextBytes: bytes, selfVerified: passed, debugText: run.text.slice(0, 400) };
    } finally {
      c.kill();
    }
  },

  "baseline-adb": async () => {
    // Today's default: simctl/adb screenshots + sleeps via Bash. Each look
    // at the screen is a full screenshot into context + an LLM turn.
    cleanupInstrumentation(); // pure-adb contender; nothing may hold UiAutomation
    relaunch();
    await sleep(1500);
    let turns = 0, toolMs = 0, bytes = 0;
    const screenshot = () => {
      const t0 = Date.now();
      const png = execFileSync("adb", ["-s", SERIAL, "exec-out", "screencap", "-p"], {
        maxBuffer: 32 * 1024 * 1024, timeout: 15_000,
      });
      toolMs += Date.now() - t0;
      bytes += Math.ceil(png.length * (4 / 3)); // base64 as it enters context
      turns++;
    };
    screenshot(); // look at the screen to find the button
    const t0 = Date.now();
    execFileSync("adb", ["-s", SERIAL, "shell", "uiautomator", "dump", "/sdcard/d.xml"], { timeout: 15_000 });
    const xml = execFileSync("adb", ["-s", SERIAL, "shell", "cat", "/sdcard/d.xml"], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
    const m = xml.match(/content-desc="loadButton"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/) ??
      xml.match(/text="Load Data"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if (!m) return { turns, toolMs, contextBytes: bytes, verified: false };
    execFileSync("adb", ["-s", SERIAL, "shell", "input", "tap", String((+m[1] + +m[3]) / 2), String((+m[2] + +m[4]) / 2)]);
    toolMs += Date.now() - t0;
    turns++; // the tap turn
    // The real agent reads the screenshot with vision (no extra tool cost);
    // we stand in for its eyes with a dump, charging only the screenshot.
    const eyesSeeTarget = () => {
      try {
        return execFileSync("adb", ["-s", SERIAL, "logcat", "-d", "-s", "MobileVerifyDemo:I"],
          { encoding: "utf8", timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }).includes(`status=${TARGET}`);
      } catch { return false; }
    };
    for (let i = 0; i < 10; i++) {
      await sleep(TURN_OVERHEAD_MS); // agent thinks, then looks again
      screenshot();
      if (eyesSeeTarget()) return { turns, toolMs, contextBytes: bytes, selfVerified: true };
    }
    return { turns, toolMs, contextBytes: bytes, selfVerified: false };
  },
};

// ── failure-quality flows: is "Sync Complete" on screen? (it never is) ──
// Measures turns/time to a CORRECT negative + how much screen state the
// agent has when concluding (infoBytes: what it can reason over on failure).
const FLOWS_NEG = {
  "mobile-verify-mcp": async () => {
    const c = mcpClient("node", [new URL("../dist/index.js", import.meta.url).pathname]);
    await c.init();
    try {
      relaunch();
      const wait = await c.call("wait_for", { device: SERIAL, text: TARGET_NEG, timeoutMs: 10000 });
      return {
        turns: 1, toolMs: wait.ms, contextBytes: wait.bytes,
        selfVerified: wait.text.startsWith("TIMEOUT"),
        infoBytes: wait.text.includes("Current UI") ? Buffer.byteLength(wait.text.split("Current UI:")[1] ?? "") : 0,
      };
    } finally { c.kill(); }
  },
  "mobile-mcp": async () => {
    const c = mcpClient("npx", ["-y", "@mobilenext/mobile-mcp@latest"]);
    await c.init();
    try {
      relaunch();
      await sleep(1500);
      let turns = 0, toolMs = 0, bytes = 0, lastList = "";
      for (let i = 0; i < 3; i++) { // canonical: ~3 polls then conclude
        const poll = await c.call("mobile_list_elements_on_screen", { device: SERIAL });
        turns++; toolMs += poll.ms; bytes += poll.bytes; lastList = poll.text;
        if (i < 2) await sleep(TURN_OVERHEAD_MS);
      }
      return { turns, toolMs, contextBytes: bytes, selfVerified: !lastList.includes(TARGET_NEG), infoBytes: Buffer.byteLength(lastList) };
    } finally { c.kill(); }
  },
  "maestro-mcp": async () => {
    const c = mcpClient("maestro", ["mcp"]);
    await c.init();
    try {
      relaunch();
      await sleep(1000);
      const flow = [`appId: ${APP}`, "---", `- extendedWaitUntil:`, `    visible: "${TARGET_NEG}"`, `    timeout: 10000`].join("\n");
      const run = await c.call("run", { device_id: SERIAL, yaml: flow });
      const failed = /fail|error|not found|assertion/i.test(run.text) && !/"success"\s*:\s*true/i.test(run.text);
      return { turns: 1, toolMs: run.ms, contextBytes: run.bytes, selfVerified: failed, infoBytes: Buffer.byteLength(run.text), debugText: run.text.slice(0, 300) };
    } finally { c.kill(); }
  },
  "baseline-adb": async () => {
    cleanupInstrumentation();
    relaunch();
    await sleep(1500);
    let turns = 0, toolMs = 0, bytes = 0;
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      const png = execFileSync("adb", ["-s", SERIAL, "exec-out", "screencap", "-p"], { maxBuffer: 32 * 1024 * 1024, timeout: 15_000 });
      toolMs += Date.now() - t0;
      bytes += Math.ceil(png.length * (4 / 3));
      turns++;
      if (i < 2) await sleep(TURN_OVERHEAD_MS);
    }
    return { turns, toolMs, contextBytes: bytes, selfVerified: true, infoBytes: Math.ceil(bytes / 3) };
  },
};

// ── run matrix ───────────────────────────────────────────────────────────
const results = [];
const MATRICES = [["async-content", FLOWS, true], ["never-appears", FLOWS_NEG, false]];
for (const [taskId, flows, checkGroundTruth] of MATRICES) {
for (const [name, flow] of Object.entries(flows)) {
  for (let run = 1; run <= RUNS; run++) {
    process.stderr.write(`▸ ${taskId} / ${name} run ${run}…`);
    try {
      cleanupInstrumentation();
      const r = await flow();
      r.verified = Boolean(r.selfVerified) && (!checkGroundTruth || groundTruth());
      r.estTotalMs = r.toolMs + r.turns * TURN_OVERHEAD_MS;
      results.push({ contender: name, task: taskId, run, ...r });
      process.stderr.write(` ${r.verified ? "verified" : "FAILED"} turns=${r.turns} tool=${r.toolMs}ms ctx=${Math.round(r.contextBytes / 1024)}KB est=${Math.round(r.estTotalMs / 1000)}s\n`);
    } catch (err) {
      results.push({ contender: name, task: taskId, run, verified: false, error: String(err.message).slice(0, 200) });
      process.stderr.write(` ERROR ${String(err.message).slice(0, 80)}\n`);
    }
    writeFileSync(new URL("./results/mechanism.json", import.meta.url).pathname, JSON.stringify(results, null, 2));
  }
}
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
for (const [taskId, flows] of MATRICES) {
  console.log(`\nTask: ${taskId} · ${RUNS} runs · turn overhead model ${TURN_OVERHEAD_MS / 1000}s`);
  console.log("contender            verified  med turns  med tool-ms  med ctx-KB  med est-total  info-on-answer-B");
  for (const name of Object.keys(flows)) {
    const rs = results.filter((r) => r.contender === name && r.task === taskId);
    const ok = rs.filter((r) => r.verified);
    const f = (k, scale = 1) => (ok.length && ok[0][k] !== undefined ? Math.round(median(ok.map((r) => r[k] ?? 0)) / scale) : "—");
    console.log(
      `${name.padEnd(20)} ${String(ok.length + "/" + rs.length).padEnd(9)} ${String(f("turns")).padEnd(10)} ` +
        `${String(f("toolMs")).padEnd(12)} ${String(f("contextBytes", 1024)).padEnd(11)} ${String(f("estTotalMs", 1000) + "s").padEnd(14)} ${f("infoBytes")}`,
    );
  }
}
