import { listAndroidDevices } from "./drivers/android/adb.js";
import { AndroidDriver } from "./drivers/android/driver.js";
import { IosDriver } from "./drivers/ios/driver.js";
import { listSimulators } from "./drivers/ios/simctl.js";
import type { DeviceInfo, Driver } from "./drivers/types.js";
import { diffTrees, filterDiff, type TreeDiff } from "./tree/diff.js";
import type { UINode } from "./tree/model.js";
import { assignRefs, RefMap } from "./tree/refs.js";
import { VolatilityTracker } from "./wait/volatility.js";

export interface Snapshot {
  id: number;
  tree: UINode;
  byRef: Map<string, UINode>;
  /** Diff vs the previous snapshot, volatile elements filtered out. */
  diff: TreeDiff;
  /** Unfiltered diff (used by volatility bookkeeping / debugging). */
  rawDiff: TreeDiff;
  takenAt: number;
}

const SNAPSHOT_HISTORY = 5;

export class DeviceSession {
  readonly refMap = new RefMap();
  readonly volatility = new VolatilityTracker();
  readonly snapshots: Snapshot[] = [];
  private snapshotCounter = 0;

  constructor(
    readonly device: DeviceInfo,
    readonly driver: Driver,
  ) {}

  get latest(): Snapshot | undefined {
    return this.snapshots[this.snapshots.length - 1];
  }

  /** Fetch the current tree, assign refs, diff vs previous, update volatility. */
  async snapshot(): Promise<Snapshot> {
    const tree = await this.driver.getTree();
    const byRef = assignRefs(tree, this.refMap);
    const prev = this.latest;
    const rawDiff = diffTrees(prev?.tree ?? null, tree);
    // The first snapshot diffs against nothing — "everything appeared" is a
    // baseline, not a change, and must not poison volatility detection.
    if (prev) this.volatility.update(rawDiff);
    const diff = filterDiff(rawDiff, this.volatility.isVolatile);
    const snap: Snapshot = {
      id: ++this.snapshotCounter,
      tree,
      byRef,
      diff,
      rawDiff,
      takenAt: Date.now(),
    };
    this.snapshots.push(snap);
    if (this.snapshots.length > SNAPSHOT_HISTORY) this.snapshots.shift();
    return snap;
  }

  async dispose(): Promise<void> {
    await this.driver.dispose();
  }
}

export class SessionManager {
  private sessions = new Map<string, Promise<DeviceSession>>();
  onProgress?: (message: string) => void;

  /** Resolve a device id (or pick the single booted device if omitted). */
  async resolveDevice(deviceId?: string): Promise<DeviceInfo> {
    const [ios, android] = await Promise.all([listSimulators(), listAndroidDevices()]);
    const all = [...ios, ...android];
    if (deviceId) {
      const found = all.find((d) => d.id === deviceId);
      if (!found) throw new Error(`Unknown device id "${deviceId}". Call list_devices first.`);
      return found;
    }
    const booted = all.filter((d) => d.state === "booted");
    if (booted.length === 1) return booted[0]!;
    if (booted.length === 0) throw new Error("No booted device. Boot a simulator/emulator, then call list_devices.");
    throw new Error(
      `Multiple booted devices — pass \`device\`: ${booted.map((d) => `${d.name} (${d.id})`).join(", ")}`,
    );
  }

  /** Get or create the session for a device. Creation bootstraps the automation server. */
  async get(deviceId?: string): Promise<DeviceSession> {
    const device = await this.resolveDevice(deviceId);
    let pending = this.sessions.get(device.id);
    if (!pending) {
      pending = (async () => {
        const driver =
          device.platform === "ios"
            ? await IosDriver.create(device, this.onProgress)
            : await AndroidDriver.create(device);
        return new DeviceSession(device, driver);
      })();
      this.sessions.set(device.id, pending);
      pending.catch(() => this.sessions.delete(device.id)); // don't cache failed bootstraps
    }
    return pending;
  }

  async disposeAll(): Promise<void> {
    for (const pending of this.sessions.values()) {
      try {
        await (await pending).dispose();
      } catch {
        // best effort
      }
    }
    this.sessions.clear();
  }
}
