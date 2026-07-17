export type Platform = "ios" | "android";

export interface DeviceInfo {
  /** Stable id passed to all tools: simulator UDID or adb serial. */
  id: string;
  platform: Platform;
  name: string;
  osVersion?: string;
  state: "booted" | "offline" | "shutdown" | "unknown";
}

import type { UINode } from "../tree/model.js";

export type ButtonName = "home" | "back" | "volumeUp" | "volumeDown" | "enter";

/** Platform driver. All coordinates are in the device's logical point space. */
export interface Driver {
  readonly device: DeviceInfo;
  /** Fetch and normalize the current accessibility tree (refs NOT assigned). */
  getTree(): Promise<UINode>;
  tap(x: number, y: number): Promise<void>;
  typeText(text: string, submit?: boolean): Promise<void>;
  swipe(from: { x: number; y: number }, to: { x: number; y: number }, durationMs: number): Promise<void>;
  pressButton(name: ButtonName): Promise<void>;
  screenshotPng(): Promise<Buffer>;
  launchApp(appId: string, relaunch?: boolean): Promise<void>;
  terminateApp(appId: string): Promise<void>;
  dispose(): Promise<void>;
}
