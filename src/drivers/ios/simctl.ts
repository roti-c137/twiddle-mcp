import { execa } from "execa";
import type { DeviceInfo } from "../types.js";

interface SimctlDevice {
  udid: string;
  name: string;
  state: string;
  isAvailable: boolean;
}

export async function listSimulators(): Promise<DeviceInfo[]> {
  let stdout: string;
  try {
    ({ stdout } = await execa("xcrun", ["simctl", "list", "devices", "--json"]));
  } catch {
    return []; // Xcode not installed
  }
  const parsed = JSON.parse(stdout) as { devices: Record<string, SimctlDevice[]> };
  const devices: DeviceInfo[] = [];
  for (const [runtime, sims] of Object.entries(parsed.devices)) {
    // runtime like "com.apple.CoreSimulator.SimRuntime.iOS-26-0"
    const osMatch = runtime.match(/iOS-(\d+)-(\d+)/);
    if (!osMatch) continue; // skip watchOS/tvOS for now
    const osVersion = `${osMatch[1]}.${osMatch[2]}`;
    for (const sim of sims) {
      if (!sim.isAvailable) continue;
      devices.push({
        id: sim.udid,
        platform: "ios",
        name: sim.name,
        osVersion,
        state: sim.state === "Booted" ? "booted" : sim.state === "Shutdown" ? "shutdown" : "unknown",
      });
    }
  }
  return devices;
}
