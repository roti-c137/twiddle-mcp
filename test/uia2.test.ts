import { createRequire } from "node:module";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { jsonMock, adbMock, execaMock } = vi.hoisted(() => ({
  jsonMock: vi.fn(),
  adbMock: vi.fn(),
  execaMock: vi.fn(),
}));

vi.mock("../src/drivers/http.js", () => ({
  HttpClient: class {
    json = jsonMock;
    close = vi.fn();
  },
}));
vi.mock("../src/drivers/android/adb.js", () => ({
  adb: adbMock,
}));
vi.mock("execa", () => ({
  execa: execaMock,
}));

import { ensureUia2 } from "../src/drivers/android/uia2.js";

const require = createRequire(import.meta.url);
const BUNDLED_VERSION = (require("appium-uiautomator2-server/package.json") as { version: string }).version;

/** adb responses for a healthy, unlocked device with the server already installed. */
function stubAdb({ installedVersion = BUNDLED_VERSION }: { installedVersion?: string } = {}) {
  adbMock.mockImplementation(async (_serial: string | null, args: string[]) => {
    if (args[0] === "shell" && args[1] === "dumpsys" && args[2] === "user") {
      return { stdout: "RUNNING_UNLOCKED" };
    }
    if (args[0] === "shell" && args[1] === "dumpsys" && args[2] === "package") {
      return { stdout: `    versionName=${installedVersion}` };
    }
    return { stdout: "" };
  });
}

function adbCalls(): string[][] {
  return adbMock.mock.calls.map((c) => c[1] as string[]);
}

beforeEach(() => {
  jsonMock.mockReset();
  adbMock.mockReset();
  execaMock.mockReset();
  execaMock.mockReturnValue({ kill: vi.fn() });
});

describe("ensureUia2", () => {
  it("reuses a healthy server and creates a session without reinstalling", async () => {
    stubAdb();
    jsonMock.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/wd/hub/status") return {};
      if (method === "POST" && path === "/wd/hub/session") return { value: { sessionId: "s1" } };
      if (method === "GET" && path.endsWith("/source")) return { value: "<hierarchy/>" };
      return {};
    });

    const session = await ensureUia2("emulator-5554");

    expect(session.sessionId).toBe("s1");
    expect(execaMock).not.toHaveBeenCalled();
    expect(adbCalls().some((args) => args[0] === "install")).toBe(false);
  });

  it("force-stops and re-bootstraps an orphaned server whose accessibility reads fail", async () => {
    stubAdb();
    let forceStopped = false;
    let sessionCounter = 0;
    adbMock.mockImplementation(async (_serial: string | null, args: string[]) => {
      if (args[0] === "shell" && args[1] === "am" && args[2] === "force-stop") forceStopped = true;
      if (args[0] === "shell" && args[1] === "dumpsys" && args[2] === "user") return { stdout: "RUNNING_UNLOCKED" };
      if (args[0] === "shell" && args[1] === "dumpsys" && args[2] === "package") {
        return { stdout: `    versionName=${BUNDLED_VERSION}` };
      }
      return { stdout: "" };
    });
    jsonMock.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/wd/hub/status") return {};
      if (method === "POST" && path === "/wd/hub/session") {
        sessionCounter += 1;
        return { value: { sessionId: `s${sessionCounter}` } };
      }
      if (method === "GET" && path.endsWith("/source")) {
        // The orphan answers /status and /session but its UiAutomation is
        // dead — every source read fails until the server is re-instrumented.
        if (!forceStopped) throw new Error("HTTP 500: waiting for the root AccessibilityNodeInfo");
        return { value: "<hierarchy/>" };
      }
      return {};
    });

    const session = await ensureUia2("emulator-5554");

    expect(session.sessionId).toBe("s2");
    const forceStops = adbCalls().filter(
      (args) => args[0] === "shell" && args[1] === "am" && args[2] === "force-stop",
    );
    expect(forceStops.map((args) => args[3])).toEqual([
      "io.appium.uiautomator2.server",
      "io.appium.uiautomator2.server.test",
    ]);
    // Recovery re-instruments the server.
    expect(execaMock).toHaveBeenCalledWith(
      "adb",
      expect.arrayContaining(["am", "instrument"]),
      expect.anything(),
    );
    // Matching installed version → no APK reinstall even during recovery.
    expect(adbCalls().some((args) => args[0] === "install")).toBe(false);
  });

  it("skips APK install when installed versions match, installs when stale", async () => {
    stubAdb({ installedVersion: "0.0.1" });
    let healthy = false;
    jsonMock.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/wd/hub/status") {
        if (!healthy) {
          healthy = true; // healthy on the second poll, after instrumentation starts
          throw new Error("connection refused");
        }
        return {};
      }
      if (method === "POST" && path === "/wd/hub/session") return { value: { sessionId: "s3" } };
      return {};
    });

    const session = await ensureUia2("emulator-5554");

    expect(session.sessionId).toBe("s3");
    expect(adbCalls().filter((args) => args[0] === "install").length).toBeGreaterThan(0);
  });

  it("disables the server-side waitForIdle stall after creating a session", async () => {
    stubAdb();
    jsonMock.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/wd/hub/status") return {};
      if (method === "POST" && path === "/wd/hub/session") return { value: { sessionId: "s4" } };
      return {};
    });

    await ensureUia2("emulator-5554");

    expect(jsonMock).toHaveBeenCalledWith(
      "POST",
      "/wd/hub/session/s4/appium/settings",
      { settings: { waitForIdleTimeout: 0 } },
      expect.any(Number),
    );
  });
});
