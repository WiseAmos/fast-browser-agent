// End-to-end demo: snapshot -> streaming planner -> macro execution -> diff.
// Uses the LLM planner if LLM_API_KEY is set, else the deterministic demo planner.
import { Broker } from "./broker.ts";
import { formatDiff, formatSnapshot } from "./diff.ts";
import { startFixtureServer } from "./fixtures.ts";
import { LlmPlanner, llmConfigFromEnv } from "./llm-planner.ts";
import { DemoPlanner } from "./planner.ts";
import { SessionManager } from "./session.ts";
import { TASKS } from "./tasks.ts";

async function main(): Promise<void> {
  const { server, base } = await startFixtureServer();
  const broker = await Broker.open();
  try {
    const task = TASKS[Number(process.argv[2] ?? 0)] ?? TASKS[0];
    await broker.goto(base + task.path);
    console.log("=== snapshot the planner sees ===\n" + formatSnapshot(broker.lastSnapshot!));
    const cfg = llmConfigFromEnv();
    const planner = cfg ? new LlmPlanner(cfg) : new DemoPlanner(task.steps);
    console.log(`\nplanner: ${cfg ? `LLM ${cfg.model} @ ${cfg.baseUrl}` : "deterministic demo (set LLM_API_KEY for NVIDIA NIM/OpenAI)"}`);
    const session = new SessionManager(broker, 30);
    broker.onDiff = (d) => session.pushDiff(d);
    const result = await session.runGoal(planner, task.goal, 6, task.verify);
    console.log("\n=== result ===");
    console.log(`status=${result.status} rounds=${result.rounds ?? 1} total=${result.totalMs.toFixed(0)}ms ` +
      `time-to-first-action=${result.timeToFirstActionMs?.toFixed(0)}ms extracted=${JSON.stringify(result.extracted)}`);
    if (result.verification) console.log(`verification: ${result.verification.ok ? "PASS" : "FAIL"} ` +
      [...result.verification.checks, ...result.verification.failures].join(" | "));
    for (const s of result.steps) console.log(`  ${s.ok ? "ok " : "FAIL"} ${s.step.do} ${s.ms.toFixed(1)}ms ${s.detail ?? ""}`);
    if (result.diff) console.log("\n=== final diff ===\n" + formatDiff(result.diff));
  } finally {
    await broker.close();
    server.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
