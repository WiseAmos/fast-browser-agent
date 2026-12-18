// End-to-end demo: snapshot -> planner (actions stream out, executed
// early; diffs are local/replan-only) -> macro execution -> diff.
// Uses the LLM planner if LLM_API_KEY is set, else the deterministic demo planner.
// Runs the task twice with site memory enabled: run 1 plans (and records the
// verified macro), run 2 replays it deterministically at 0 model calls.
// Cache is in-memory by default (the fixture server port is ephemeral, so a
// persisted file would never hit); set SITE_MEMORY_PATH to persist it.
import { Broker } from "./broker.ts";
import { formatDiff, formatSnapshot } from "./diff.ts";
import { startFixtureServer } from "./fixtures.ts";
import { LlmPlanner, llmConfigFromEnv } from "./llm-planner.ts";
import { DemoPlanner } from "./planner.ts";
import { SessionManager } from "./session.ts";
import { SiteMemory } from "./site-memory.ts";
import { TASKS } from "./tasks.ts";

async function main(): Promise<void> {
  const { server, base } = await startFixtureServer();
  const broker = await Broker.open();
  try {
    const task = TASKS[Number(process.argv[2] ?? 0)] ?? TASKS[0];
    const cfg = llmConfigFromEnv();
    const makePlanner = () => cfg ? new LlmPlanner(cfg) : new DemoPlanner(task.steps);
    console.log(`planner: ${cfg ? `LLM ${cfg.model} @ ${cfg.baseUrl}` : "deterministic demo (set LLM_API_KEY for NVIDIA NIM/OpenAI)"}`);
    const memory = process.env.SITE_MEMORY_PATH
      ? new SiteMemory({ path: process.env.SITE_MEMORY_PATH })
      : new SiteMemory({ persist: false });
    console.log(`site memory: ${memory.path ?? "in-memory (set SITE_MEMORY_PATH to persist)"}`);
    for (let run = 1; run <= 2; run++) {
      await broker.goto(base + task.path);
      if (run === 1) {
        console.log("\n=== snapshot the planner sees ===\n" + formatSnapshot(broker.lastSnapshot!));
      }
      const planner = makePlanner();
      const session = new SessionManager(broker, 30);
      broker.onDiff = (d) => session.pushDiff(d);
      const result = await session.runGoal(planner, task.goal, 6, task.verify,
        { siteMemory: memory });
      broker.onDiff = null;
      console.log(`\n=== run ${run}${run === 2 ? " (repeat: site-memory replay)" : ""} ===`);
      console.log(`status=${result.status} rounds=${result.rounds ?? 1} model-calls=${planner.calls} ` +
        `total=${result.totalMs.toFixed(0)}ms ` +
        `time-to-first-action=${result.timeToFirstActionMs?.toFixed(0)}ms extracted=${JSON.stringify(result.extracted)}`);
      if (result.memory) console.log(`memory: hit=${result.memory.hit} ` +
        `replayOk=${result.memory.replayOk ?? "-"} recorded=${result.memory.recorded ?? "-"} ` +
        `${result.memory.reason ?? ""}`);
      if (result.verification) console.log(`verification: ${result.verification.ok ? "PASS" : "FAIL"} ` +
        [...result.verification.checks, ...result.verification.failures].join(" | "));
      for (const s of result.steps) console.log(`  ${s.ok ? "ok " : "FAIL"} ${s.step.do} ${s.ms.toFixed(1)}ms ${s.detail ?? ""}`);
      if (run === 1 && result.diff) console.log("\n=== final diff ===\n" + formatDiff(result.diff));
    }
  } finally {
    await broker.close();
    server.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
