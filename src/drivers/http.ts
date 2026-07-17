import { Pool } from "undici";

/**
 * Minimal JSON-over-HTTP client for the per-device automation servers
 * (WebDriverAgent, appium-uiautomator2-server). One keep-alive pool per
 * device server — this is what makes 5-10Hz polling cheap.
 */
export class HttpClient {
  private pool: Pool;

  constructor(
    readonly baseUrl: string,
    private defaultTimeoutMs = 5_000,
  ) {
    this.pool = new Pool(baseUrl, { connections: 2, keepAliveTimeout: 30_000 });
  }

  async json<T = unknown>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<T> {
    const res = await this.pool.request({
      method,
      path,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      headersTimeout: timeoutMs ?? this.defaultTimeoutMs,
      bodyTimeout: timeoutMs ?? this.defaultTimeoutMs,
    });
    const text = await res.body.text();
    if (res.statusCode >= 400) {
      throw new Error(`${method} ${this.baseUrl}${path} → HTTP ${res.statusCode}: ${text.slice(0, 300)}`);
    }
    return JSON.parse(text) as T;
  }

  async close(): Promise<void> {
    await this.pool.close();
  }
}

/** W3C WebDriver pointer-action sequence for a tap at (x, y). */
export function tapActions(x: number, y: number) {
  return {
    actions: [
      {
        type: "pointer",
        id: "finger1",
        parameters: { pointerType: "touch" },
        actions: [
          { type: "pointerMove", duration: 0, x, y },
          { type: "pointerDown", button: 0 },
          { type: "pause", duration: 50 },
          { type: "pointerUp", button: 0 },
        ],
      },
    ],
  };
}

/** W3C WebDriver pointer-action sequence for a swipe. */
export function swipeActions(from: { x: number; y: number }, to: { x: number; y: number }, durationMs: number) {
  return {
    actions: [
      {
        type: "pointer",
        id: "finger1",
        parameters: { pointerType: "touch" },
        actions: [
          { type: "pointerMove", duration: 0, x: from.x, y: from.y },
          { type: "pointerDown", button: 0 },
          { type: "pointerMove", duration: durationMs, x: to.x, y: to.y },
          { type: "pointerUp", button: 0 },
        ],
      },
    ],
  };
}
