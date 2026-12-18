import { test } from "node:test";
import assert from "node:assert/strict";
import { diffSnapshots, mergeDiffs } from "../src/diff.ts";
import { JsonObjectStream, LlmPlanner, formatSnapshotCompact } from "../src/llm-planner.ts";
import { SessionManager, type StepExecutor } from "../src/session.ts";
import type { Diff, MacroStep, Snapshot } from "../src/types.ts";

const snap = (rev: number, nodes: any[], url = "http://x/"): Snapshot =>
  ({ rev, url, title: "t", nodes, capturedAt: 0 });
const node = (ref: string, name: string, extra: object = {}) =>
  ({ ref, role: "button", name, ...extra });

test("diff: added/removed/changed + dialog interrupt", () => {
  const a = snap(1, [node("e1", "Go"), node("e2", "Old")]);
  const b = snap(2, [node("e1", "Go", { disabled: true }),
    { ref: "e3", role: "dialog", name: "Rename" }], "http://x/next");
  const d = diffSnapshots(a, b);
  assert.deepEqual(d.removed, ["e2"]);
  assert.equal(d.added[0].ref, "e3");
  assert.equal(d.changed[0].ref, "e1");
  assert.equal(d.url, "http://x/next");
  assert.equal(d.priority, "interrupt");
});

test("mergeDiffs coalesces add-then-remove", () => {
  const mk = (rev: number, added: any[], removed: string[]): Diff =>
    ({ rev, baseRev: rev - 1, added, removed, changed: [], priority: "normal" });
  const merged = mergeDiffs([mk(2, [node("e9", "Temp")], []), mk(3, [], ["e9", "e1"])]);
  assert.equal(merged.added.length, 0);
  assert.deepEqual(merged.removed.sort(), ["e1", "e9"]);
  assert.equal(merged.rev, 3);
});

test("JsonObjectStream extracts objects across token boundaries", () => {
  const p = new JsonObjectStream();
  assert.deepEqual(p.push('{"do":"click","ref":"e'), []);
  assert.deepEqual(p.push('12"}\n{"do":"press","key":"Enter"}'),
    [{ do: "click", ref: "e12" }, { do: "press", key: "Enter" }]);
  // braces inside strings must not break parsing
  assert.deepEqual(p.push('{"do":"fill","text":"a{b}c"}'),
    [{ do: "fill", text: "a{b}c" }]);
});

function fakeExecutor(log: string[]): StepExecutor {
  return {
    lastSnapshot: snap(1, []),
    async executeStep(step: MacroStep) {
      log.push(`exec:${step.do}`);
      return { step, ok: true, ms: 1 };
    },
  };
}

test("session: early execution — action 1 runs before planner yields action 2", async () => {
  const log: string[] = [];
  const session = new SessionManager(fakeExecutor(log), 5);
  const plannerSession = {
    pushDiff() {}, interrupt() {},
    async *actions(): AsyncGenerator<MacroStep> {
      log.push("yield:click");
      yield { do: "click", ref: "e1" };
      log.push("yield:press");
      yield { do: "press", key: "Enter" };
    },
  };
  const r = await session.run(plannerSession);
  assert.equal(r.status, "done");
  assert.deepEqual(log, ["yield:click", "exec:click", "yield:press", "exec:press"]);
});

test("session: diff invalidating a ref cancels the pending macro", async () => {
  const log: string[] = [];
  const session = new SessionManager(fakeExecutor(log), 5);
  const plannerSession = {
    pushDiff() {}, interrupt() {},
    async *actions(): AsyncGenerator<MacroStep> {
      yield { do: "click", ref: "e1" };
      // page changed under us: e2 removed before its action arrives
      session.pushDiff({ rev: 2, baseRev: 1, added: [], removed: ["e2"],
        changed: [], priority: "normal" });
      yield { do: "click", ref: "e2" };
      yield { do: "press", key: "Enter" };
    },
  };
  const r = await session.run(plannerSession);
  assert.equal(r.status, "cancelled");
  assert.match(r.reason!, /invalidated/);
  assert.deepEqual(log, ["exec:click"]); // e2 click never ran
});

test("session: diff coalescing window merges bursts", async () => {
  const session = new SessionManager(fakeExecutor([]), 20);
  const received: Diff[] = [];
  session.attach({ pushDiff: (d) => received.push(d), interrupt() {},
    async *actions() {} });
  const mk = (rev: number): Diff => ({ rev, baseRev: rev - 1, added: [node(`e${rev}`, "x")],
    removed: [], changed: [], priority: "normal" });
  session.pushDiff(mk(2)); session.pushDiff(mk(3)); session.pushDiff(mk(4));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(received.length, 1);
  assert.equal(received[0].added.length, 3);
  assert.equal(received[0].rev, 4);
});

test("llm planner: streams actions from mock SSE (NVIDIA NIM-shaped)", async () => {
  const { createServer } = await import("node:http");
  const server = createServer((req, res) => {
    assert.equal(req.url, "/v1/chat/completions");
    assert.match(req.headers.authorization ?? "", /^Bearer test-key$/);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunks = [
      '{"do":"fill","ref":"e1","text":"sho',
      'es"}\n{"do":"click","ref":"e2"}\n',
      '{"do":"wait_for","any":[{"text":"Results"}]}',
    ];
    let i = 0;
    const timer = setInterval(() => {
      if (i < chunks.length) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunks[i++] } }] })}\n\n`);
      } else { res.write("data: [DONE]\n\n"); res.end(); clearInterval(timer); }
    }, 10);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  try {
    const planner = new LlmPlanner(
      { baseUrl: `http://127.0.0.1:${port}/v1`, model: "mock", apiKey: "test-key" });
    const actions: MacroStep[] = [];
    for await (const a of planner.start("search shoes", null).actions()) actions.push(a);
    assert.deepEqual(actions.map((a) => a.do), ["fill", "click", "wait_for"]);
    assert.equal((actions[0] as any).text, "shoes");
  } finally { server.close(); }
});

test("verifyGoal: text/url/extracted checks, empty spec proves nothing", async () => {
  const { verifyGoal } = await import("../src/verify.ts");
  const s = snap(3, [node("e1", "Booking confirmed")], "http://x/done");
  assert.equal(verifyGoal({ text: "booking confirmed", url_contains: "/done" }, s, {}).ok, true);
  const bad = verifyGoal({ text: "Booking confirmed", extracted: { top: "Alpha" } }, s, { top: "Beta" });
  assert.equal(bad.ok, false);
  assert.match(bad.failures.join(" "), /extracted top/);
  assert.equal(verifyGoal({}, s, {}).ok, false);
});

test("runGoal: false done is rejected, replans with failure, then verifies", async () => {
  let page = "Choose a plan";           // goal text absent at first
  const goals: string[] = [];
  const executor: StepExecutor = {
    lastSnapshot: snap(1, []),
    async snapshot() { return this.lastSnapshot!; },
    async pageText() { return page; },
    async executeStep(step: MacroStep) {
      if (step.do === "click") page = "Booking confirmed";
      return { step, ok: true, ms: 1 };
    },
  };
  let round = 0;
  const planner = {
    calls: 0,
    start(goal: string) {
      goals.push(goal); round++;
      const actions: MacroStep[] = round === 1
        ? [{ do: "done", summary: "trust me" }]                    // false done
        : [{ do: "click", ref: "e1" }, { do: "done" }];           // actually do it
      return { pushDiff() {}, interrupt() {},
        async *actions() { yield* actions; } };
    },
  };
  const session = new SessionManager(executor, 5);
  const r = await session.runGoal(planner as any, "Book it", 6, { text: "Booking confirmed" });
  assert.equal(r.status, "done");
  assert.equal(r.rounds, 2);                       // false done did not end it
  assert.equal(r.verification?.ok, true);
  assert.match(goals[1], /VERIFICATION FAILED/);   // failure fed back to planner
  assert.match(goals[1], /Booking confirmed/);
});

test("runGoal: verified goal accepted even if planner never says done", async () => {
  const executor: StepExecutor = {
    lastSnapshot: snap(1, []),
    async snapshot() { return this.lastSnapshot!; },
    async pageText() { return "Account created for Alex"; },
    async executeStep(step: MacroStep) { return { step, ok: true, ms: 1 }; },
  };
  const planner = { calls: 0, start() {
    return { pushDiff() {}, interrupt() {},
      async *actions(): AsyncGenerator<MacroStep> { yield { do: "click", ref: "e1" }; } };
  } };
  const r = await new SessionManager(executor, 5)
    .runGoal(planner as any, "Create account", 6, { text: "Account created for Alex" });
  assert.equal(r.status, "done");
  assert.equal(r.rounds, 1);
});

test("formatSnapshotCompact: drops StaticText twins, keeps unique text + duplicate interactives", () => {
  const s = snap(1, [
    { ref: "e1", role: "heading", name: "Search" },
    { ref: "e2", role: "StaticText", name: "Search" },        // twin of heading
    { ref: "e3", role: "button", name: "Go" },
    { ref: "e4", role: "StaticText", name: "Go" },            // twin of button
    { ref: "e5", role: "button", name: "Go" },                // duplicate interactive: keep
    { ref: "e6", role: "StaticText", name: "Unique page text" },
    { ref: "e7", role: "StaticText", name: "Unique page text" }, // exact repeat: drop
    { ref: "e8", role: "textbox", name: "Query", value: "shoes", focused: true },
    { ref: "e9", role: "status", name: "" },
    { ref: "e10", role: "link", name: "x".repeat(120) },
  ], "http://x/search");
  const out = formatSnapshotCompact(s);
  const lines = out.split("\n");
  assert.equal(lines[0], "http://x/search | t");
  assert.deepEqual(lines.slice(1, 7), [
    'e1 heading "Search"', 'e3 button "Go"', 'e5 button "Go"',
    'e6 StaticText "Unique page text"',
    'e8 textbox "Query" value="shoes" focused', "e9 status",
  ]);
  assert.match(lines[7], /^e10 link "x{79}…"$/); // long names capped
  assert.ok(!out.includes("rev"));
});
