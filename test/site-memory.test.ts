import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Broker } from "../src/broker.ts";
import { startFixtureServer } from "../src/fixtures.ts";
import { DemoPlanner } from "../src/planner.ts";
import { SessionManager, type StepExecutor } from "../src/session.ts";
import {
  SiteMemory, executeReplay, normalizeGoal, siteKey, toReplaySteps,
} from "../src/site-memory.ts";
import { TASKS } from "../src/tasks.ts";
import type { MacroStep, Snapshot, StepResult } from "../src/types.ts";

const ok = (step: MacroStep): StepResult => ({ step, ok: true, ms: 1 });
const node = (ref: string, role: string, name: string) => ({ ref, role, name });

// ---------- key / normalisation ----------

test("siteKey: origin+path + normalised goal; query/hash and goal casing ignored", () => {
  assert.equal(normalizeGoal("  Search   for Shoes. "), "search for shoes");
  assert.equal(
    siteKey("https://shop.example/search?q=shoes#top", "Search for shoes"),
    siteKey("https://shop.example/search?q=boots", " search  for SHOES "));
  assert.notEqual(siteKey("https://shop.example/search", "Search for shoes"),
    siteKey("https://shop.example/cart", "Search for shoes"));
  assert.notEqual(siteKey("https://a.example/search", "Search for shoes"),
    siteKey("https://b.example/search", "Search for shoes"));
  // dates/numbers are part of the goal: different date, different macro
  assert.notEqual(siteKey("https://x.example/book", "Book for 2026-12-20"),
    siteKey("https://x.example/book", "Book for 2026-12-21"));
});

// ---------- macro conversion ----------

test("toReplaySteps: refs become role+name queries, done/screenshot dropped", () => {
  const nodes = new Map([
    ["e1", node("e1", "searchbox", "Search")],
    ["e2", node("e2", "button", "Search")],
  ]);
  const conv = toReplaySteps([
    ok({ do: "fill", ref: "e1", text: "shoes", assert: { value: "shoes" } }),
    ok({ do: "click", ref: "e2" }),
    ok({ do: "extract", query: { role: "link", name_contains: "Result Alpha" }, into: "top" }),
    ok({ do: "screenshot" }),
    ok({ do: "done" }),
    { step: { do: "press", key: "Enter" }, ok: false, ms: 1 }, // failed: excluded
  ], nodes);
  assert.deepEqual(conv.steps, [
    { do: "fill", text: "shoes", assert: { value: "shoes" },
      query: { role: "searchbox", name_contains: "Search" } },
    { do: "click", query: { role: "button", name_contains: "Search" } },
    { do: "extract", into: "top", query: { role: "link", name_contains: "Result Alpha" } },
  ]);
});

test("toReplaySteps: refuses macros that could replay wrong or unsafe", () => {
  const nodes = new Map([
    ["e1", node("e1", "button", "Pay now")],
    ["e2", node("e2", "textbox", "Password")],
    ["e3", node("e3", "button", "Delete")],
    ["e4", node("e4", "button", "Delete")],
  ]);
  // consent-gated click: consent was for one execution, never recorded
  assert.equal(toReplaySteps([ok({ do: "click", ref: "e1", consent: true })], nodes).steps, null);
  assert.match(toReplaySteps([ok({ do: "click", query: { role: "button", name_contains: "Pay" } })], nodes).reason!,
    /consent-gated/);
  // sensitive fill text is never persisted
  assert.match(toReplaySteps([ok({ do: "fill", ref: "e2", text: "hunter2" })], nodes).reason!,
    /sensitive/);
  // ambiguous duplicate role+name: query could hit the wrong element
  assert.match(toReplaySteps([ok({ do: "click", ref: "e3" })], nodes, new Set(["e3", "e4"])).reason!,
    /ambiguous/);
  // unknown ref cannot be bound to a query
  assert.equal(toReplaySteps([ok({ do: "click", ref: "e99" })], nodes).steps, null);
  // nothing but done = nothing to replay
  assert.equal(toReplaySteps([ok({ do: "done" })], nodes).steps, null);
  // benign click: a stray consent flag is stripped, not stored
  const benign = toReplaySteps(
    [ok({ do: "click", query: { role: "button", name_contains: "Create account" }, consent: true })],
    nodes);
  assert.deepEqual(benign.steps,
    [{ do: "click", query: { role: "button", name_contains: "Create account" } }]);
});

// ---------- persistence ----------

test("SiteMemory: JSON persistence, stats, invalidation, corrupt file", () => {
  const dir = mkdtempSync(join(tmpdir(), "site-memory-"));
  const path = join(dir, "cache.json");
  const url = "https://shop.example/search?session=abc";
  const steps: MacroStep[] = [{ do: "click", query: { role: "button", name_contains: "Search" } }];

  const mem = new SiteMemory({ path });
  assert.equal(mem.size, 0);
  mem.record(url, "Search for shoes", steps, { text: "Results for shoes" });
  assert.equal(mem.lookup("https://shop.example/search", "search for shoes")?.steps.length, 1);
  mem.markReplay(url, "Search for shoes", true);
  mem.markReplay(url, "Search for shoes", false);

  const reloaded = new SiteMemory(path); // string form = path
  const entry = reloaded.lookup(url, "Search for shoes")!;
  assert.equal(entry.origin, "https://shop.example");
  assert.equal(entry.path, "/search");
  assert.deepEqual(entry.verify, { text: "Results for shoes" });
  assert.equal(entry.stats.uses, 2);
  assert.equal(entry.stats.successes, 1);
  assert.equal(entry.stats.failures, 1);
  assert.ok(entry.stats.lastUsedAt);
  assert.ok(JSON.parse(readFileSync(path, "utf8")).entries.length === 1);

  assert.equal(reloaded.invalidate(url, "Search for shoes"), true);
  assert.equal(new SiteMemory({ path }).size, 0);

  writeFileSync(path, "{not json");
  assert.equal(new SiteMemory({ path }).size, 0); // corrupt cache: start empty, no throw

  const ephemeral = new SiteMemory({ persist: false });
  ephemeral.record(url, "Search for shoes", steps);
  assert.equal(ephemeral.path, null);
  assert.equal(ephemeral.size, 1);
});

// ---------- runGoal record + replay with a fake executor ----------

/** Tiny fake page; refs can be renumbered between visits. */
function fakePage() {
  const state = { text: "", buttonName: "Search", executed: [] as MacroStep[] };
  const executor: StepExecutor & { reset(refBase: number): void } = {
    lastSnapshot: null,
    reset(refBase: number) {
      state.text = "";
      this.lastSnapshot = {
        rev: 1, url: "http://site.test/search", title: "Search", capturedAt: 0,
        nodes: [
          node(`e${refBase}`, "searchbox", "Search"),
          node(`e${refBase + 1}`, "button", state.buttonName),
        ],
      } as Snapshot;
    },
    async snapshot() { return this.lastSnapshot!; },
    async pageText() { return state.text; },
    async executeStep(step: MacroStep, extracted: Record<string, string>) {
      state.executed.push(step);
      const nodesNow = this.lastSnapshot!.nodes;
      const target = (step as any).ref
        ? nodesNow.find((n) => n.ref === (step as any).ref)
        : (step as any).query
          ? nodesNow.find((n) => n.role === (step as any).query.role &&
              n.name.includes((step as any).query.name_contains ?? ""))
          : undefined;
      if ((step.do === "click" || step.do === "fill" || step.do === "extract") && !target) {
        throw new Error(`target not found: ${JSON.stringify((step as any).ref ?? (step as any).query)}`);
      }
      if (step.do === "click" && target!.role === "button") {
        state.text = "Results for shoes";
        this.lastSnapshot = { ...this.lastSnapshot!, rev: 2, nodes: [
          ...nodesNow, node("e50", "link", "Result Alpha — $129")] };
      }
      if (step.do === "extract") extracted[step.into] = target!.name;
      return { step, ok: true, ms: 1 };
    },
  };
  executor.reset(1);
  return { state, executor };
}

function scriptedPlanner(rounds: MacroStep[][]) {
  return {
    calls: 0, goals: [] as string[],
    start(goal: string) {
      this.goals.push(goal);
      const actions = rounds[Math.min(this.calls, rounds.length - 1)];
      this.calls++;
      return { pushDiff() {}, interrupt() {},
        async *actions() { yield* actions; } };
    },
  };
}

const VERIFY = { text: "Results for shoes", extracted: { top: "Result Alpha" } };
const PLAN: MacroStep[] = [
  { do: "fill", ref: "e1", text: "shoes" },
  { do: "click", ref: "e2" },
  { do: "extract", query: { role: "link", name_contains: "Result Alpha" }, into: "top" },
  { do: "done" },
];

test("runGoal+memory: record after verification, replay at 0 planner calls despite ref renumbering", async () => {
  const { executor } = fakePage();
  const memory = new SiteMemory({ persist: false });
  const planner = scriptedPlanner([PLAN]);

  const first = await new SessionManager(executor, 5)
    .runGoal(planner as any, "Search for shoes", 6, VERIFY, { siteMemory: memory });
  assert.equal(first.status, "done");
  assert.equal(planner.calls, 1);
  assert.equal(first.memory?.hit, false);
  assert.equal(first.memory?.recorded, true);
  assert.equal(memory.size, 1);
  // stored macro is query-bound, no refs survive
  assert.ok(!JSON.stringify(memory.entries()[0].steps).includes('"ref"'));

  executor.reset(7); // repeat visit: same page, refs renumbered e1/e2 -> e7/e8
  const second = await new SessionManager(executor, 5)
    .runGoal(planner as any, "Search for shoes", 6, VERIFY, { siteMemory: memory });
  assert.equal(second.status, "done");
  assert.equal(planner.calls, 1); // planner never ran again: 0 model calls
  assert.equal(second.rounds, 0);
  assert.equal(second.memory?.hit, true);
  assert.equal(second.memory?.replayOk, true);
  assert.equal(second.extracted.top, "Result Alpha — $129");
  assert.equal(memory.entries()[0].stats.successes, 1);
});

test("runGoal+memory: replay step failure invalidates, falls back, re-records", async () => {
  const { state, executor } = fakePage();
  const memory = new SiteMemory({ persist: false });
  const planner = scriptedPlanner([PLAN, [
    { do: "click", query: { role: "button", name_contains: "Go" } },
    { do: "extract", query: { role: "link", name_contains: "Result Alpha" }, into: "top" },
    { do: "done" },
  ]]);
  await new SessionManager(executor, 5)
    .runGoal(planner as any, "Search for shoes", 6, VERIFY, { siteMemory: memory });

  state.buttonName = "Go"; // site redesigned the button: cached query misses
  executor.reset(7);
  const r = await new SessionManager(executor, 5)
    .runGoal(planner as any, "Search for shoes", 6, VERIFY, { siteMemory: memory });
  assert.equal(r.status, "done");
  assert.equal(planner.calls, 2); // fell back to the planner
  assert.equal(r.memory?.hit, true);
  assert.equal(r.memory?.replayOk, false);
  assert.equal(r.memory?.recorded, true); // re-recorded the new macro
  assert.match(planner.goals[1], /CACHED REPLAY FAILED/);
  const entry = memory.entries()[0];
  assert.ok(JSON.stringify(entry.steps).includes('"Go"'));
  assert.equal(entry.stats.uses, 1);     // stats carried over invalidation
  assert.equal(entry.stats.failures, 1);
});

test("runGoal+memory: replay verification failure invalidates and falls back", async () => {
  const { executor } = fakePage();
  const memory = new SiteMemory({ persist: false });
  // Seed a stale macro that executes cleanly but no longer achieves the goal.
  memory.record("http://site.test/search", "Search for shoes",
    [{ do: "fill", query: { role: "searchbox", name_contains: "Search" }, text: "shoes" }],
    VERIFY);
  const planner = scriptedPlanner([PLAN]);
  const r = await new SessionManager(executor, 5)
    .runGoal(planner as any, "Search for shoes", 6, VERIFY, { siteMemory: memory });
  assert.equal(r.status, "done");
  assert.equal(planner.calls, 1);
  assert.equal(r.memory?.replayOk, false);
  assert.match(r.memory?.reason ?? "", /verification failed/);
  // Re-recorded macro = replay prefix (fill) + planner continuation
  // (fill/click/extract): exactly the sequence that just succeeded.
  assert.equal(memory.entries()[0].steps.length, 4);
});

test("runGoal+memory: never records without verification PASS", async () => {
  const { executor } = fakePage();
  const memory = new SiteMemory({ persist: false });
  // No verification spec: planner "done" is a claim, not proof.
  const noVerify = await new SessionManager(executor, 5)
    .runGoal(scriptedPlanner([PLAN]) as any, "Search for shoes", 6, undefined,
      { siteMemory: memory });
  assert.equal(noVerify.status, "done");
  assert.equal(memory.size, 0);
  // Verification that never passes: nothing recorded either.
  executor.reset(1);
  const falseDone = await new SessionManager(executor, 5)
    .runGoal(scriptedPlanner([[{ do: "done", summary: "trust me" }]]) as any,
      "Search for shoes", 2, VERIFY, { siteMemory: memory });
  assert.equal(falseDone.status, "assertion_failed");
  assert.equal(memory.size, 0);
});

test("executeReplay: stored consent is stripped, unverified replay refused", async () => {
  const seen: MacroStep[] = [];
  const executor: StepExecutor = {
    lastSnapshot: { rev: 1, url: "http://site.test/checkout", title: "t", capturedAt: 0,
      nodes: [node("e1", "button", "Pay now")] } as Snapshot,
    async snapshot() { return this.lastSnapshot!; },
    async pageText() { return ""; },
    async executeStep(step: MacroStep) {
      seen.push(step);
      // mimic the broker gate
      if (step.do === "click" && !step.consent) {
        throw Object.assign(new Error("consent gate: click \"Pay now\""), { blocked: true });
      }
      return { step, ok: true, ms: 1 };
    },
  };
  const memory = new SiteMemory({ persist: false });
  // Hand-seeded (e.g. tampered cache file): consent:true must not be honoured.
  const entry = memory.record("http://site.test/checkout", "Pay",
    [{ do: "click", query: { role: "button", name_contains: "Pay now" }, consent: true }],
    { text: "Paid" });
  const outcome = await executeReplay(entry, executor);
  assert.equal(outcome.ok, false);
  assert.match(outcome.reason!, /consent gate/);
  assert.equal((seen[0] as any).consent, undefined);

  const unverified = memory.record("http://site.test/checkout", "Pay again",
    [{ do: "click", query: { role: "button", name_contains: "Pay now" } }]);
  const refused = await executeReplay(unverified, executor);
  assert.equal(refused.ok, false);
  assert.match(refused.reason!, /no verification spec/);
  assert.equal(seen.length, 1); // refused before executing anything
});

// ---------- real browser: repeat task, fresh browser, 0 model calls ----------

test("integration: fixture tasks replay in a fresh browser at 0 planner calls", async () => {
  const { server, base } = await startFixtureServer();
  const memory = new SiteMemory({ persist: false });
  const tasks = TASKS.filter((t) => ["search+extract", "form-fill"].includes(t.name));
  let broker = await Broker.open();
  try {
    for (const task of tasks) {
      await broker.goto(base + task.path);
      const planner = new DemoPlanner(task.steps);
      const session = new SessionManager(broker, 30);
      broker.onDiff = (d) => session.pushDiff(d);
      const r = await session.runGoal(planner, task.goal, 6, task.verify,
        { siteMemory: memory });
      broker.onDiff = null;
      assert.equal(r.status, "done", `${task.name} first run: ${r.reason ?? ""}`);
      assert.equal(planner.calls, 1);
      assert.equal(r.memory?.recorded, true, `${task.name} recorded`);
    }
  } finally { await broker.close(); }

  broker = await Broker.open(); // fresh browser: refs renumber from scratch
  try {
    await broker.goto(base + "/modal"); // bump the ref counter off the recorded values
    for (const task of tasks) {
      await broker.goto(base + task.path);
      const planner = new DemoPlanner(task.steps);
      const session = new SessionManager(broker, 30);
      broker.onDiff = (d) => session.pushDiff(d);
      const r = await session.runGoal(planner, task.goal, 6, task.verify,
        { siteMemory: memory });
      broker.onDiff = null;
      assert.equal(r.status, "done", `${task.name} replay: ${r.reason ?? ""}`);
      assert.equal(planner.calls, 0, `${task.name} replay used 0 model calls`);
      assert.equal(r.rounds, 0);
      assert.equal(r.memory?.replayOk, true);
      assert.equal(r.verification?.ok, true);
      for (const [k, v] of Object.entries(task.expectExtract ?? {})) {
        assert.ok((r.extracted[k] ?? "").includes(v), `${task.name} extract ${k}`);
      }
    }
  } finally { await broker.close(); server.close(); }
});
