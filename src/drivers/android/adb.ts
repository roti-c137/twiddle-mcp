import { execa } from "execa";
import type { DeviceInfo } from "../types.js";

export async function adb(serial: string | null, args: string[], opts: { timeoutMs?: number } = {}) {
  const full = serial ? ["-s", serial, ...args] : args;
  return execa("adb", full, { timeout: opts.timeoutMs ?? 15_000 });
}

/** adb with binary stdout (screenshots). */
export async function adbBinary(serial: string, args: string[], timeoutMs = 10_000): Promise<Buffer> {
  const { stdout } = await execa("adb", ["-s", serial, ...args], {
    timeout: timeoutMs,
    encoding: "buffer",
  });
  return Buffer.from(stdout);
}

export async function listAndroidDevices(): Promise<DeviceInfo[]> {
  let stdout: string;
  try {
    ({ stdout } = await adb(null, ["devices", "-l"]));
  } catch {
    return []; // adb not installed
  }
  const devices: DeviceInfo[] = [];
  for (const line of stdout.split("\n").slice(1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [serial, state, ...rest] = trimmed.split(/\s+/);
    if (!serial || !state) continue;
    const props = Object.fromEntries(rest.map((kv) => kv.split(":") as [string, string]));
    devices.push({
      id: serial,
      platform: "android",
      name: props["model"] ?? props["device"] ?? serial,
      state: state === "device" ? "booted" : state === "offline" ? "offline" : "unknown",
    });
  }
  return devices;
}
