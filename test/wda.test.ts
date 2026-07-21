import { beforeEach, describe, expect, it, vi } from "vitest";

const { jsonMock, closeMock, execaMock } = vi.hoisted(() => ({
  jsonMock: vi.fn(),
  closeMock: vi.fn(),
  execaMock: vi.fn(),
}));

vi.mock("../src/drivers/http.js", () => ({
  HttpClient: class {
    json = jsonMock;
    close = closeMock;
  },
}));
vi.mock("execa", () => ({
  execa: execaMock,
}));

import { ensureWda } from "../src/drivers/ios/wda.js";

const UDID = "385B5AA6-8A2F-46EF-B4DA-70789B1DAF02";

/** An xcodebuild proc that reports "still running" so bootstrap polls /status. */
function fakeXcodebuild() {
  return { kill: vi.fn(), exitCode: null };
}

function xcrunTerminateCalls(): string[][] {
  return execaMock.mock.calls
    .filter((c) => c[0] === "xcrun")
    .map((c) => c[1] as string[]);
}

beforeEach(() => {
  jsonMock.mockReset();
  closeMock.mockReset();
  execaMock.mockReset();
  execaMock.mockReturnValue(fakeXcodebuild());
});

describe("ensureWda", () => {
  it("reuses a healthy WDA without rebuilding", async () => {
    jsonMock.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/status") return {};
      if (method === "POST" && path === "/session") return { value: { sessionId: "s1" } };
      if (method === "GET" && path.startsWith("/source")) return { value: {} };
      throw new Error(`unexpected ${method} ${path}`);
    });

    const session = await ensureWda(UDID);

    expect(session.sessionId).toBe("s1");
    expect(session.xcodebuildProc).toBeNull(); // reused, never spawned
    expect(execaMock).not.toHaveBeenCalled();
  });

  it("tears down and rebuilds an orphaned WDA whose source read fails", async () => {
    let terminated = false;
    execaMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args.includes("terminate")) terminated = true;
      return fakeXcodebuild();
    });
    let sessionCounter = 0;
    jsonMock.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/status") return {};
      if (method === "POST" && path === "/session") {
        sessionCounter += 1;
        return { value: { sessionId: `s${sessionCounter}` } };
      }
      if (method === "GET" && path.startsWith("/source")) {
        // Orphan answers /status and /session but its source read hangs until
        // the runner is terminated and rebuilt.
        if (!terminated) throw new Error("Headers Timeout Error");
        return { value: {} };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });

    const session = await ensureWda(UDID);

    expect(session.sessionId).toBe("s2");
    const terminates = xcrunTerminateCalls().filter((args) => args.includes("terminate"));
    expect(terminates).toHaveLength(1);
    expect(terminates[0]).toContain("com.facebook.WebDriverAgentRunner.xctrunner");
    // Recovery rebuilds WDA via xcodebuild.
    expect(execaMock).toHaveBeenCalledWith(
      "xcodebuild",
      expect.arrayContaining(["-scheme", "WebDriverAgentRunner"]),
      expect.anything(),
    );
  });

  it("cold-starts WDA when nothing is listening", async () => {
    let up = false;
    jsonMock.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/status") {
        if (!up) {
          up = true; // becomes healthy on the second poll, after xcodebuild starts
          throw new Error("connection refused");
        }
        return {};
      }
      if (method === "POST" && path === "/session") return { value: { sessionId: "s9" } };
      if (method === "GET" && path.startsWith("/source")) return { value: {} };
      throw new Error(`unexpected ${method} ${path}`);
    });

    const session = await ensureWda(UDID);

    expect(session.sessionId).toBe("s9");
    expect(session.xcodebuildProc).not.toBeNull();
    expect(execaMock).toHaveBeenCalledWith("xcodebuild", expect.any(Array), expect.anything());
  });
});
