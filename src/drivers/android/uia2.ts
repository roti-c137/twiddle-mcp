import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { execa, type ResultPromise } from "execa";
import { HttpClient } from "../http.js";
import { adb } from "./adb.js";

const SERVER_PKG = "io.appium.uiautomator2.server";
const INSTRUMENT_PKG = "io.appium.uiautomator2.server.test";
const INSTRUMENT_TARGET = `${INSTRUMENT_PKG}/androidx.test.runner.AndroidJUnitRunner`;
const DEVICE_PORT = 6790;

export interface Uia2Session {
  client: HttpClient;
  sessionId: string;
  localPort: number;
  instrumentProc: ResultPromise | null;
}

function apkPaths(): string[] {
  const require = createRequire(import.meta.url);
  const pkgJson = require.resolve("appium-uiautomator2-server/package.json");
  const apksDir = join(dirname(pkgJson), "apks");
  return readdirSync(apksDir)
    .filter((f) => f.endsWith(".apk"))
    .map((f) => join(apksDir, f));
}

function bundledServerVersion(): string {
  const require = createRequire(import.meta.url);
  return (require("appium-uiautomator2-server/package.json") as { version: string }).version;
}

/** Deterministic local forward port per serial, in a range unlikely to clash. */
function localPortFor(serial: string): number {
  let hash = 0;
  for (const ch of serial) hash = (hash * 31 + ch.charCodeAt(0)) & 0x7fffffff;
  return 8200 + (hash % 500);
}

async function status(client: HttpClient): Promise<boolean> {
  try {
    await client.json("GET", "/wd/hub/status", undefined, 1_500);
    return true;
  } catch {
    return false;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function installedVersion(serial: string, pkg: string): Promise<string | null> {
  try {
    const { stdout } = await adb(serial, ["shell", "dumpsys", "package", pkg]);
    return /versionName=(\S+)/.exec(stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}

export async function forceStopServer(serial: string): Promise<void> {
  for (const pkg of [SERVER_PKG, INSTRUMENT_PKG]) {
    await adb(serial, ["shell", "am", "force-stop", pkg]).catch(() => {});
  }
}

/**
 * Install (if needed) and instrument the server, then poll until healthy.
 * The proc is wrapped in an object because ResultPromise is itself a Promise
 * and would be flattened by the async return.
 */
async function bootstrap(serial: string, client: HttpClient): Promise<{ proc: ResultPromise }> {
  // Instrumentation can't start while user storage is locked (headless
  // emulators often boot to the lock screen). Wake + dismiss keyguard.
  await adb(serial, ["shell", "input", "keyevent", "224"]).catch(() => {});
  await adb(serial, ["shell", "wm", "dismiss-keyguard"]).catch(() => {});
  const { stdout: userState } = await adb(serial, ["shell", "dumpsys", "user"]);
  if (userState.includes("RUNNING_LOCKED")) {
    throw new Error(
      `Device ${serial} is credential-locked (user storage encrypted until PIN/password entry). ` +
        `Unlock the device manually, or use an emulator without a lock credential.`,
    );
  }

  // The APK versionName matches the npm package version, so skip the ~10s
  // reinstall when both packages are already current.
  const expected = bundledServerVersion();
  const versions = await Promise.all(
    [SERVER_PKG, INSTRUMENT_PKG].map((pkg) => installedVersion(serial, pkg)),
  );
  if (!versions.every((v) => v === expected)) {
    // Install both APKs (server + instrumentation stub). -r reinstall, -g grant perms.
    for (const apk of apkPaths()) {
      await adb(serial, ["install", "-r", "-g", apk], { timeoutMs: 60_000 });
    }
  }

  const instrumentProc = execa("adb", ["-s", serial, "shell", "am", "instrument", "-w", INSTRUMENT_TARGET], {
    reject: false, // dies when we kill the server; that's fine
  });
  const deadline = Date.now() + 60_000;
  while (!(await status(client))) {
    if (Date.now() > deadline) {
      instrumentProc.kill();
      throw new Error(
        `uiautomator2 server did not become healthy on ${serial} within 60s. ` +
          `Check "adb -s ${serial} shell am instrument -w ${INSTRUMENT_TARGET}" manually.`,
      );
    }
    await sleep(300);
  }
  return { proc: instrumentProc };
}

async function createSession(client: HttpClient, timeoutMs: number): Promise<string> {
  const created = await client.json<{ value: { sessionId: string } }>(
    "POST",
    "/wd/hub/session",
    { capabilities: { alwaysMatch: {}, firstMatch: [{}] } },
    timeoutMs,
  );
  // uiautomator2 waits up to 10s for the device to idle before EVERY /source
  // response — inside a busy/instrumented app that stalls the poller. Our own
  // wait_for_idle provides idle semantics, so turn the server's off.
  await client
    .json(
      "POST",
      `/wd/hub/session/${created.value.sessionId}/appium/settings`,
      { settings: { waitForIdleTimeout: 0 } },
      5_000,
    )
    .catch(() => {});
  return created.value.sessionId;
}

/**
 * One real accessibility read. /wd/hub/status is NOT enough to prove a reused
 * server works: when the process that ran `am instrument` dies, the orphaned
 * instrumentation keeps answering /status and /session but its UiAutomation
 * connection is dead, so every source read times out server-side (~10s, then
 * HTTP 500 "waiting for the root AccessibilityNodeInfo").
 */
async function checkSource(client: HttpClient, sessionId: string): Promise<void> {
  await client.json("GET", `/wd/hub/session/${sessionId}/source`, undefined, 12_000);
}

/**
 * Ensure the uiautomator2 server is installed, instrumented, forwarded, and
 * has a session that can actually read the accessibility tree. An orphaned
 * server (healthy /status, dead UiAutomation) gets force-stopped and
 * re-bootstrapped once; if the tree is still unreadable after that, the
 * server's own error (e.g. the foreground app hogging the UI thread)
 * propagates to the caller.
 */
export async function ensureUia2(serial: string): Promise<Uia2Session> {
  const localPort = localPortFor(serial);
  await adb(serial, ["forward", `tcp:${localPort}`, `tcp:${DEVICE_PORT}`]);
  const client = new HttpClient(`http://127.0.0.1:${localPort}`);

  let instrumentProc: ResultPromise | null = null;
  if (!(await status(client))) {
    instrumentProc = (await bootstrap(serial, client)).proc;
  }
  try {
    const sessionId = await createSession(client, 5_000);
    await checkSource(client, sessionId);
    return { client, sessionId, localPort, instrumentProc };
  } catch {
    instrumentProc?.kill();
    await forceStopServer(serial);
    instrumentProc = (await bootstrap(serial, client)).proc;
    const sessionId = await createSession(client, 30_000);
    await checkSource(client, sessionId);
    return { client, sessionId, localPort, instrumentProc };
  }
}

export async function uia2Source(session: Uia2Session): Promise<string> {
  // The server answers within ~10s even when the accessibility tree is
  // unreadable (HTTP 500 with a descriptive message). A 12s client budget
  // lets that useful error surface instead of a generic headers timeout.
  const res = await session.client.json<{ value: string }>(
    "GET",
    `/wd/hub/session/${session.sessionId}/source`,
    undefined,
    12_000,
  );
  return res.value;
}

export async function uia2Actions(session: Uia2Session, actions: unknown): Promise<void> {
  await session.client.json("POST", `/wd/hub/session/${session.sessionId}/actions`, actions, 15_000);
}

export async function stopUia2(session: Uia2Session, serial: string): Promise<void> {
  try {
    await session.client.json("DELETE", `/wd/hub/session/${session.sessionId}`, undefined, 2_000);
  } catch {
    // server already gone
  }
  await session.client.close();
  session.instrumentProc?.kill();
  await forceStopServer(serial);
}
