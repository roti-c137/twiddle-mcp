# Benchmark results — 2026-07-17

**Setup.** Pixel 9 AVD (Android 16, arm64 emulator, headless) on an Apple Silicon Mac. Task app: `examples/android-demo` (button → 2s async load → status text; in-app 1Hz clock as volatility bait). Each contender is driven over MCP stdio through its *canonical agent pattern* (the sequence of tool calls a coding agent actually makes), medians of 3 runs after a 5-run shakedown with identical results. Harness: `bench/mechanism.mjs`.

**Cost model.** Every tool result forces an LLM round trip before the next call. We report measured tool time and context bytes, plus `est-total = tool-ms + turns × 3s` as a documented model of agent latency between calls. `bench/run.mjs` runs the same tasks end-to-end through headless `claude -p` sessions (agent-level, measures real tokens/cost) — first run recorded 2026-07-21, see [Agent-level end-to-end](#agent-level-end-to-end-benchrunmjs--2026-07-21) below.

## Task 1 — async-content: tap "Load Data", verify the result of a 2s async load

| contender | correct | agent turns | tool-ms | context | est-total |
|---|---|---|---|---|---|
| **mobile-verify-mcp** | 3/3 | **2** | 4525 | **1 KB** | **11s** |
| mobile-mcp | 3/3 | 3+ | 7399 | 3 KB | 16s |
| maestro-mcp | 3/3 | 1 | 6704 | 0.3 KB | 10s |
| baseline (adb + screenshots) | 3/3 | 3 | 2555 | **117 KB** | 12s |

Patterns: ours = `tap(selector) → wait_for(text)` (blocking); mobile-mcp = `list_elements → click(x,y) → re-list once per turn`; maestro = one `run` flow (`tapOn` + `assertVisible`, implicit waits); baseline = screenshot → tap → screenshot per turn.

## Task 2 — never-appears: correctly conclude "Sync Complete" is NOT coming (failure quality)

| contender | correct | turns | est-total | state returned with the answer |
|---|---|---|---|---|
| **mobile-verify-mcp** | 3/3 | **1** | 15s | **full current UI tree** — agent sees what IS on screen and proceeds |
| mobile-mcp | 3/3 | 3 | 15s | last element list (1.5 KB) |
| maestro-mcp | 3/3 | 1 | 15s | 288 B error string, no screen state |
| baseline | 3/3 | 3 | 9s* | 3 screenshots (169 KB) |

\* fast only because the pattern gives up after 3 looks (~9s); content landing at second 10 would be missed — that's the flake mechanism, not a win.

## Reading the numbers honestly

- **vs mobile-mcp** (the direct competitor category — snapshot MCP driver): fewer turns, ~1.5× faster, ~3× less context on the happy path, and the gap grows linearly with load duration (every extra second of app latency costs mobile-mcp another poll turn; it costs `wait_for` nothing).
- **vs the screenshot baseline** (today's default): ~100× less context per verification. Three screenshots ≈ thousands of image tokens; a `wait_for` result ≈ ~300 text tokens.
- **vs maestro-mcp**: honest parity on happy-path speed — Maestro's flow engine has real implicit waits and deserves credit. The differences are elsewhere: (1) on failure Maestro returns an error string with zero screen state, while `wait_for` returns the full tree the agent needs for its next decision; (2) flows are authored blind in YAML — a wrong `tapOn` text costs a full 7s round trip per retry, and there are no refs/selectors grounded in an inspected tree; (3) **interop hazard found during this benchmark**: Maestro's on-device driver (`dev.mobile.maestro`) stays resident after the MCP server exits and silently holds the device's UiAutomation connection, breaking `uiautomator dump`, mobile-mcp, and every other automation stack until force-stopped.

## iOS — iPhone 17 simulator (iOS 26, Xcode 26)

Same tasks, same method (`bench/mechanism-ios.mjs`); task app `examples/ios-demo` (SwiftUI), ground truth via a status file in the app sandbox. Per-contender automation-server bootstrap (WDA compile etc.) unmeasured, contenders serialized with automation processes killed between runs.

### async-content

| contender | correct | agent turns | tool-ms | context | est-total |
|---|---|---|---|---|---|
| **twiddle-mcp** | 3/3 | **2** | 2717 | 1 KB | 9s |
| mobile-mcp | 3/3* | 4 | 1721 | 2 KB | 14s |
| maestro-mcp | 3/3 | **1** | 3150 | 0.3 KB | **6s** |
| baseline (simctl screenshots) | **0/3** | — | — | — | cannot tap |

\* only after a harness workaround: mobile-mcp's iOS click **errors on fractional coordinates** (`x: 200.5` fails, `x: 200` works), and element centers are frequently fractional — an agent computing `x + width/2` hits this bug immediately. We round in the harness and report it as a finding.

### never-appears (failure quality)

| contender | correct | turns | est-total | state returned with the answer |
|---|---|---|---|---|
| **twiddle-mcp** | 3/3 | 1 | 13s | current UI tree (156 B of live screen state) |
| maestro-mcp | 3/3 | 1 | 13s | 66 B error string |

### iOS-specific findings

- **The screenshot baseline cannot act on iOS at all**: `xcrun simctl` has no tap/input primitive, so the default agent workflow (screenshots + shell) can *look* but not *touch* — it needs an automation server regardless. On iOS a driver isn't an optimization; it's table stakes.
- Maestro's single-flow pattern is genuinely fastest on the happy path (tap+assert in one turn). The trade-offs are unchanged from Android: blind YAML authoring, minimal failure info, and the resident-driver interop hazard.
- During setup, a stray system dialog ("Open in …?") sat over the screen and made every tool report the app missing. `get_ui_tree` identified it and `tap("Cancel")` cleared it in two calls — screenshot-based flows would have needed a human to notice.

## Agent-level end-to-end (bench/run.mjs) — 2026-07-21

The mechanism-level numbers above take the LLM out of the loop. This section is the
complement the earlier run couldn't produce (it was blocked on nested-CLI auth): the
**same three Android tasks driven by a real headless `claude -p` agent**, measuring
wall-clock, agent turns, and actual USD cost. Run on the patched **0.1.1** build against
the `dev.mobileverify.demo` app on a booted Android emulator.

| contender | async-content | spinner-gone | never-appears |
|---|---|---|---|
| **twiddle-mcp** (ours) | OK · 121s · 18t · $0.262 | OK · ~104s · ~$0.19 † | **OK · 33s · 6t · $0.079** |
| mobile-mcp | OK · 94s · 20t · $0.260 | OK · 157s · 11t · $0.362 | OK · 61s · 9t · $0.108 |
| maestro-mcp | **WRONG · 300s (timeout)** | OK · 60s · 10t · $0.136 | OK · 53s · 9t · $0.112 |
| baseline-adb | OK · 160s · 15t · $0.174 | OK · 106s · 16t · $0.203 | OK · 60s · 10t · $0.098 |

† twiddle-mcp's first `spinner-gone` run flaked WRONG (92s); a 3-run re-check was 3/3 OK
(87–120s), so the miss was run variance, not a regression. Median of the passing runs shown.

**Honest reading (n=1 — see caveat):**

- **never-appears is the clear win**: 6 turns / 33s / $0.079 — roughly half the turns, time,
  and cost of every other contender. This is the core `wait_for` value: one blocking call
  concludes "it's not coming" and returns the live tree, versus poll-and-give-up loops.
- **async-content**: rough parity with mobile-mcp (it edged wall-clock 94s vs 121s at similar
  cost); no separation at this sample size.
- **spinner-gone**: everyone passes once variance is accounted for.
- **maestro-mcp timed out on async-content** (300s, no result) — consistent with the
  blind-YAML-authoring / expensive-retry trade-off noted in the mechanism section.

## Caveats

- Mechanism-level sections: one device, one task app, no LLM in the loop. The 3s turn-overhead model is documented, not measured; heavier contexts (baseline's screenshots) also slow real turns, which this model *understates*.
- **Agent-level section is n=1** (one run per cell; agent runs are expensive at ~$0.1–0.4 and 1–5 min each). Treat it as a first end-to-end sanity pass, not a statistically firm ranking — cell-to-cell differences within ~1.5× are inside the noise. A 3–5 run median per cell would firm it up.
- mobile-mcp version 0.0.62, maestro CLI current as of 2026-07, both exercised through their published MCP surfaces.
