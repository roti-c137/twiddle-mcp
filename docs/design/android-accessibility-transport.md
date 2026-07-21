# Design: event-driven Android AccessibilityService transport

Status: **proposed** (not yet implemented). This is the concrete plan for the
roadmap item "event-driven AccessibilityService transport on Android." It is a
multi-day native effort; this document is the first deliverable so the work can
be scoped, reviewed, and picked up as a focused project rather than a rushed
bolt-on.

## Problem

Android UI reads today go through appium-uiautomator2-server: `GET /source`
serializes the whole `AccessibilityNodeInfo` window on demand, and the shared
`Poller` (`src/wait/poller.ts`) calls it every ~150 ms while any `wait_for` is
subscribed. That has three costs:

1. **Latency floor.** A `wait_for` can only resolve on the next poll tick, so it
   adds up to ~150 ms of slack to every wait, plus the ~50–300 ms the server
   spends walking the tree each tick.
2. **Wasted work under animation.** Each tick re-serializes the full window even
   when nothing relevant changed; `wait_for_idle` is effectively "poll until the
   diff is empty for `quietMs`," which both burns CPU and can be fooled by
   volatile nodes (mitigated today by `VolatilityTracker`, but only after the
   fact).
3. **No true "settled" signal.** We infer idle from the absence of diffs, not
   from the platform telling us rendering/animation has quiesced.

The platform already emits exactly the signal we want: `AccessibilityEvent`s
(`TYPE_WINDOW_CONTENT_CHANGED`, `TYPE_WINDOW_STATE_CHANGED`, `TYPE_VIEW_SCROLLED`,
…). An `AccessibilityService` receives them push-style. iOS has no equivalent, so
this is Android-only; the iOS WDA path keeps polling.

## Goal

Replace the blind 150 ms poll with an **event-triggered** model: snapshot the
tree when the platform says something changed, and derive `idle` from the event
stream going quiet. Target outcomes:

- `wait_for` resolves within one event round-trip of the actual change (tens of
  ms, not up to 150 ms + serialize).
- `wait_for_idle` keys off "no accessibility events for `quietMs`" — a real
  quiescence signal — instead of empty diffs.
- Steady-state CPU near zero when the screen is static (no polling).
- No change to the tool surface, the normalized `UINode` model, refs, or diffs.
- Graceful fallback to the existing uiautomator2 poll when the service isn't
  installed/enabled (older devices, locked-down images, non-emulator targets).

## Architecture

Three pieces, two of them new:

```
┌────────────────────┐   adb forward tcp   ┌──────────────────────────────┐
│ twiddle-mcp (node) │◄───────────────────►│ on-device event server        │
│                    │   WS: change events │  (inside the a11y service APK) │
│  AndroidEventDriver│                     │                              │
│   - subscribes WS  │                     │  TwiddleA11yService           │
│   - snapshots tree │                     │   extends AccessibilityService│
│     on signal      │                     │   - onAccessibilityEvent()   │
│   - taps/type via  │                     │   - debounces + pushes        │
│     uia2 (unchanged)│                    │     {type, pkg, ts} over WS   │
└────────────────────┘                     └──────────────────────────────┘
             │ actions + tree snapshot (unchanged path)
             ▼
   appium-uiautomator2-server  (still used for /source and /actions)
```

Key decision: **the service is a change *signal*, not a tree source.** Producing
a fully-normalized tree inside the service would duplicate the `/source`
serializer and the `normalize-android` logic. Instead the service just tells us
*when* to read; the read still goes through uiautomator2's `/source`, which we
already normalize. This keeps one serialization path and makes the transport a
drop-in trigger.

(Alternative considered: have the service serialize `AccessibilityNodeInfo`
itself and push full trees. Rejected for v1 — it forks the tree model into
Kotlin and couples the wire format to our `UINode`. Revisit only if the extra
`/source` read per event proves to be the bottleneck.)

### New component 1: `TwiddleA11yService` (Android, Kotlin/Java)

- `extends AccessibilityService`, declared in `AndroidManifest.xml` with
  `android.permission.BIND_ACCESSIBILITY_SERVICE` and an
  `accessibility-service` meta-data XML (`eventTypes="typeAllMask"`,
  `feedbackType="feedbackGeneric"`, `notificationTimeout="0"`,
  `flags="flagRetrieveInteractiveWindows|flagReportViewIds"`).
- `onAccessibilityEvent(e)`: filter to content/state/scroll events, capture
  `{ type, packageName, eventTime }`, **debounce** (coalesce a burst of events
  within ~30 ms into one signal), and push over the socket.
- Runs a tiny embedded server (NanoHTTPD or a raw `ServerSocket` on a fixed
  device port, e.g. 6791) exposing a WebSocket `/events`. One connection.
- On disconnect, keep buffering the last event so a reconnecting client learns
  it missed a change (monotonic `seq` counter; client compares).

### New component 2: `AndroidEventDriver` (node) or a `ChangeSource` seam

Two integration shapes; **B is preferred**:

- **A. New Driver.** `AndroidEventDriver implements Driver` wraps the existing
  uia2 session for `getTree`/`tap`/etc. and adds event plumbing. Downside:
  duplicates all of `AndroidDriver`.
- **B. `ChangeSource` seam (preferred).** Introduce an optional interface the
  `Poller` consumes:

  ```ts
  interface ChangeSource {
    /** Resolve when the UI likely changed since the last snapshot. */
    waitForChange(signal: AbortSignal): Promise<void>;
    /** Resolve when no change events for quietMs. */
    waitForQuiet(quietMs: number, signal: AbortSignal): Promise<void>;
    close(): Promise<void>;
  }
  ```

  `AndroidDriver` optionally exposes `changeSource?: ChangeSource`. The `Poller`
  becomes: if a `ChangeSource` exists, `await changeSource.waitForChange()` then
  snapshot; else fall back to the 150 ms sleep. `wait_for_idle` calls
  `waitForQuiet` when available. This touches `poller.ts`, `idle.ts`, and adds
  `drivers/android/a11y-events.ts`; `AndroidDriver` and the tree/diff code are
  unchanged.

### Transport

- adb: `adb forward tcp:<localPort> tcp:6791` (mirror `localPortFor` hashing in
  `uia2.ts`).
- WS frames: `{ "seq": 42, "type": "content", "pkg": "io.metamask", "ts": ... }`.
- Client keeps a rolling "last seq seen"; `waitForChange` resolves on any new
  seq; `waitForQuiet` resolves when `now - lastEventTs >= quietMs`.

## Lifecycle / bootstrap

Mirror `ensureUia2`'s "install-if-needed, health-check, recover" shape in a new
`ensureA11yService(serial)`:

1. Install the service APK if absent or `versionName` stale (same versioned-skip
   trick as `uia2.ts`).
2. **Enable the service** — it needs to be in `Settings.Secure`
   `enabled_accessibility_services`. On an emulator/dev image this is scriptable:
   `adb shell settings put secure enabled_accessibility_services
   <pkg>/<svc>` + `adb shell settings put secure accessibility_enabled 1`.
   (This is why the feature is emulator/dev-only — a production device would
   require the user to toggle it in Settings.)
3. `adb forward` the port, connect the WS, health-check (expect a hello frame).
4. On connect failure or a stale service, force-stop + re-enable + retry once —
   same recovery discipline as the uia2 fix.

## Fallback

`ensureA11yService` is best-effort. If the APK can't install, the service can't
be enabled (locked image), or the WS never connects, `AndroidDriver` leaves
`changeSource` undefined and the `Poller` uses the existing 150 ms loop. The
feature is a pure latency/CPU optimization; correctness never depends on it.

## Build & packaging

The repo already builds a no-Gradle APK (`examples/android-demo/build.sh`:
aapt2 → javac → d8 → zipalign → apksigner). The service is more complex than the
demo (needs an XML resource + a socket lib), so:

- **v1:** extend the no-Gradle script — precompile a small embedded WS server
  (raw `ServerSocket`, no deps) so `d8` has nothing external to bundle, ship the
  signed APK checked into `android/twiddle-a11y-service/` and `adb install` it
  from `ensureA11yService`. Keeps the "no Android SDK build at runtime" property.
- **Prebuilt artifact:** commit the signed APK (like the uiautomator2 APKs are
  vendored via npm) and CI-build it from source on release to verify it still
  compiles. Reproducibility > convenience.

## Tasks (rough order)

1. Native service module + manifest + a11y-config XML; embedded `ServerSocket`
   WS pushing debounced event frames. Build via extended `build.sh`; install &
   enable on the emulator by hand; verify frames with `websocat`.
2. `drivers/android/a11y-events.ts`: connect, `waitForChange`, `waitForQuiet`,
   seq tracking, reconnect. Unit-test against a mock WS server.
3. `ChangeSource` seam in `poller.ts` + `idle.ts`; wire `AndroidDriver`. Keep
   the poll fallback. Unit tests for both paths.
4. `ensureA11yService` bootstrap: install/enable/forward/health-check/recover.
5. Live validation on the demo app + MetaMask: measure `wait_for` latency and
   idle-CPU vs the polling baseline; add numbers to `bench/RESULTS.md`.
6. CI job to compile the APK from source (don't trust only the vendored binary).

## Risks / open questions

- **Enablement is the crux.** `settings put secure enabled_accessibility_services`
  works on emulators and most dev images but can be blocked; confirm on the CI
  emulator image early. If it's unreliable, the whole feature stays dev-only —
  which is acceptable, twiddle-mcp targets dev loops.
- **Event ≠ tree ready.** A `TYPE_WINDOW_CONTENT_CHANGED` can fire slightly
  before the node tree is fully laid out; the immediate `/source` read might
  catch a mid-frame state. Mitigate with a tiny (~16 ms) settle delay after a
  signal, or read-then-verify-stable. Measure.
- **Two servers on the device.** uiautomator2 and our service both hold
  `AccessibilityService` connections; confirm they coexist (Android allows
  multiple enabled a11y services, but validate no interference with uia2's
  `/source`).
- **Suspected `hermes-sampling` SIGABRT.** The MetaMask crash seen under ~7 Hz
  polling may or may not be polling-related; an event-driven model that reads
  far less often is a natural test of that hypothesis. Capture a tombstone
  either way.

## Effort

~3–5 focused days: ~2 for the native service + build/enable plumbing, ~1 for the
node `ChangeSource` + poller integration + tests, ~1 for bootstrap/recovery and
live measurement, buffer for the enablement/coexistence unknowns.
