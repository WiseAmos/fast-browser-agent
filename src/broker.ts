// Broker/executor: owns the CDP connection. The planner/model only sees
// snapshots, diffs and macro verbs — never CDP, raw DOM, or credentials.
import { CdpClient, launchChrome, type LaunchedChrome } from "./cdp.ts";
import { diffSnapshots } from "./diff.ts";
import type {
  AssertSpec, AxNode, Bounds, Diff, MacroResult, MacroStep, Snapshot, StepResult, TargetQuery, WaitCond,
} from "./types.ts";

const KEEP_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch",
  "tab", "menuitem", "option", "slider", "spinbutton", "heading", "dialog", "alertdialog",
  "listbox", "StaticText", "status", "alert",
]);
const INTERACTIVE = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch",
  "tab", "menuitem", "option", "slider", "spinbutton",
]);
// Deterministic consent gate: irreversible-looking clicks need explicit consent.
const CONSENT_RE = /\b(pay|delete|send|place order|buy now|confirm order|remove)\b/i;

export class Broker {
  private cdp!: CdpClient;
  private chrome: LaunchedChrome | null = null;
  private refByKey = new Map<string, string>(); // stable identity -> ref
  private nodeByRef = new Map<string, AxNode>();
  private refCounter = 0;
  private rev = 0;
  lastSnapshot: Snapshot | null = null;
  onDiff: ((d: Diff) => void) | null = null; // SessionManager hooks here

  static async open(chromePath?: string): Promise<Broker> {
    const b = new Broker();
    b.chrome = await launchChrome(chromePath);
    b.cdp = await CdpClient.connect(b.chrome.wsUrl);
    const { targetId } = await b.cdp.send("Target.createTarget", { url: "about:blank" }, false);
    const { sessionId } = await b.cdp.send(
      "Target.attachToTarget", { targetId, flatten: true }, false);
    b.cdp.sessionId = sessionId;
    for (const domain of ["Page", "Runtime", "DOM", "Accessibility", "Network"]) {
      await b.cdp.send(`${domain}.enable`);
    }
    await b.cdp.send("Emulation.setDeviceMetricsOverride",
      { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    return b;
  }

  async close(): Promise<void> {
    this.cdp?.close();
    this.chrome?.proc.kill("SIGKILL");
  }

  // ---------- perception ----------

  async snapshot(): Promise<Snapshot> {
    const [{ nodes }, loc] = await Promise.all([
      this.cdp.send("Accessibility.getFullAXTree"),
      this.evaluate<{ url: string; title: string }>(
        "({url: location.href, title: document.title})"),
    ]);
    const kept: AxNode[] = [];
    for (const n of nodes) {
      if (n.ignored) continue;
      const role = n.role?.value ?? "";
      if (!KEEP_ROLES.has(role)) continue;
      const name = (n.name?.value ?? "").trim();
      if (role === "StaticText" && !name) continue;
      const props = new Map<string, any>(
        (n.properties ?? []).map((p: any) => [p.name, p.value?.value]));
      const key = n.backendDOMNodeId != null
        ? `dom:${n.backendDOMNodeId}` : `ax:${role}:${name}:${kept.length}`;
      let ref = this.refByKey.get(key);
      if (!ref) { ref = `e${++this.refCounter}`; this.refByKey.set(key, ref); }
      kept.push({
        ref, role, name,
        value: n.value?.value != null ? String(n.value.value) : undefined,
        disabled: props.get("disabled") === true,
        checked: props.get("checked") === true || props.get("checked") === "true",
        expanded: props.get("expanded") === true,
        focused: props.get("focused") === true,
        backendNodeId: n.backendDOMNodeId,
        bounds: null,
      });
    }
    // Fuse geometry for interactive nodes (parallel box-model lookups).
    await Promise.all(kept.filter((n) => INTERACTIVE.has(n.role) && n.backendNodeId != null)
      .map(async (n) => { n.bounds = await this.boxOf(n.backendNodeId!); }));
    const snap: Snapshot = {
      rev: ++this.rev, url: loc?.url ?? "", title: loc?.title ?? "",
      nodes: kept.slice(0, 400), capturedAt: Date.now(),
    };
    this.nodeByRef = new Map(snap.nodes.map((n) => [n.ref, n]));
    const diff = diffSnapshots(this.lastSnapshot, snap);
    this.lastSnapshot = snap;
    if (this.onDiff && (diff.added.length || diff.removed.length || diff.changed.length || diff.url)) {
      this.onDiff(diff);
    }
    return snap;
  }

  private async boxOf(backendNodeId: number): Promise<Bounds | null> {
    try {
      const { model } = await this.cdp.send("DOM.getBoxModel", { backendNodeId });
      const q: number[] = model.content;
      const xs = [q[0], q[2], q[4], q[6]], ys = [q[1], q[3], q[5], q[7]];
      const x = Math.min(...xs), y = Math.min(...ys);
      const w = Math.max(...xs) - x, h = Math.max(...ys) - y;
      return { x, y, w, h, cx: x + w / 2, cy: y + h / 2 };
    } catch { return null; }
  }

  async evaluate<T = any>(expression: string, awaitPromise = false): Promise<T> {
    const r = await this.cdp.send("Runtime.evaluate", {
      expression, returnByValue: true, awaitPromise,
    });
    if (r.exceptionDetails) {
      throw new Error(`evaluate failed: ${r.exceptionDetails.text ?? "exception"}`);
    }
    return r.result?.value as T;
  }

  // ---------- target resolution / actionability ----------

  private async resolve(step: { ref?: string; query?: TargetQuery }): Promise<AxNode> {
    if (step.query) await this.snapshot(); // late binding against fresh state
    let node: AxNode | undefined;
    if (step.ref) node = this.nodeByRef.get(step.ref);
    else if (step.query) {
      const q = step.query;
      const wantName = q.name_contains ?? q.name;
      node = this.lastSnapshot?.nodes.find((n) =>
        (!q.role || n.role.toLowerCase() === q.role.toLowerCase()) &&
        (!wantName || n.name.toLowerCase().includes(wantName.toLowerCase())));
    }
    if (!node) throw new Error(`target not found: ${JSON.stringify(step.ref ?? step.query)}`);
    if (node.disabled) throw new Error(`target [${node.ref}] "${node.name}" is disabled`);
    if (INTERACTIVE.has(node.role)) {
      if (node.backendNodeId != null) {
        await this.cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: node.backendNodeId })
          .catch(() => {});
        node.bounds = await this.boxOf(node.backendNodeId);
      }
      if (!node.bounds || node.bounds.w === 0 || node.bounds.h === 0) {
        throw new Error(`target [${node.ref}] "${node.name}" has no visible bounds`);
      }
    }
    return node;
  }

  // ---------- verbs ----------

  async goto(url: string): Promise<void> {
    const loaded = this.cdp.waitEvent("Page.loadEventFired", 15000).catch(() => null);
    await this.cdp.send("Page.navigate", { url });
    await loaded;
    await this.snapshot();
  }

  private async mouse(type: string, x: number, y: number, extra: object = {}): Promise<void> {
    await this.cdp.send("Input.dispatchMouseEvent", { type, x, y, ...extra });
  }

  async clickNode(node: AxNode): Promise<void> {
    const { cx, cy } = node.bounds!;
    await this.mouse("mouseMoved", cx, cy);
    await this.mouse("mousePressed", cx, cy, { button: "left", clickCount: 1 });
    await this.mouse("mouseReleased", cx, cy, { button: "left", clickCount: 1 });
  }

  async press(key: string): Promise<void> {
    const codes: Record<string, string> = {
      Enter: "Enter", Tab: "Tab", Escape: "Escape", ArrowDown: "ArrowDown",
      ArrowUp: "ArrowUp", Backspace: "Backspace",
    };
    const base = { key, code: codes[key] ?? key, windowsVirtualKeyCode: key === "Enter" ? 13 : 0 };
    await this.cdp.send("Input.dispatchKeyEvent",
      { type: "keyDown", ...base, ...(key === "Enter" ? { text: "\r" } : {}) });
    await this.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }

  /** Event-driven wait: in-page MutationObserver promise, not a fixed sleep. */
  async waitFor(any: WaitCond[], timeoutMs = 8000): Promise<void> {
    const conds = JSON.stringify(any);
    const ok = await this.evaluate<boolean>(`new Promise((resolve) => {
      const conds = ${conds};
      const check = () => conds.some((c) =>
        (c.text && document.body.innerText.includes(c.text)) ||
        (c.url_contains && location.href.includes(c.url_contains)) ||
        (c.selector && document.querySelector(c.selector)));
      if (check()) return resolve(true);
      const obs = new MutationObserver(() => { if (check()) { obs.disconnect(); resolve(true); } });
      obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
      setTimeout(() => { obs.disconnect(); resolve(check()); }, ${timeoutMs});
    })`, true);
    if (!ok) throw new Error(`wait_for timed out: ${conds}`);
    await this.snapshot();
  }

  async checkAssert(a: AssertSpec): Promise<void> {
    if (a.url_contains && !this.lastSnapshot?.url.includes(a.url_contains)) {
      throw new Error(`assert url_contains "${a.url_contains}" failed (url=${this.lastSnapshot?.url})`);
    }
    if (a.text) {
      const found = await this.evaluate<boolean>(
        `document.body.innerText.includes(${JSON.stringify(a.text)})`);
      if (!found) throw new Error(`assert text "${a.text}" not on page`);
    }
  }

  /** Visible body text (capped), for independent goal verification. */
  async pageText(): Promise<string> {
    return this.evaluate<string>("document.body ? document.body.innerText.slice(0, 20000) : ''")
      .catch(() => "");
  }

  async screenshot(): Promise<string> {
    const { data } = await this.cdp.send("Page.captureScreenshot", { format: "png" });
    return data as string; // base64
  }

  // ---------- macro execution ----------

  async executeStep(step: MacroStep, extracted: Record<string, string>): Promise<StepResult> {
    const t0 = performance.now();
    const done = (detail?: string, ext?: string): StepResult =>
      ({ step, ok: true, ms: performance.now() - t0, detail, extracted: ext });
    switch (step.do) {
      case "goto": await this.goto(step.url); return done(this.lastSnapshot?.url);
      case "click": {
        const node = await this.resolve(step);
        if (CONSENT_RE.test(node.name) && !step.consent) {
          throw Object.assign(new Error(
            `consent gate: click "${node.name}" looks irreversible; pass consent:true after user approval`),
            { blocked: true });
        }
        await this.clickNode(node);
        await this.snapshot();
        return done(`clicked [${node.ref}] "${node.name}"`);
      }
      case "fill": {
        const node = await this.resolve(step);
        await this.clickNode(node);
        await this.cdp.send("Input.dispatchKeyEvent",
          { type: "keyDown", key: "a", code: "KeyA", modifiers: 2 });
        await this.cdp.send("Input.dispatchKeyEvent",
          { type: "keyUp", key: "a", code: "KeyA", modifiers: 2 });
        await this.cdp.send("Input.insertText", { text: step.text });
        await this.snapshot();
        if (step.assert?.value !== undefined) {
          const fresh = this.nodeByRef.get(node.ref);
          if ((fresh?.value ?? "") !== step.assert.value) {
            throw new Error(`assert value "${step.assert.value}" failed (got "${fresh?.value ?? ""}")`);
          }
        }
        return done(`filled [${node.ref}]`);
      }
      case "press": await this.press(step.key); await this.snapshot(); return done(step.key);
      case "scroll":
        await this.mouse("mouseWheel", 640, 400, { deltaX: step.dx ?? 0, deltaY: step.dy ?? 600 });
        await this.snapshot(); return done("scrolled");
      case "wait_for":
        await this.waitFor(step.any, Math.min(step.timeout_ms ?? 4000, 4000));
        return done("condition met");
      case "assert": await this.snapshot(); await this.checkAssert(step.assert); return done("assert ok");
      case "extract": {
        const node = await this.resolve(step);
        const text = node.value || node.name;
        extracted[step.into] = text;
        return done(`extracted [${node.ref}]`, text);
      }
      case "extract_text": {
        const text = await this.evaluate<string>(`(() => {
          ${step.selector
            ? `const el = document.querySelector(${JSON.stringify(step.selector)}); return el ? el.innerText.trim() : "";`
            : `const els = [...document.querySelectorAll("h1,h2,h3,li,p,a,div,span")];
               const el = els.find(e => e.children.length === 0 && e.innerText && e.innerText.includes(${JSON.stringify(step.text_contains ?? "")}));
               return el ? el.innerText.trim() : "";`}
        })()`);
        if (!text) throw new Error(`extract_text found nothing (${step.selector ?? step.text_contains})`);
        extracted[step.into] = text;
        return done("extracted text", text);
      }
      case "screenshot": {
        const data = await this.screenshot();
        if (step.into) extracted[step.into] = `png-base64:${data.length}chars`;
        return done(`screenshot ${data.length} b64 chars`);
      }
      case "done": return done(step.summary ?? "goal done");
    }
  }

  /** Run a whole macro locally in one call. Escalates only on failure. */
  async executeMacro(macro: MacroStep[]): Promise<MacroResult> {
    const t0 = performance.now();
    const before = this.lastSnapshot;
    const extracted: Record<string, string> = {};
    const steps: StepResult[] = [];
    let timeToFirstActionMs: number | null = null;
    for (let i = 0; i < macro.length; i++) {
      const stepT0 = performance.now();
      try {
        const r = await this.executeStep(macro[i], extracted);
        if (timeToFirstActionMs === null) timeToFirstActionMs = performance.now() - t0;
        steps.push(r);
      } catch (e: any) {
        steps.push({ step: macro[i], ok: false, ms: performance.now() - stepT0, detail: e.message });
        const snap = await this.snapshot().catch(() => this.lastSnapshot);
        return {
          status: e.blocked ? "blocked" : "assertion_failed",
          steps, extracted, failedStep: i, reason: e.message,
          diff: snap ? diffSnapshots(before, snap) : null,
          snapshot: snap, totalMs: performance.now() - t0, timeToFirstActionMs,
        };
      }
    }
    const snap = this.lastSnapshot;
    return {
      status: "done", steps, extracted,
      diff: snap ? diffSnapshots(before, snap) : null,
      snapshot: snap, totalMs: performance.now() - t0, timeToFirstActionMs,
    };
  }
}
