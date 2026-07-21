import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { execa, type ResultPromise } from "execa";
import { HttpClient } from "../http.js";

const WDA_PORT = 8100;
// The runner installed on the simulator by `xcodebuild ... WebDriverAgentRunner`.
const WDA_RUNNER_BUNDLE_ID = "com.facebook.WebDriverAgentRunner.xctrunner";

export interface WdaSession {
  client: HttpClient;
  sessionId: string;
  xcodebuildProc: ResultPromise | null;
}

function wdaProjectPath(): string {
  const require = createRequire(import.meta.url);
  const pkgJson = require.resolve("appium-webdriveragent/package.json");
  return join(dirname(pkgJson), "WebDriverAgent.xcodeproj");
}

const DERIVED_DATA = join(homedir(), ".cache", "twiddle-mcp", "wda-derived-data");

async function status(client: HttpClient): Promise<boolean> {
  try {
    await client.json("GET", "/status", undefined, 1_500);
    return true;
  } catch {
    return false;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/**
 * One real source read. /status is NOT enough to prove a reused WDA works: a
 * WDA left running by a dead twiddle-mcp process (SIGKILL, no dispose) keeps
 * answering /status while its session/automation state is stale, so the first
 * poll read hangs. This is the source read the poller actually uses.
 */
async function checkSource(client: HttpClient): Promise<void> {
  await client.json("GET", "/source?format=json", undefined, 15_000);
}

/** Terminate the WDA runner on the simulator so a broken server can be rebuilt. */
async function shutdownWda(udid: string): Promise<void> {
  await execa("xcrun", ["simctl", "terminate", udid, WDA_RUNNER_BUNDLE_ID], { reject: false });
}

/**
 * Build/launch WDA and poll /status until healthy. First-ever run compiles WDA
 * (~1-3 min); later runs reuse cached DerivedData and start in ~10-20s. Wrapped
 * in an object because ResultPromise is itself a Promise and would otherwise be
 * flattened by the async return.
 */
async function bootstrap(
  udid: string,
  client: HttpClient,
  onProgress?: (message: string) => void,
): Promise<{ proc: ResultPromise }> {
  onProgress?.("Starting WebDriverAgent (first run compiles it — may take a few minutes)…");
  const xcodebuildProc = execa(
    "xcodebuild",
    [
      "-project", wdaProjectPath(),
      "-scheme", "WebDriverAgentRunner",
      "-destination", `id=${udid}`,
      "-derivedDataPath", DERIVED_DATA,
      `USE_PORT=${WDA_PORT}`,
      "COMPILER_INDEX_STORE_ENABLE=NO",
      "test",
    ],
    { reject: false },
  );

  const deadline = Date.now() + 300_000; // first build can be slow
  while (!(await status(client))) {
    if (xcodebuildProc.exitCode !== undefined && xcodebuildProc.exitCode !== null) {
      const out = await xcodebuildProc;
      throw new Error(
        `xcodebuild exited before WDA became healthy (code ${out.exitCode}). Last output:\n` +
          String(out.stdout).split("\n").slice(-15).join("\n"),
      );
    }
    if (Date.now() > deadline) {
      xcodebuildProc.kill();
      throw new Error("WebDriverAgent did not become healthy within 5 minutes.");
    }
    await sleep(500);
  }
  onProgress?.("WebDriverAgent is up.");
  return { proc: xcodebuildProc };
}

async function createSession(client: HttpClient): Promise<string> {
  const created = await client.json<{ sessionId?: string; value: { sessionId?: string } }>(
    "POST",
    "/session",
    { capabilities: { alwaysMatch: {}, firstMatch: [{}] } },
    30_000,
  );
  const sessionId = created.value.sessionId ?? created.sessionId;
  if (!sessionId) throw new Error("WDA did not return a sessionId");
  return sessionId;
}

/**
 * Ensure WebDriverAgent is running on the given simulator and can actually
 * serve the source tree, then return a session. A healthy running WDA is
 * reused; an orphaned one (answers /status, dead source) is torn down and
 * rebuilt once. If the tree is still unreadable after that, the underlying
 * error propagates to the caller.
 */
export async function ensureWda(
  udid: string,
  onProgress?: (message: string) => void,
): Promise<WdaSession> {
  const client = new HttpClient(`http://127.0.0.1:${WDA_PORT}`);

  let xcodebuildProc: ResultPromise | null = null;
  if (!(await status(client))) {
    xcodebuildProc = (await bootstrap(udid, client, onProgress)).proc;
  }
  try {
    const sessionId = await createSession(client);
    await checkSource(client);
    return { client, sessionId, xcodebuildProc };
  } catch {
    onProgress?.("Reused WebDriverAgent is unresponsive — restarting it…");
    xcodebuildProc?.kill();
    await shutdownWda(udid);
    xcodebuildProc = (await bootstrap(udid, client, onProgress)).proc;
    const sessionId = await createSession(client);
    await checkSource(client);
    return { client, sessionId, xcodebuildProc };
  }
}

/** Session-less full-tree fetch — the poller's hot path. */
export async function wdaSource(session: WdaSession): Promise<unknown> {
  const res = await session.client.json<{ value: unknown }>("GET", "/source?format=json", undefined, 3_000);
  return res.value;
}

export async function wdaActions(session: WdaSession, actions: unknown): Promise<void> {
  await session.client.json("POST", `/session/${session.sessionId}/actions`, actions, 15_000);
}

export async function wdaKeys(session: WdaSession, text: string): Promise<void> {
  await session.client.json("POST", `/session/${session.sessionId}/wda/keys`, { value: [...text] }, 15_000);
}

export async function wdaPressButton(session: WdaSession, name: string): Promise<void> {
  await session.client.json("POST", `/session/${session.sessionId}/wda/pressButton`, { name }, 10_000);
}

export async function stopWda(session: WdaSession): Promise<void> {
  try {
    await session.client.json("DELETE", `/session/${session.sessionId}`, undefined, 2_000);
  } catch {
    // already gone
  }
  await session.client.close();
  // Only tear down WDA if we started it. A reused, healthy WDA is left running
  // so the next session starts warm; ensureWda's checkSource recovers it if it
  // later goes stale. (Android force-stops on dispose because re-instrumenting
  // is ~3s; an iOS WDA rebuild is ~10-20s, so keeping it warm wins.)
  session.xcodebuildProc?.kill();
}
