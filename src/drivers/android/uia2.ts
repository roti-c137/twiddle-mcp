import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { execa, type ResultPromise } from "execa";
import { HttpClient } from "../http.js";
import { adb } from "./adb.js";

const SERVER_PKG = "io.appium.uiautomator2.server";
const INSTRUMENT_TARGET = "io.appium.uiautomator2.server.test/androidx.test.runner.AndroidJUnitRunner";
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

/**
 * Ensure the uiautomator2 server is installed, instrumented, forwarded, and
 * has a session. Reuses a running server when healthy.
 */
export async function ensureUia2(serial: string): Promise<Uia2Session> {
  const localPort = localPortFor(serial);
  await adb(serial, ["forward", `tcp:${localPort}`, `tcp:${DEVICE_PORT}`]);
  const client = new HttpClient(`http://127.0.0.1:${localPort}`);

  let instrumentProc: ResultPromise | null = null;
  if (!(await status(client))) {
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

    // Install both APKs (server + instrumentation stub). -r reinstall, -g grant perms.
    for (const apk of apkPaths()) {
      await adb(serial, ["install", "-r", "-g", apk], { timeoutMs: 60_000 });
    }
    instrumentProc = execa("adb", ["-s", serial, "shell", "am", "instrument", "-w", INSTRUMENT_TARGET], {
      reject: false, // dies when we kill the server; that's fine
    });
    const deadline = Date.now() + 30_000;
    while (!(await status(client))) {
      if (Date.now() > deadline) {
        throw new Error(
          `uiautomator2 server did not become healthy on ${serial} within 30s. ` +
            `Check "adb -s ${serial} shell am instrument -w ${INSTRUMENT_TARGET}" manually.`,
        );
      }
      await sleep(300);
    }
  }

  const created = await client.json<{ value: { sessionId: string } }>("POST", "/wd/hub/session", {
    capabilities: { alwaysMatch: {}, firstMatch: [{}] },
  });
  return { client, sessionId: created.value.sessionId, localPort, instrumentProc };
}

export async function uia2Source(session: Uia2Session): Promise<string> {
  const res = await session.client.json<{ value: string }>(
    "GET",
    `/wd/hub/session/${session.sessionId}/source`,
    undefined,
    2_000,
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
  try {
    await adb(serial, ["shell", "am", "force-stop", SERVER_PKG]);
  } catch {
    // device may be offline
  }
}
