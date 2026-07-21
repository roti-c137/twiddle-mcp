import type { UINode } from "../../tree/model.js";
import { normalizeAndroid } from "../../tree/normalize-android.js";
import type { ButtonName, DeviceInfo, Driver } from "../types.js";
import { adb, adbBinary } from "./adb.js";
import { ensureUia2, stopUia2, uia2Source, type Uia2Session } from "./uia2.js";

const KEYCODES: Record<ButtonName, number> = {
  home: 3,
  back: 4,
  volumeUp: 24,
  volumeDown: 25,
  enter: 66,
};

export class AndroidDriver implements Driver {
  private constructor(
    readonly device: DeviceInfo,
    private session: Uia2Session,
  ) {}

  static async create(device: DeviceInfo): Promise<AndroidDriver> {
    const session = await ensureUia2(device.id);
    return new AndroidDriver(device, session);
  }

  /** One transparent re-bootstrap if the instrumentation process died. */
  private async withRecovery<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch {
      this.session = await ensureUia2(this.device.id);
      return await fn();
    }
  }

  async getTree(): Promise<UINode> {
    const xml = await this.withRecovery(() => uia2Source(this.session));
    const tree = normalizeAndroid(xml);
    if (!tree) throw new Error("uiautomator2 returned an empty hierarchy");
    return tree;
  }

  async tap(x: number, y: number): Promise<void> {
    await adb(this.device.id, ["shell", "input", "tap", String(Math.round(x)), String(Math.round(y))]);
  }

  async typeText(text: string, submit = false): Promise<void> {
    // `input text` is robust and needs no focused-element session state.
    const escaped = text.replace(/[\\"'()<>|;&*~ ]/g, (c) => (c === " " ? "%s" : `\\${c}`));
    await adb(this.device.id, ["shell", "input", "text", escaped]);
    if (submit) await this.pressButton("enter");
  }

  async swipe(from: { x: number; y: number }, to: { x: number; y: number }, durationMs: number): Promise<void> {
    await adb(this.device.id, [
      "shell", "input", "swipe",
      String(Math.round(from.x)), String(Math.round(from.y)),
      String(Math.round(to.x)), String(Math.round(to.y)),
      String(Math.round(durationMs)),
    ]);
  }

  async pressButton(name: ButtonName): Promise<void> {
    await adb(this.device.id, ["shell", "input", "keyevent", String(KEYCODES[name])]);
  }

  async screenshotPng(): Promise<Buffer> {
    return adbBinary(this.device.id, ["exec-out", "screencap", "-p"]);
  }

  async launchApp(appId: string, relaunch = false): Promise<void> {
    if (relaunch) await adb(this.device.id, ["shell", "am", "force-stop", appId]);
    await adb(this.device.id, [
      "shell",
      "monkey",
      "-p",
      appId,
      "-c",
      "android.intent.category.LAUNCHER",
      "1",
    ]);
  }

  async terminateApp(appId: string): Promise<void> {
    await adb(this.device.id, ["shell", "am", "force-stop", appId]);
  }

  async dispose(): Promise<void> {
    await stopUia2(this.session, this.device.id);
  }
}
