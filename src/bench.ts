// Benchmark: macro mode (deterministic planner, actions executed as
// yielded — no LLM streaming is measured here) vs naive
// screenshot-per-step baseline.
// Baseline model latency is SIMULATED (labelled): each step pays a real
// screenshot capture + a fixed simulated vision-model round trip, which
// is the loop this project exists to delete. Everything else is measured.
import { Broker } from "./broker.ts";
import { startFixtureServer } from "./fixtures.ts";
import { DemoPlanner } from "./planner.ts";
import { SessionManager } from "./session.ts";
import { SiteMemory } from "./site-memory.ts";
import { TASKS, type BenchTask } from "./tasks.ts";

const SIMULATED_MODEL_MS = 1200; // per screenshot-loop step (simulated)
const RUNS = 3;

interface Row {
  task: string; mode: string; ok: boolean; totalMs: number;
  ttfaMs: number | null; actions: number; modelCalls: number; actionsPerSec: number;
}

async function runMacro(broker: Broker, base: string, task: BenchTask): Promise<Row> {
  await broker.goto(base + task.path);
  const planner = new DemoPlanner(task.steps);
  const session = new SessionManager(broker, 30);
  broker.onDiff = (d) => session.pushDiff(d);
  const t0 = performance.now();
  const result = await session.runGoal(planner, task.goal, 6, task.verify);
  broker.onDiff = null;
  const totalMs = performance.now() - t0;
  const ok = result.status === "done" && Object.entries(task.expectExtract ?? {})
    .every(([k, v]) => (result.extracted[k] ?? "").includes(v));
  if (!ok) console.error(`  macro ${task.name}: ${result.status} ${result.reason ?? ""}`);
  return {
    task: task.name, mode: "macro", ok, totalMs,
    ttfaMs: result.timeToFirstActionMs, actions: result.steps.length,
    modelCalls: planner.calls, actionsPerSec: result.steps.length / (totalMs / 1000),
  };
}

/** Repeat-task mode: first run plans + records to site memory, the repeat
 *  replays the cached macro deterministically. Row reports the repeat:
 *  0 model calls is the point. In-memory cache (fixture port is ephemeral,
 *  so a persisted file would never hit across bench invocations). */
async function runMemoryRepeat(broker: Broker, base: string, task: BenchTask): Promise<Row> {
  const memory = new SiteMemory({ persist: false });
  await broker.goto(base + task.path);
  const planner1 = new DemoPlanner(task.steps);
  const session1 = new SessionManager(broker, 30);
  broker.onDiff = (d) => session1.pushDiff(d);
  const first = await session1.runGoal(planner1, task.goal, 6, task.verify,
    { siteMemory: memory });
  broker.onDiff = null;
  if (first.status !== "done" || !first.memory?.recorded) {
    console.error(`  memory ${task.name}: first run ${first.status} ` +
      `recorded=${first.memory?.recorded} ${first.memory?.reason ?? first.reason ?? ""}`);
  }
  await broker.goto(base + task.path);
  const planner2 = new DemoPlanner(task.steps);
  const session2 = new SessionManager(broker, 30);
  broker.onDiff = (d) => session2.pushDiff(d);
  const t0 = performance.now();
  const result = await session2.runGoal(planner2, task.goal, 6, task.verify,
    { siteMemory: memory });
  broker.onDiff = null;
  const totalMs = performance.now() - t0;
  const ok = result.status === "done" && planner2.calls === 0 &&
    result.memory?.replayOk === true &&
    Object.entries(task.expectExtract ?? {})
      .every(([k, v]) => (result.extracted[k] ?? "").includes(v));
  if (!ok) console.error(`  memory-repeat ${task.name}: ${result.status} ` +
    `calls=${planner2.calls} ${result.memory?.reason ?? result.reason ?? ""}`);
  return {
    task: task.name, mode: "memory-repeat", ok, totalMs,
    ttfaMs: result.timeToFirstActionMs, actions: result.steps.length,
    modelCalls: planner2.calls, actionsPerSec: result.steps.length / (totalMs / 1000),
  };
}

async function runBaseline(broker: Broker, base: string, task: BenchTask): Promise<Row> {
  await broker.goto(base + task.path);
  const extracted: Record<string, string> = {};
  let modelCalls = 0, actions = 0, ttfa: number | null = null;
  const t0 = performance.now();
  for (const step of task.steps) {
    await broker.screenshot();                                   // perceive: pixels
    await new Promise((r) => setTimeout(r, SIMULATED_MODEL_MS)); // simulated model
    modelCalls++;
    const planner = new DemoPlanner([step]);
    const session = planner.start(task.goal, broker.lastSnapshot);
    for await (const action of session.actions()) {
      await broker.executeStep(action, extracted);
      actions++;
      if (ttfa === null) ttfa = performance.now() - t0;
    }
    await broker.snapshot();
  }
  const totalMs = performance.now() - t0;
  const ok = Object.entries(task.expectExtract ?? {})
    .every(([k, v]) => (extracted[k] ?? "").includes(v));
  return {
    task: task.name, mode: "baseline(sim)", ok, totalMs, ttfaMs: ttfa,
    actions, modelCalls, actionsPerSec: actions / (totalMs / 1000),
  };
}

const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function main(): Promise<void> {
  const { server, base } = await startFixtureServer();
  const broker = await Broker.open();
  const rows: Row[] = [];
  try {
    for (const task of TASKS) {
      const runs: Row[] = [];
      for (let i = 0; i < RUNS; i++) runs.push(await runMacro(broker, base, task));
      const med = runs[0];
      med.totalMs = median(runs.map((r) => r.totalMs));
      med.ttfaMs = median(runs.map((r) => r.ttfaMs ?? 0));
      med.actionsPerSec = med.actions / (med.totalMs / 1000);
      rows.push(med);
      rows.push(await runMemoryRepeat(broker, base, task));
      rows.push(await runBaseline(broker, base, task));
    }
  } finally {
    await broker.close();
    server.close();
  }
  console.log(`\nBenchmark (macro = median of ${RUNS}; baseline model latency simulated @ ${SIMULATED_MODEL_MS}ms/step)\n`);
  console.log("| task | mode | ok | total ms | time-to-1st-action ms | actions | model calls | actions/sec |");
  console.log("|---|---|---|---|---|---|---|---|");
  for (const r of rows) {
    console.log(`| ${r.task} | ${r.mode} | ${r.ok ? "yes" : "NO"} | ${r.totalMs.toFixed(0)} | ` +
      `${r.ttfaMs?.toFixed(0) ?? "-"} | ${r.actions} | ${r.modelCalls} | ${r.actionsPerSec.toFixed(1)} |`);
  }
  const macro = rows.filter((r) => r.mode === "macro");
  const repeat = rows.filter((r) => r.mode === "memory-repeat");
  const baseRows = rows.filter((r) => r.mode === "baseline(sim)");
  const sum = (rs: Row[]) => rs.reduce((a, r) => a + r.totalMs, 0);
  console.log(`\nTotals: macro ${sum(macro).toFixed(0)}ms vs baseline(sim) ${sum(baseRows).toFixed(0)}ms ` +
    `= ${(sum(baseRows) / sum(macro)).toFixed(1)}x faster; ` +
    `model calls ${macro.reduce((a, r) => a + r.modelCalls, 0)} vs ${baseRows.reduce((a, r) => a + r.modelCalls, 0)}; ` +
    `success ${macro.filter((r) => r.ok).length}/${macro.length}`);
  console.log(`Repeat tasks (site memory): ${sum(repeat).toFixed(0)}ms total, ` +
    `${repeat.reduce((a, r) => a + r.modelCalls, 0)} model calls, ` +
    `success ${repeat.filter((r) => r.ok).length}/${repeat.length} ` +
    `(dynamic-delay repeat includes the fixture's own 800ms content delay)`);
  if (macro.some((r) => !r.ok) || repeat.some((r) => !r.ok)) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exit(1); });
