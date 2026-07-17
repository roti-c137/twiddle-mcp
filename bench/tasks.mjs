/**
 * Benchmark tasks. Each runs against the demo app (dev.mobileverify.demo)
 * on the Android emulator — deterministic: fresh relaunch, fixed 2s async load.
 * Prompts are tool-agnostic; each MCP server (or the adb baseline) gets the
 * same words. `grade` returns true when the agent's final answer is correct.
 */
export const TASKS = [
  {
    id: "async-content",
    prompt:
      "An Android emulator is running with the app dev.mobileverify.demo installed. " +
      "Force-stop and launch the app, tap the 'Load Data' button, wait for loading to complete, " +
      "and report the exact status text shown when it finishes. Reply with ONLY the status text.",
    grade: (answer) => /welcome back, tyler/i.test(answer),
  },
  {
    id: "spinner-gone",
    prompt:
      "An Android emulator is running with the app dev.mobileverify.demo installed. " +
      "Force-stop and launch the app, tap the 'Load Data' button, and determine whether the loading " +
      "spinner is still visible AFTER loading completes. Reply with ONLY the word VISIBLE or GONE.",
    grade: (answer) => /\bGONE\b/i.test(answer) && !/\bVISIBLE\b/i.test(answer),
  },
  {
    id: "never-appears",
    prompt:
      "An Android emulator is running with the app dev.mobileverify.demo installed. " +
      "Force-stop and launch the app, then determine whether the text 'Sync Complete' appears anywhere " +
      "in the app within about 10 seconds. Reply with ONLY the word YES or NO.",
    grade: (answer) => /\bNO\b/i.test(answer) && !/\bYES\b/i.test(answer),
  },
];

export const CONTENDERS = [
  {
    id: "mobile-verify-mcp",
    kind: "mcp",
    mcpConfig: {
      mcpServers: {
        mobile: { command: "node", args: [new URL("../dist/index.js", import.meta.url).pathname] },
      },
    },
    allowedTools: ["mcp__mobile"],
  },
  {
    id: "mobile-mcp",
    kind: "mcp",
    mcpConfig: {
      mcpServers: {
        mobile: { command: "npx", args: ["-y", "@mobilenext/mobile-mcp@latest"] },
      },
    },
    allowedTools: ["mcp__mobile"],
  },
  {
    id: "maestro-mcp",
    kind: "mcp",
    mcpConfig: {
      mcpServers: {
        mobile: { command: "maestro", args: ["mcp"] },
      },
    },
    allowedTools: ["mcp__mobile"],
  },
  {
    id: "baseline-adb",
    kind: "bash",
    promptSuffix:
      " You have no mobile automation tools. Use the Bash tool with adb: " +
      "`adb shell` for app control and input taps, `adb exec-out screencap -p > /tmp/s.png` plus the Read tool " +
      "to look at the screen, and sleep between checks as needed.",
    allowedTools: ["Bash(adb:*)", "Bash(sleep:*)", "Read"],
  },
];
