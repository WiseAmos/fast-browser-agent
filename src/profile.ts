// Broker profiler: where does per-action time go?
// Wraps the CDP client to count round trips + summed round-trip ms per
// method, and times each broker verb on local fixtures (median of REPS,
// fresh page per rep unless noted). Localhost only, no model calls.
// Usage: npm run profile
import { Broker } from "./broker.ts";
import { startFixtureServer } from "./fixtures.ts";
import { DemoPlanner } from "./planner.ts";
import { SessionManager } from "./session.ts";
import { TASKS } from "./tasks.ts";

const REPS = 15;
const MACRO_REPS = 5;

interface CdpStat { count: number; ms: number }
let stats = new Map<string, CdpStat>();
function instrument(broker: Broker): void {
  const cdp = (broker as any).cdp;
  const orig = cdp.send.bind(cdp);
  cdp.send = async (method: string, params?: any, useSession?: boolean) => {
    const t0 = performance.now();
    try { return await orig(method, params, useSession); }
    finally {
      const s = stats.get(method) ?? { count: 0, ms: 0 };
      s.count++; s.ms += performance.now() - t0;
      stats.set(method, s);
    }
  };
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

interface Row {
  name: string; medianMs: number; minMs: number; cdpCalls: number;
  breakdown: string; samples: number[];
}

async function measure(
  name: string,
  setup: () => Promise<void>,
  fn: () => Promise<void>,
  reps = REPS,
): Promise<Row> {
  const samples: number[] = [];
  const runs: { ms: number; stats: Map<string, CdpStat> }[] = [];
  for (let i = 0; i < reps; i++) {
    stats = new Map(); // throwaway: setup traffic must not leak into a run
    await setup();
    const runStats = new Map<string, CdpStat>();
    stats = runStats;
    const t0 = performance.now();
    await fn();
    const ms = performance.now() - t0;
    samples.push(ms);
    runs.push({ ms, stats: runStats });
  }
  const med = median(samples);
  const medRun = runs.reduce((a, b) =>
    Math.abs(b.ms - med) < Math.abs(a.ms - med) ? b : a);
  const breakdown = [...medRun.stats.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .map(([m, s]) => `${m.replace(/^(Accessibility|DOM|Input|Runtime|Page)\./, "$1.")}×${s.count} (${s.ms.toFixed(2)}msΣ)`)
    .join(", ");
  const cdpCalls = [...medRun.stats.values()].reduce((a, s) => a + s.count, 0);
  return { name, medianMs: med, minMs: Math.min(...samples), cdpCalls, breakdown, samples };
}

async function main(): Promise<void> {
  const { server, base } = await startFixtureServer();
  const broker = await Broker.open();
  instrument(broker);
  const rows: Row[] = [];
  const refOf = (role: string, name: string) =>
    broker.lastSnapshot!.nodes.find((n) => n.role === role && n.name.includes(name))!.ref;
  const injectBig = () => broker.evaluate(`(() => {
    let h = "<h1>Big</h1>";
    for (let i = 0; i < 100; i++) h += '<button>Btn ' + i + '</button>';
    for (let i = 0; i < 100; i++) h += '<input aria-label="Field ' + i + '">';
    for (let i = 0; i < 100; i++) h += '<a href="/item">Link ' + i + '</a>';
    document.body.innerHTML = h;
  })()`);
  try {
    // Warm up Chrome/JIT so first-rep effects don't pollute medians.
    await broker.goto(base + "/form");
    await broker.executeStep({ do: "click", query: { role: "checkbox", name_contains: "Subscribe" } }, {});

    rows.push(await measure("snapshot /search (after goto)",
      async () => { await broker.goto(base + "/search"); },
      async () => { await broker.snapshot(); }));
    rows.push(await measure("snapshot /form (after goto)",
      async () => { await broker.goto(base + "/form"); },
      async () => { await broker.snapshot(); }));
    // Warm: repeated snapshot of an unchanged page (runGoal/verify pattern).
    await broker.goto(base + "/form");
    rows.push(await measure("snapshot /form (warm repeat)",
      async () => {},
      async () => { await broker.snapshot(); }));
    rows.push(await measure("snapshot big page 300 interactive (cold bounds)",
      async () => { await broker.goto(base + "/search"); await injectBig(); },
      async () => { await broker.snapshot(); }));
    await broker.goto(base + "/search"); await injectBig(); await broker.snapshot();
    rows.push(await measure("snapshot big page 300 interactive (warm repeat)",
      async () => {},
      async () => { await broker.snapshot(); }));

    let ref = "";
    rows.push(await measure("click by ref",
      async () => { await broker.goto(base + "/form"); ref = refOf("checkbox", "Subscribe"); },
      async () => { await broker.executeStep({ do: "click", ref }, {}); }));
    rows.push(await measure("click by query",
      async () => { await broker.goto(base + "/form"); },
      async () => {
        await broker.executeStep(
          { do: "click", query: { role: "checkbox", name_contains: "Subscribe" } }, {});
      }));
    rows.push(await measure("fill by ref",
      async () => { await broker.goto(base + "/form"); ref = refOf("textbox", "Name"); },
      async () => { await broker.executeStep({ do: "fill", ref, text: "Alex" }, {}); }));
    rows.push(await measure("fill by query (+assert value)",
      async () => { await broker.goto(base + "/form"); },
      async () => {
        await broker.executeStep(
          { do: "fill", query: { role: "textbox", name_contains: "Name" },
            text: "Alex", assert: { value: "Alex" } }, {});
      }));
    rows.push(await measure("press Tab",
      async () => { await broker.goto(base + "/search"); },
      async () => { await broker.executeStep({ do: "press", key: "Tab" }, {}); }));
    rows.push(await measure("scroll",
      async () => { await broker.goto(base + "/form"); },
      async () => { await broker.executeStep({ do: "scroll", dy: 300 }, {}); }));
    rows.push(await measure("extract by ref",
      async () => { await broker.goto(base + "/search"); ref = refOf("button", "Search"); },
      async () => { await broker.executeStep({ do: "extract", ref, into: "x" }, {}); }));
    rows.push(await measure("extract by query",
      async () => { await broker.goto(base + "/search"); },
      async () => {
        await broker.executeStep(
          { do: "extract", query: { role: "button", name_contains: "Search" }, into: "x" }, {});
      }));
    rows.push(await measure("extract_text",
      async () => { await broker.goto(base + "/search"); },
      async () => {
        await broker.executeStep(
          { do: "extract_text", text_contains: "Fixture Search", into: "x" }, {});
      }));
    rows.push(await measure("wait_for (already satisfied)",
      async () => { await broker.goto(base + "/search"); },
      async () => {
        await broker.executeStep({ do: "wait_for", any: [{ text: "Fixture Search" }] }, {});
      }));
    rows.push(await measure("assert text",
      async () => { await broker.goto(base + "/search"); },
      async () => {
        await broker.executeStep({ do: "assert", assert: { text: "Fixture Search" } }, {});
      }));
    rows.push(await measure("goto /search (load+snapshot)",
      async () => { await broker.goto(base + "/form"); },
      async () => { await broker.goto(base + "/search"); }));

    // Full bench tasks through SessionManager.runGoal (as bench.ts does),
    // goto excluded, goal verification included.
    let macroTotal = 0;
    for (const task of TASKS) {
      const row = await measure(`macro ${task.name}`,
        async () => { await broker.goto(base + task.path); },
        async () => {
          const planner = new DemoPlanner(task.steps);
          const session = new SessionManager(broker, 30);
          broker.onDiff = (d) => session.pushDiff(d);
          const r = await session.runGoal(planner, task.goal, 6, task.verify);
          broker.onDiff = null;
          if (r.status !== "done") throw new Error(`${task.name}: ${r.status} ${r.reason ?? ""}`);
        }, MACRO_REPS);
      macroTotal += row.medianMs;
      rows.push(row);
    }

    console.log(`\nBroker profile (median of ${REPS} reps, macros ${MACRO_REPS}; ` +
      `CDP Σms = summed round-trip ms, parallel calls overlap)\n`);
    console.log("| scenario | median ms | min ms | CDP calls (median run) |");
    console.log("|---|---|---|---|");
    for (const r of rows) {
      console.log(`| ${r.name} | ${r.medianMs.toFixed(2)} | ${r.minMs.toFixed(2)} | ${r.cdpCalls} |`);
    }
    const actionRows = rows.filter((r) =>
      /^(click|fill|press|scroll|extract|wait_for|assert)/.test(r.name));
    const pooled = actionRows.flatMap((r) => r.samples);
    console.log(`\nPooled broker-action median (click/fill/press/scroll/extract/wait/assert): ` +
      `${median(pooled).toFixed(2)}ms over ${pooled.length} samples`);
    console.log(`Macro tasks total (sum of medians): ${macroTotal.toFixed(1)}ms`);
    console.log("\nCDP breakdown (median run):");
    for (const r of rows) console.log(`  ${r.name}: ${r.breakdown || "(none)"}`);
  } finally {
    await broker.close();
    server.close();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
