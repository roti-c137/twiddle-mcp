/**
 * Competitive benchmark: each contender × each task × N runs, via headless
 * `claude -p`. Captures wall-clock, tokens, cost, and graded correctness.
 *
 *   node bench/run.mjs                 # full matrix
 *   node bench/run.mjs --runs 3
 *   node bench/run.mjs --only mobile-verify-mcp --task async-content
 */
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { CONTENDERS, TASKS } from "./tasks.mjs";

const execFileP = promisify(execFile);
const args = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const RUNS = Number(flag("runs", "3"));
const ONLY = flag("only", null);
const TASK = flag("task", null);
const PER_RUN_TIMEOUT_MS = 300_000;

mkdirSync(new URL("./results", import.meta.url).pathname, { recursive: true });

async function runOnce(contender, task, runIdx) {
  const prompt = task.prompt + (contender.promptSuffix ?? "");
  const cliArgs = ["-p", prompt, "--output-format", "json", "--allowedTools", contender.allowedTools.join(",")];
  if (contender.kind === "mcp") {
    const cfgPath = new URL(`./results/.mcp-${contender.id}.json`, import.meta.url).pathname;
    writeFileSync(cfgPath, JSON.stringify(contender.mcpConfig));
    cliArgs.push("--strict-mcp-config", "--mcp-config", cfgPath);
  }

  const started = Date.now();
  try {
    const { stdout } = await execFileP("claude", cliArgs, {
      timeout: PER_RUN_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
      // Strip the parent Claude Code session's env (proxy base URL, session
      // ids) so nested headless sessions authenticate like a fresh terminal.
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          ([k]) => !/^(CLAUDE|ANTHROPIC|AI_AGENT|BAGGAGE)/.test(k),
        ),
      ),
    });
    const out = JSON.parse(stdout);
    const answer = out.result ?? "";
    return {
      contender: contender.id,
      task: task.id,
      run: runIdx,
      ok: task.grade(answer),
      wallMs: Date.now() - started,
      agentMs: out.duration_ms ?? null,
      turns: out.num_turns ?? null,
      costUsd: out.total_cost_usd ?? null,
      outputTokens: out.usage?.output_tokens ?? null,
      inputTokens: (out.usage?.input_tokens ?? 0) + (out.usage?.cache_creation_input_tokens ?? 0),
      answer: answer.slice(0, 200),
    };
  } catch (err) {
    return {
      contender: contender.id,
      task: task.id,
      run: runIdx,
      ok: false,
      wallMs: Date.now() - started,
      error: String(err.message ?? err).slice(0, 300),
    };
  }
}

const contenders = CONTENDERS.filter((c) => !ONLY || c.id === ONLY);
const tasks = TASKS.filter((t) => !TASK || t.id === TASK);
const results = [];

for (const contender of contenders) {
  for (const task of tasks) {
    for (let i = 0; i < RUNS; i++) {
      process.stderr.write(`▸ ${contender.id} / ${task.id} / run ${i + 1}…`);
      const r = await runOnce(contender, task, i + 1);
      results.push(r);
      process.stderr.write(` ${r.ok ? "OK" : "WRONG"} ${Math.round(r.wallMs / 1000)}s ${r.turns ?? "?"}t $${r.costUsd?.toFixed(3) ?? "?"}\n`);
      writeFileSync(new URL("./results/raw.json", import.meta.url).pathname, JSON.stringify(results, null, 2));
    }
  }
}

// Summary table
const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : null);
console.log("\ncontender            task            ok    med wall  med turns  med $");
for (const c of contenders) {
  for (const t of tasks) {
    const rs = results.filter((r) => r.contender === c.id && r.task === t.id);
    const okCount = rs.filter((r) => r.ok).length;
    console.log(
      `${c.id.padEnd(20)} ${t.id.padEnd(15)} ${okCount}/${rs.length}   ` +
        `${String(Math.round(median(rs.map((r) => r.wallMs)) / 1000) + "s").padEnd(9)} ` +
        `${String(median(rs.filter((r) => r.turns).map((r) => r.turns)) ?? "?").padEnd(10)} ` +
        `${median(rs.filter((r) => r.costUsd).map((r) => r.costUsd))?.toFixed(3) ?? "?"}`,
    );
  }
}
