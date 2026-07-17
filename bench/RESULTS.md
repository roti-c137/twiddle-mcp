# Benchmark results — 2026-07-17

**Setup.** Pixel 9 AVD (Android 16, arm64 emulator, headless) on an Apple Silicon Mac. Task app: `examples/android-demo` (button → 2s async load → status text; in-app 1Hz clock as volatility bait). Each contender is driven over MCP stdio through its *canonical agent pattern* (the sequence of tool calls a coding agent actually makes), medians of 3 runs after a 5-run shakedown with identical results. Harness: `bench/mechanism.mjs`.

**Cost model.** Every tool result forces an LLM round trip before the next call. We report measured tool time and context bytes, plus `est-total = tool-ms + turns × 3s` as a documented model of agent latency between calls. `bench/run.mjs` runs the same tasks end-to-end through headless `claude -p` sessions (agent-level, measures real tokens/cost) — blocked in this environment on CLI auth; run it after `claude login`.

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

## Caveats

- One device, one task app, mechanism-level (no LLM in the loop). The 3s turn-overhead model is documented, not measured; heavier contexts (baseline's screenshots) also slow real turns, which this model *understates*.
- iOS not yet benchmarked (all four contenders support it; the e2e works — see scratch/e2e-mcp.mjs).
- mobile-mcp version 0.0.62, maestro CLI current as of 2026-07, both exercised through their published MCP surfaces.
