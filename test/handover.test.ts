import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Broker } from "../src/broker.ts";
import { attachChrome, findChrome, isLoopbackHost, resolveChromeConfig } from "../src/cdp.ts";
import { formatSnapshot } from "../src/diff.ts";
import { SIGNUP_TEST_CODE, startFixtureServer } from "../src/fixtures.ts";
import {
  detectHandoverNeed, runSignupFlow,
  type HandoverHandler, type HandoverRequest,
} from "../src/handover.ts";
import type { Diff } from "../src/types.ts";

let base: string, server: any;
before(async () => { ({ server, base } = await startFixtureServer()); });
after(() => server.close());

const PASSWORD = "correct-horse-battery-9";

/** All model-visible strings (names/values/labels), excluding numeric
 *  fields whose float digits could coincidentally contain a code. */
function visibleStrings(broker: Broker, diffs: Diff[], extra: unknown): string {
  const nodeStrings = (nodes: { name: string; value?: string }[]) =>
    nodes.flatMap((n) => [n.name, n.value ?? ""]);
  return [
    ...nodeStrings(broker.lastSnapshot?.nodes ?? []),
    ...diffs.flatMap((d) => [...nodeStrings(d.added), ...nodeStrings(d.changed),
                            d.url ?? "", d.title ?? ""]),
    JSON.stringify(extra, (k, v) => (typeof v === "number" ? undefined : v)),
    formatSnapshot(broker.lastSnapshot!),
  ].join("\n");
}

// ---------- unit: config / detection ----------

test("config: attach > persistent > ephemeral, env + overrides", () => {
  assert.deepEqual(resolveChromeConfig({}), { mode: "ephemeral", headless: true });
  assert.deepEqual(
    resolveChromeConfig({ CHROME_PROFILE_DIR: "/tmp/p", CHROME_HEADLESS: "0" }),
    { mode: "persistent", profileDir: "/tmp/p", headless: false });
  assert.deepEqual(
    resolveChromeConfig(
      { CHROME_CDP_URL: "http://127.0.0.1:9222", CHROME_PROFILE_DIR: "/tmp/p" }),
    { mode: "attach", cdpUrl: "http://127.0.0.1:9222", allowRemote: false });
  assert.equal(
    resolveChromeConfig({ CHROME_CDP_URL: "http://127.0.0.1:9222" },
      { profileDir: "/tmp/x" }).mode,
    "persistent", "explicit override beats env");
});

test("config: non-loopback CDP refused, invalid URL explained", () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("192.168.1.5"), false);
  assert.throws(
    () => resolveChromeConfig({ CHROME_CDP_URL: "http://192.168.1.5:9222" }),
    /Refusing non-loopback CDP endpoint/);
  assert.equal(
    resolveChromeConfig({ CHROME_CDP_URL: "http://192.168.1.5:9222",
                          CHROME_CDP_ALLOW_REMOTE: "1" }).mode, "attach");
  assert.throws(() => resolveChromeConfig({ CHROME_CDP_URL: "not a url" }),
    /Invalid CDP URL/);
});

test("attach: unreachable endpoint gives launch guidance, not a bare error", async () => {
  await assert.rejects(
    attachChrome("http://127.0.0.1:1", { timeoutMs: 1500 }),
    /Could not attach to Chrome.*--remote-debugging-port=9222.*--user-data-dir/s);
});

test("detectHandoverNeed: captcha/manual yes, code step + badge no", () => {
  assert.equal(detectHandoverNeed(null, "Please complete the verification challenge")?.kind, "captcha");
  assert.equal(detectHandoverNeed(null, "I'm not a robot")?.kind, "captcha");
  assert.equal(detectHandoverNeed(null, "Use your passkey to sign in")?.kind, "manual");
  assert.equal(detectHandoverNeed(null, "We sent a 6-digit verification code to a@b.c"), null);
  assert.equal(detectHandoverNeed(null, "This site is protected by reCAPTCHA and the Google Privacy Policy applies"), null);
  assert.equal(detectHandoverNeed(null, "Create your account"), null);
});

// ---------- attach mode against a locally launched Chrome ----------

async function launchExternalChrome(): Promise<{
  proc: ChildProcess; cdpUrl: string; profileDir: string;
}> {
  const profileDir = mkdtempSync(join(tmpdir(), "fba-user-chrome-"));
  const proc = spawn(findChrome(), [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    "--remote-debugging-port=0", `--user-data-dir=${profileDir}`, "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  const wsUrl = await new Promise<string>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`external chrome timeout: ${buf}`)), 15000);
    proc.stderr!.on("data", (d) => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/\S+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on("exit", (c) => { clearTimeout(timer); reject(new Error(`external chrome exited ${c}: ${buf}`)); });
  });
  const port = new URL(wsUrl).port;
  return { proc, cdpUrl: `http://127.0.0.1:${port}`, profileDir };
}

test("attach: drive user's Chrome via CHROME_CDP_URL, close() leaves it running", async () => {
  const ext = await launchExternalChrome();
  try {
    // /json/version resolution path
    const attached = await attachChrome(ext.cdpUrl);
    assert.equal(attached.endpoint, "browser");
    assert.match(attached.browser ?? "", /HeadlessChrome|Chrome/);

    const t0 = performance.now();
    const broker = await Broker.open({ env: { CHROME_CDP_URL: ext.cdpUrl } });
    assert.equal(broker.mode, "attach");
    assert.equal(broker.profileDir, null);
    await broker.goto(base + "/search");
    const r = await broker.executeMacro([
      { do: "fill", query: { role: "searchbox" }, text: "shoes" },
      { do: "click", query: { role: "button", name_contains: "Search" } },
      { do: "wait_for", any: [{ text: "Results for shoes" }] },
    ]);
    assert.equal(r.status, "done", r.reason ?? "");
    await broker.close();
    console.log(`  attach+task: ${(performance.now() - t0).toFixed(0)}ms`);

    // The user's Chrome must still be alive and attachable after close().
    assert.equal(ext.proc.exitCode, null, "attach close() must not kill user Chrome");
    const again = await Broker.open({ cdpUrl: ext.cdpUrl });
    await again.goto(base + "/item");
    assert.match(again.lastSnapshot!.title, /Item/);
    await again.close();
    assert.equal(ext.proc.exitCode, null);
  } finally {
    ext.proc.kill("SIGKILL");
    rmSync(ext.profileDir, { recursive: true, force: true });
  }
});

// ---------- persistent + ephemeral launch modes ----------

test("persistent: profile dir survives close and keeps site storage", async () => {
  const profileDir = mkdtempSync(join(tmpdir(), "fba-persistent-"));
  try {
    const first = await Broker.open({ profileDir });
    assert.equal(first.mode, "persistent");
    await first.goto(base + "/search");
    await first.evaluate(`localStorage.setItem("fba-marker", "still-here")`);
    await first.close();
    assert.ok(existsSync(profileDir), "persistent profile kept after close");

    const second = await Broker.open({ env: { CHROME_PROFILE_DIR: profileDir } });
    assert.equal(second.mode, "persistent");
    await second.goto(base + "/search");
    const marker = await second.evaluate(`localStorage.getItem("fba-marker")`);
    assert.equal(marker, "still-here", "storage persisted across launches");
    await second.close();
  } finally {
    rmSync(profileDir, { recursive: true, force: true });
  }
});

test("ephemeral: temp profile removed on close", async () => {
  const broker = await Broker.open({ env: {} });
  assert.equal(broker.mode, "ephemeral");
  const dir = broker.profileDir!;
  assert.ok(existsSync(dir));
  await broker.close();
  assert.equal(existsSync(dir), false, "ephemeral profile cleaned up");
});

// ---------- signup flow with handover ----------

function recordingHandler(
  respond: (req: HandoverRequest) => any,
): { handler: HandoverHandler; requests: HandoverRequest[] } {
  const requests: HandoverRequest[] = [];
  return {
    requests,
    handler: async (req) => { requests.push(req); return respond(req); },
  };
}

const FIELDS = { email: "amos@example.com", fullName: "Amos Lim", username: "amoslim" };

async function withSignupBroker(fn: (b: Broker, diffs: Diff[]) => Promise<void>) {
  const broker = await Broker.open({ env: {} });
  const diffs: Diff[] = [];
  broker.onDiff = (d) => diffs.push(d);
  broker.registerSecret("password", PASSWORD);
  try { await fn(broker, diffs); }
  finally { broker.onDiff = null; await broker.close(); }
}

test("signup: consent -> submit -> code handover -> created; secrets never surface", async () => {
  await withSignupBroker(async (broker, diffs) => {
    const { handler, requests } = recordingHandler((req) =>
      req.kind === "consent" ? { approved: true } : { code: SIGNUP_TEST_CODE });
    const r = await runSignupFlow(broker, {
      url: base + "/signup", fields: FIELDS,
      passwordSecret: "password", handover: handler,
    });
    console.log(`  signup total=${r.totalMs.toFixed(0)}ms automation=${r.automationMs.toFixed(0)}ms`);
    assert.equal(r.status, "created", r.reason ?? "");
    assert.equal(r.verification?.ok, true);
    assert.deepEqual(r.pauses.map((p) => p.kind), ["consent", "verification_code"]);
    assert.ok(r.steps.every((s) => s.ok), JSON.stringify(r.steps));

    // Consent summary shows identity fields, never the password.
    const consent = requests.find((q) => q.kind === "consent")!;
    assert.match(consent.summary!, /amoslim/);
    assert.match(consent.summary!, /password: set \(not shown\)/);

    // Secrecy: password + code absent from everything model-visible.
    const visible = visibleStrings(broker, diffs, { result: r, requests })
      + await broker.pageText();
    assert.ok(!visible.includes(PASSWORD), "password leaked into visible state");
    assert.ok(!visible.includes(SIGNUP_TEST_CODE), "verification code leaked into visible state");
    // Password field shows normalized bullets, not its real length.
    await broker.goto(base + "/signup");
    await broker.fillSecret({ role: "textbox", name_contains: "Password" }, "password");
    const pw = broker.lastSnapshot!.nodes.find(
      (n) => n.role === "textbox" && n.name === "Password")!;
    assert.equal(pw.value, "••••••••");
  });
});

test("signup: consent declined => filled but NOT submitted; broker gate also blocks", async () => {
  await withSignupBroker(async (broker) => {
    const { handler } = recordingHandler(() => ({ approved: false }));
    const r = await runSignupFlow(broker, {
      url: base + "/signup", fields: FIELDS,
      passwordSecret: "password", handover: handler,
    });
    assert.equal(r.status, "declined");
    assert.equal(r.stage, "consent");
    assert.deepEqual(r.pauses.map((p) => p.kind), ["consent"]);
    const names = broker.lastSnapshot!.nodes.map((n) => n.name);
    assert.ok(names.includes("Sign up"), "still on the form");
    assert.ok(!names.some((n) => n.includes("Verification code")), "no code step reached");

    // Defence in depth: a planner clicking Sign up without consent is blocked.
    const blocked = await broker.executeMacro([
      { do: "click", query: { role: "button", name_contains: "Sign up" } },
    ]);
    assert.equal(blocked.status, "blocked");
    assert.match(blocked.reason!, /consent gate/);
  });
});

test("signup: wrong code re-pauses, correct code completes", async () => {
  await withSignupBroker(async (broker, diffs) => {
    const codes = ["918273", SIGNUP_TEST_CODE];
    const { handler, requests } = recordingHandler((req) =>
      req.kind === "consent" ? { approved: true } : { code: codes.shift() });
    const r = await runSignupFlow(broker, {
      url: base + "/signup", fields: FIELDS,
      passwordSecret: "password", handover: handler,
    });
    assert.equal(r.status, "created", r.reason ?? "");
    assert.deepEqual(r.pauses.map((p) => p.kind),
      ["consent", "verification_code", "verification_code"]);
    assert.match(requests[2].prompt, /previous code was rejected/);
    const visible = visibleStrings(broker, diffs, { result: r });
    assert.ok(!visible.includes("918273"), "wrong code leaked");
    assert.ok(!visible.includes(SIGNUP_TEST_CODE), "correct code leaked");
  });
});

test("signup: human challenge pauses, user solves in browser, flow resumes", async () => {
  await withSignupBroker(async (broker) => {
    const { handler } = recordingHandler(async (req) => {
      if (req.kind === "consent") return { approved: true };
      if (req.kind === "captcha") {
        // Simulate the human ticking the box in their own window.
        await broker.evaluate(
          `document.getElementById('robot').checked = true`);
        return { done: true };
      }
      return { code: SIGNUP_TEST_CODE };
    });
    const r = await runSignupFlow(broker, {
      url: base + "/signup-captcha", fields: FIELDS,
      passwordSecret: "password", handover: handler,
    });
    assert.equal(r.status, "created", r.reason ?? "");
    assert.deepEqual(r.pauses.map((p) => p.kind),
      ["consent", "captcha", "verification_code"]);
  });
});

test("secrets: unknown/short secrets refused; literal secret fill is redacted", async () => {
  await withSignupBroker(async (broker) => {
    assert.throws(() => broker.registerSecret("tiny", "abc"), /too short/);
    await broker.goto(base + "/signup");
    await assert.rejects(
      broker.fillSecret({ role: "textbox", name_contains: "Password" }, "nope"),
      /unknown secret/);
    // Even if a planner somehow fills the literal secret value, the
    // step result and snapshot scrub it.
    const r = await broker.executeMacro([
      { do: "fill", query: { role: "textbox", name_contains: "Username" }, text: PASSWORD },
    ]);
    assert.equal(r.status, "done");
    assert.ok(!JSON.stringify(r.steps).includes(PASSWORD));
    assert.ok(!JSON.stringify(broker.lastSnapshot!.nodes).includes(PASSWORD));
  });
});
