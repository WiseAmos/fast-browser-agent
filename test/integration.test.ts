import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Broker } from "../src/broker.ts";
import { startFixtureServer } from "../src/fixtures.ts";
import { DemoPlanner } from "../src/planner.ts";
import { SessionManager } from "../src/session.ts";
import { TASKS } from "../src/tasks.ts";

let broker: Broker, base: string, server: any;

before(async () => {
  ({ server, base } = await startFixtureServer());
  broker = await Broker.open();
});
after(async () => { await broker.close(); server.close(); });

test("snapshot: pruned AX tree with stable refs and bounds", async () => {
  await broker.goto(base + "/search");
  const snap = broker.lastSnapshot!;
  const box = snap.nodes.find((n) => n.role === "searchbox");
  const btn = snap.nodes.find((n) => n.role === "button" && n.name === "Search");
  assert.ok(box && btn, "searchbox + button present");
  assert.match(box!.ref, /^e\d+$/);
  assert.ok(btn!.bounds && btn!.bounds.w > 0, "button has bounds");
  const again = await broker.snapshot();
  assert.equal(again.nodes.find((n) => n.role === "searchbox")!.ref, box!.ref,
    "refs stable across snapshots");
});

test("macro: all benchmark tasks pass via streaming planner (1 model call each)", async () => {
  for (const task of TASKS) {
    await broker.goto(base + task.path);
    const planner = new DemoPlanner(task.steps);
    const session = new SessionManager(broker, 30);
    broker.onDiff = (d) => session.pushDiff(d);
    const r = await session.run(planner.start(task.goal, broker.lastSnapshot));
    broker.onDiff = null;
    assert.equal(r.status, "done", `${task.name}: ${r.reason ?? ""}`);
    assert.equal(planner.calls, 1);
    for (const [k, v] of Object.entries(task.expectExtract ?? {})) {
      assert.ok((r.extracted[k] ?? "").includes(v), `${task.name} extract ${k}`);
    }
  }
});

test("macro: assertion failure escalates with reason + diff, stops early", async () => {
  await broker.goto(base + "/search");
  const r = await broker.executeMacro([
    { do: "fill", query: { role: "searchbox" }, text: "shoes",
      assert: { value: "boots" } }, // deliberately wrong
    { do: "click", query: { role: "button", name_contains: "Search" } },
  ]);
  assert.equal(r.status, "assertion_failed");
  assert.equal(r.failedStep, 0);
  assert.match(r.reason!, /assert value/);
  assert.ok(r.diff, "diff attached for replan");
});

test("consent gate: irreversible-looking click blocked without consent", async () => {
  await broker.goto(base + "/flow");
  // "Confirm booking" is not in the gate list; use a synthetic check via
  // executeStep on a button renamed by the fixture flow is overkill —
  // instead verify gate logic directly against a pay-labelled page.
  await broker.evaluate(`document.body.innerHTML = '<button>Pay now</button>'`);
  await broker.snapshot();
  const r = await broker.executeMacro([
    { do: "click", query: { role: "button", name_contains: "Pay" } },
  ]);
  assert.equal(r.status, "blocked");
  assert.match(r.reason!, /consent gate/);
});

test("wait_for: event-driven on delayed content, no fixed sleep", async () => {
  await broker.goto(base + "/dynamic");
  const t0 = performance.now();
  const r = await broker.executeMacro([
    { do: "click", query: { role: "button", name_contains: "Load report" } },
    { do: "wait_for", any: [{ text: "Quarterly revenue" }], timeout_ms: 5000 },
  ]);
  const elapsed = performance.now() - t0;
  assert.equal(r.status, "done");
  assert.ok(elapsed >= 700 && elapsed < 2500,
    `waited for the 800ms content, not a blind sleep (${elapsed.toFixed(0)}ms)`);
});
