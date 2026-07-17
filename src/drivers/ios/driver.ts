import { execa } from "execa";
import type { UINode } from "../../tree/model.js";
import { normalizeIos, type WdaNode } from "../../tree/normalize-ios.js";
import { swipeActions, tapActions } from "../http.js";
import type { ButtonName, DeviceInfo, Driver } from "../types.js";
import { ensureWda, stopWda, wdaActions, wdaKeys, wdaPressButton, wdaSource, type WdaSession } from "./wda.js";

const BUTTON_MAP: Record<ButtonName, string | null> = {
  home: "home",
  back: null, // no hardware back on iOS
  volumeUp: "volumeUp",
  volumeDown: "volumeDown",
  enter: null, // sent via keys
};

export class IosDriver implements Driver {
  private constructor(
    readonly device: DeviceInfo,
    private session: WdaSession,
  ) {}

  static async create(device: DeviceInfo, onProgress?: (m: string) => void): Promise<IosDriver> {
    const session = await ensureWda(device.id, onProgress);
    return new IosDriver(device, session);
  }

  private async withRecovery<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch {
      this.session = await ensureWda(this.device.id);
      return await fn();
    }
  }

  async getTree(): Promise<UINode> {
    const raw = await this.withRecovery(() => wdaSource(this.session));
    const tree = normalizeIos(raw as WdaNode);
    if (!tree) throw new Error("WebDriverAgent returned an empty source tree");
    return tree;
  }

  async tap(x: number, y: number): Promise<void> {
    await this.withRecovery(() => wdaActions(this.session, tapActions(x, y)));
  }

  async typeText(text: string, submit = false): Promise<void> {
    await this.withRecovery(() => wdaKeys(this.session, submit ? `${text}\n` : text));
  }

  async swipe(from: { x: number; y: number }, to: { x: number; y: number }, durationMs: number): Promise<void> {
    await this.withRecovery(() => wdaActions(this.session, swipeActions(from, to, durationMs)));
  }

  async pressButton(name: ButtonName): Promise<void> {
    const wdaName = BUTTON_MAP[name];
    if (name === "enter") {
      await wdaKeys(this.session, "\n");
      return;
    }
    if (!wdaName) throw new Error(`Button "${name}" is not available on iOS`);
    await this.withRecovery(() => wdaPressButton(this.session, wdaName));
  }

  async screenshotPng(): Promise<Buffer> {
    const { stdout } = await execa(
      "xcrun",
      ["simctl", "io", this.device.id, "screenshot", "--type=png", "-"],
      { encoding: "buffer", timeout: 15_000 },
    );
    return Buffer.from(stdout);
  }

  async launchApp(appId: string, relaunch = false): Promise<void> {
    if (relaunch) {
      await execa("xcrun", ["simctl", "terminate", this.device.id, appId], { reject: false });
    }
    await execa("xcrun", ["simctl", "launch", this.device.id, appId], { timeout: 30_000 });
  }

  async terminateApp(appId: string): Promise<void> {
    await execa("xcrun", ["simctl", "terminate", this.device.id, appId], { reject: false });
  }

  async dispose(): Promise<void> {
    await stopWda(this.session);
  }
}
