// Broker speed work: bounds cache, DOMSnapshot geometry, cache-first
// query resolution, pipelined input, lazy macro snapshots. Each test
// also pins the behaviour the optimisation must not break.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Broker } from "../src/broker.ts";
import { startFixtureServer } from "../src/fixtures.ts";

let broker: Broker, base: string, server: any;

before(async () => {
  ({ server, base } = await startFixtureServer());
  broker = await Broker.open();
  broker.setStatsEnabled(true);
});
after(async () => { await broker.close(); server.close(); });

const calls = (method: string) => broker.cdpStats()[method]?.count ?? 0;

test("snapshot: warm repeat reuses cached bounds (no box-model calls)", async () => {
  await broker.goto(base + "/form");
  broker.resetCdpStats();
  const snap = await broker.snapshot();
  assert.equal(calls("DOM.getBoxModel"), 0, "bounds served from cache");
  assert.equal(calls("DOMSnapshot.captureSnapshot"), 0);
  const btn = snap.nodes.find((n) => n.role === "button");
  assert.ok(btn?.bounds && btn.bounds.w > 0, "bounds still present");
  // freshBounds bypasses the cache
  broker.resetCdpStats();
  await broker.snapshot({ freshBounds: true });
  assert.ok(calls("DOM.getBoxModel") > 0, "freshBounds refetches geometry");
});

test("snapshot: big page geometry via one DOMSnapshot, centers match box model", async () => {
  await broker.goto(base + "/search");
  await broker.evaluate(`(() => { let h = "<h1>Big</h1>";
    for (let i = 0; i < 100; i++) h += '<button>Btn ' + i + '</button>';
    for (let i = 0; i < 100; i++) h += '<input aria-label="Field ' + i + '">';
    document.body.innerHTML = h; })()`);
  broker.resetCdpStats();
  const snap = await broker.snapshot();
  assert.equal(calls("DOMSnapshot.captureSnapshot"), 1, "one DOMSnapshot call");
  assert.equal(calls("DOM.getBoxModel"), 0, "no per-node box fan-out");
  const viaDom = snap.nodes.find((n) => n.name === "Btn 5")!;
  assert.ok(viaDom.bounds && viaDom.bounds.w > 0);
  const fresh = await broker.snapshot({ freshBounds: true });
  const viaBox = fresh.nodes.find((n) => n.name === "Btn 5")!;
  assert.ok(Math.abs(viaDom.bounds!.cx - viaBox.bounds!.cx) < 1, "center x agrees");
  assert.ok(Math.abs(viaDom.bounds!.cy - viaBox.bounds!.cy) < 1, "center y agrees");
});

test("click by query right after goto: one snapshot total, no scroll round trip", async () => {
  await broker.goto(base + "/form");
  broker.resetCdpStats();
  const r = await broker.executeStep(
    { do: "click", query: { role: "checkbox", name_contains: "Subscribe" } }, {});
  assert.equal(r.ok, true);
  // resolve reuses goto's snapshot; only the post-click snapshot runs
  assert.equal(calls("Accessibility.getFullAXTree"), 1);
  assert.equal(calls("DOM.scrollIntoViewIfNeeded"), 0, "already in viewport");
  const cb = broker.lastSnapshot!.nodes.find((n) => n.role === "checkbox");
  assert.equal(cb!.checked, true, "pipelined click actually toggled");
});

test("extract: zero CDP calls when target is in the current snapshot", async () => {
  await broker.goto(base + "/search");
  broker.resetCdpStats();
  const extracted: Record<string, string> = {};
  await broker.executeStep(
    { do: "extract", query: { role: "button", name_contains: "Search" }, into: "x" },
    extracted);
  assert.equal(extracted.x, "Search");
  assert.deepEqual(broker.cdpStats(), {}, "no CDP traffic for a cached extract");
});

test("click by ref after layout shift lands on the moved element", async () => {
  await broker.goto(base + "/search");
  await broker.evaluate(`document.body.innerHTML =
    '<button id="b" style="position:absolute;top:10px;left:10px">Move me</button>' +
    '<div id="out"></div>';
    document.getElementById('b').onclick = () =>
      document.getElementById('out').innerHTML = '<p role="status">clicked</p>';`);
  await broker.snapshot();
  const ref = broker.lastSnapshot!.nodes.find((n) => n.name === "Move me")!.ref;
  // Move it after the snapshot: cached bounds are now wrong.
  await broker.evaluate(
    `document.getElementById('b').style.top = '400px';` +
    `document.getElementById('b').style.left = '600px';`);
  const r = await broker.executeStep({ do: "click", ref }, {});
  assert.equal(r.ok, true);
  assert.ok(broker.lastSnapshot!.nodes.some((n) => n.name === "clicked"),
    "resolve re-boxed the target instead of clicking cached coordinates");
});

test("click by query scrolls an offscreen element into view", async () => {
  await broker.goto(base + "/search");
  await broker.evaluate(`document.body.innerHTML =
    '<div style="height:2000px"></div><button id="b">Bottom</button><div id="out"></div>';
    document.getElementById('b').onclick = () =>
      document.getElementById('out').innerHTML = '<p role="status">bottom clicked</p>';`);
  await broker.snapshot();
  const r = await broker.executeStep(
    { do: "click", query: { role: "button", name_contains: "Bottom" } }, {});
  assert.equal(r.ok, true);
  assert.ok(broker.lastSnapshot!.nodes.some((n) => n.name === "bottom clicked"));
});

test("query resolution recovers when the cached node was replaced", async () => {
  await broker.goto(base + "/search");
  await broker.evaluate(`document.body.innerHTML =
    '<button id="b">Go</button><div id="out"></div>';`);
  await broker.snapshot();
  // Replace the node (new backend id) between snapshot and click.
  await broker.evaluate(`document.getElementById('b').outerHTML = '<button id="b2">Go</button>';
    document.getElementById('b2').onclick = () =>
      document.getElementById('out').innerHTML = '<p role="status">new node clicked</p>';`);
  const r = await broker.executeStep(
    { do: "click", query: { role: "button", name_contains: "Go" } }, {});
  assert.equal(r.ok, true);
  assert.ok(broker.lastSnapshot!.nodes.some((n) => n.name === "new node clicked"));
});

test("query resolution re-snapshots when cached match is disabled but now enabled", async () => {
  await broker.goto(base + "/search");
  await broker.evaluate(`document.body.innerHTML =
    '<button id="b" disabled>Go</button><div id="out"></div>';
    document.getElementById('b').onclick = () =>
      document.getElementById('out').innerHTML = '<p role="status">enabled clicked</p>';`);
  await broker.snapshot();
  await broker.evaluate(`document.getElementById('b').disabled = false;`);
  const r = await broker.executeStep(
    { do: "click", query: { role: "button", name_contains: "Go" } }, {});
  assert.equal(r.ok, true);
  assert.ok(broker.lastSnapshot!.nodes.some((n) => n.name === "enabled clicked"));
});

test("consent gate still blocks on the cache-first query path", async () => {
  await broker.goto(base + "/search");
  await broker.evaluate(`document.body.innerHTML = '<button>Pay now</button>';`);
  await broker.snapshot();
  const r = await broker.executeMacro([
    { do: "click", query: { role: "button", name_contains: "Pay" } },
  ]);
  assert.equal(r.status, "blocked");
  assert.match(r.reason!, /consent gate/);
});

test("fill replaces existing text on re-fill (pipelined select-all)", async () => {
  await broker.goto(base + "/form");
  await broker.executeStep(
    { do: "fill", query: { role: "textbox", name_contains: "Name" }, text: "Alex" }, {});
  const r = await broker.executeStep(
    { do: "fill", query: { role: "textbox", name_contains: "Name" },
      text: "Bob", assert: { value: "Bob" } }, {});
  assert.equal(r.ok, true);
});

test("lazy macro: modal flow completes with fewer snapshots than eager", async () => {
  const steps = [
    { do: "click", query: { role: "button", name_contains: "Rename workspace" } },
    { do: "fill", query: { role: "textbox", name_contains: "New name" }, text: "Falcon" },
    { do: "click", query: { role: "button", name_contains: "Save name" } },
    { do: "wait_for", any: [{ text: "Workspace renamed to Falcon" }] },
  ] as const;
  await broker.goto(base + "/modal");
  broker.resetCdpStats();
  const eager = await broker.executeMacro([...steps] as any);
  assert.equal(eager.status, "done", eager.reason);
  const eagerAx = calls("Accessibility.getFullAXTree");

  await broker.goto(base + "/modal");
  broker.resetCdpStats();
  const lazy = await broker.executeMacro([...steps] as any, { lazySnapshots: true });
  assert.equal(lazy.status, "done", lazy.reason);
  assert.ok(lazy.snapshot!.nodes.some((n) => n.name.includes("Workspace renamed")),
    "final snapshot reflects the end state");
  assert.ok(calls("Accessibility.getFullAXTree") < eagerAx,
    `lazy AX calls ${calls("Accessibility.getFullAXTree")} < eager ${eagerAx}`);
});

test("lazy macro: extract sees post-click state, done-terminated macro snapshots at end", async () => {
  await broker.goto(base + "/search");
  const r = await broker.executeMacro([
    { do: "fill", query: { role: "searchbox", name_contains: "Search" }, text: "shoes" },
    { do: "click", query: { role: "button", name_contains: "Search" } },
    { do: "extract", query: { role: "link", name_contains: "Result Alpha" }, into: "top" },
    { do: "done" },
  ], { lazySnapshots: true });
  assert.equal(r.status, "done", r.reason);
  assert.ok((r.extracted.top ?? "").includes("Result Alpha"));
  assert.ok(r.snapshot!.nodes.some((n) => n.name.includes("Results for shoes")),
    "end-of-macro snapshot taken despite done terminator");
});
