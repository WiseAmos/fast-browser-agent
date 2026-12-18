// Broker/executor: owns the CDP connection. The planner/model only sees
// snapshots, diffs and macro verbs — never CDP, raw DOM, or credentials.
//
// Browser modes (docs/REAL-WEB.md): attach to the user's running Chrome
// (CHROME_CDP_URL), launch with a persistent profile (CHROME_PROFILE_DIR),
// or launch ephemeral (default). Attach mode never kills the user's
// browser; close() only disconnects and closes the tab we opened.
//
// Secrets: caller registers named secrets (password, verification code)
// via registerSecret(); fillSecret() types them without the value ever
// entering a snapshot, diff, step result or page text — registered
// values are scrubbed from all of those. The model only ever sees that
// a secret field was filled.
import { rmSync } from "node:fs";
import {
  attachChrome, CdpClient, launchChrome, resolveChromeConfig,
  type ChromeMode, type LaunchedChrome,
} from "./cdp.ts";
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
// Deterministic consent gate: irreversible-looking clicks need explicit
// consent. Account creation included ("Sign up" / "Register"): the signup
// flow in handover.ts passes consent:true only after the user approves.
const CONSENT_RE =
  /\b(pay|delete|send|place order|buy now|confirm order|remove|checkout|register)\b|\bsign\s?up\b/i;

// Query late-binding may reuse a very recent snapshot instead of taking a
// fresh one: inside a macro, steps run back-to-back and the previous
// step's post-action snapshot is milliseconds old. Older than this (an
// LLM spent seconds generating), re-snapshot so name/disabled/consent
// checks run against fresh state, exactly as before.
const QUERY_CACHE_MAX_AGE_MS = 250;
// Above this many uncached interactive nodes, one DOMSnapshot call beats
// fanning out DOM.getBoxModel per node (measured at 300 nodes: ~14ms vs
// ~72ms wall). Below it, parallel box-model calls are cheaper.
const DOM_SNAPSHOT_MIN_MISSES = 24;

export interface BrokerOpenOptions {
  chromePath?: string;
  /** Attach to running Chrome, e.g. "http://127.0.0.1:9222". Overrides env. */
  cdpUrl?: string;
  /** Launch with this persistent profile dir. Overrides env. */
  profileDir?: string;
  /** Default true; false = visible window (desktop handover). */
  headless?: boolean;
  allowRemoteCdp?: boolean;
  /** Env source for CHROME_* vars (injectable for tests). */
  env?: Record<string, string | undefined>;
}

export class Broker {
  private cdp!: CdpClient;
  private chrome: LaunchedChrome | null = null;
  private refByKey = new Map<string, string>(); // stable identity -> ref
  private nodeByRef = new Map<string, AxNode>();
  private refCounter = 0;
  private rev = 0;
  private secrets = new Map<string, string>();
  // Last known bounds per backend node. Snapshot bounds are informational
  // (the planner never sees them) and may go stale after a layout shift;
  // resolve() always re-boxes the target and viewport-checks it before
  // acting, so clicks never dispatch at cached coordinates. Cleared on
  // goto/scroll. snapshot({ freshBounds: true }) bypasses the cache.
  private boundsCache = new Map<number, Bounds>();
  private viewport = { w: 1280, h: 800 }; // refreshed by every snapshot
  private ownTargetId: string | null = null; // tab WE opened (attach mode)
  private closed = false;
  /** How this broker got its browser: attach | persistent | ephemeral. */
  mode: ChromeMode = "ephemeral";
  /** Profile dir for launched modes; null when attached to user's Chrome. */
  profileDir: string | null = null;
  lastSnapshot: Snapshot | null = null;
  onDiff: ((d: Diff) => void) | null = null; // SessionManager hooks here

  static async open(arg?: string | BrokerOpenOptions): Promise<Broker> {
    const opts: BrokerOpenOptions = typeof arg === "string" ? { chromePath: arg } : (arg ?? {});
    const cfg = resolveChromeConfig(opts.env ?? process.env, opts);
    const b = new Broker();
    b.mode = cfg.mode;
    let wsUrl: string;
    let browserEndpoint = true;
    if (cfg.mode === "attach") {
      const attached = await attachChrome(cfg.cdpUrl, { allowRemote: cfg.allowRemote });
      wsUrl = attached.wsUrl;
      browserEndpoint = attached.endpoint === "browser";
    } else {
      b.chrome = await launchChrome(opts.chromePath, {
        profileDir: cfg.mode === "persistent" ? cfg.profileDir : undefined,
        headless: cfg.headless,
      });
      b.profileDir = b.chrome.profileDir;
      wsUrl = b.chrome.wsUrl;
    }
    b.cdp = await CdpClient.connect(wsUrl);
    if (browserEndpoint) {
      // Open our own tab; never hijack a tab the user is looking at.
      const { targetId } = await b.cdp.send("Target.createTarget", { url: "about:blank" }, false);
      b.ownTargetId = targetId;
      const { sessionId } = await b.cdp.send(
        "Target.attachToTarget", { targetId, flatten: true }, false);
      b.cdp.sessionId = sessionId;
    }
    const setup: Promise<any>[] = ["Page", "Runtime", "DOM", "Accessibility", "Network"]
      .map((domain) => b.cdp.send(`${domain}.enable`));
    // Fixed viewport only for our own headless launches. In attach/headed
    // mode the real window size is part of the user's real session.
    if (cfg.mode !== "attach" && cfg.headless) {
      setup.push(b.cdp.send("Emulation.setDeviceMetricsOverride",
        { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }));
    }
    await Promise.all(setup);
    return b;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.mode === "attach") {
      // The browser is the user's: close only the tab we opened, then
      // disconnect. Never kill their Chrome or touch their other tabs.
      if (this.ownTargetId) {
        await Promise.race([
          this.cdp.send("Target.closeTarget", { targetId: this.ownTargetId }, false)
            .catch(() => null),
          new Promise((r) => setTimeout(r, 2000)),
        ]);
      }
      this.cdp?.close();
      return;
    }
    this.cdp?.close();
    const proc = this.chrome?.proc;
    if (proc && proc.exitCode === null) {
      // Graceful first so a persistent profile flushes cookies/storage;
      // SIGKILL only if it does not exit promptly.
      const exited = new Promise<void>((r) => proc.once("exit", () => r()));
      proc.kill("SIGTERM");
      const graceful = await Promise.race([
        exited.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 3000)),
      ]);
      if (!graceful) { proc.kill("SIGKILL"); await exited.catch(() => {}); }
    }
    if (this.mode === "ephemeral" && this.profileDir) {
      try {
        rmSync(this.profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch { /* temp dir; OS cleanup will get it */ }
    }
  }

  // ---------- CDP stats (opt-in; see npm run profile) ----------

  setStatsEnabled(on: boolean): void { this.cdp.statsEnabled = on; }
  cdpStats(): Record<string, { count: number; ms: number }> {
    return Object.fromEntries([...this.cdp.stats].map(([k, v]) => [k, { ...v }]));
  }
  resetCdpStats(): void { this.cdp.resetStats(); }

  // ---------- secrets (never reach snapshot/diff/model) ----------

  /** Register a caller-supplied secret under a name, e.g. "password".
   *  The value is used only by fillSecret() and scrubbed from every
   *  snapshot, diff, step result and page text this broker produces. */
  registerSecret(name: string, value: string): void {
    if (!name) throw new Error("secret name must be non-empty");
    if (!value || value.length < 4) {
      throw new Error(
        `secret "${name}" is too short (<4 chars); refusing to register ` +
        `because scrubbing a very short value would corrupt snapshots`);
    }
    this.secrets.set(name, value);
  }

  hasSecret(name: string): boolean { return this.secrets.has(name); }
  clearSecret(name: string): void { this.secrets.delete(name); }
  clearSecrets(): void { this.secrets.clear(); }

  /** Replace every registered secret value in text with •••. */
  redact(text: string): string {
    if (!this.secrets.size) return text; // hot path: snapshot calls this per node
    let out = text;
    // Longest first so overlapping secrets scrub cleanly.
    for (const value of [...this.secrets.values()].sort((a, b) => b.length - a.length)) {
      out = out.split(value).join("•••");
    }
    return out;
  }

  private redactStep(step: MacroStep): MacroStep {
    if (step.do === "fill" && this.redact(step.text) !== step.text) {
      return { ...step, text: this.redact(step.text) };
    }
    return step;
  }

  /** Fill a field from a registered secret. The value is typed into the
   *  page but never appears in the returned detail or any snapshot. */
  async fillSecret(
    query: TargetQuery, secretName: string,
  ): Promise<{ detail: string; ms: number }> {
    const t0 = performance.now();
    const value = this.secrets.get(secretName);
    if (value === undefined) {
      throw new Error(
        `unknown secret "${secretName}"; caller must registerSecret() it first ` +
        `(secrets come from the user/caller, never from the model)`);
    }
    const node = await this.resolve({ query });
    await this.clickNode(node, { selectAll: true });
    await this.cdp.send("Input.insertText", { text: value });
    await this.snapshot();
    const fresh = this.nodeByRef.get(node.ref);
    if (!fresh?.value) {
      throw new Error(`secret field [${node.ref}] "${node.name}" is still empty after fill`);
    }
    return {
      detail: `filled [${node.ref}] "${node.name}" from secret "${secretName}" (value not shown)`,
      ms: performance.now() - t0,
    };
  }

  // ---------- perception ----------

  async snapshot(opts: { freshBounds?: boolean } = {}): Promise<Snapshot> {
    const [{ nodes }, loc] = await Promise.all([
      this.cdp.send("Accessibility.getFullAXTree"),
      this.evaluate<{ url: string; title: string; vw: number; vh: number }>(
        "({url: location.href, title: document.title, vw: innerWidth, vh: innerHeight})"),
    ]);
    if (loc?.vw) this.viewport = { w: loc.vw, h: loc.vh };
    const kept: AxNode[] = [];
    for (const n of nodes) {
      if (n.ignored) continue;
      const role = n.role?.value ?? "";
      if (!KEEP_ROLES.has(role)) continue;
      const name = (n.name?.value ?? "").trim();
      if (role === "StaticText" && !name) continue;
      let disabled = false, checked = false, expanded = false, focused = false;
      for (const p of n.properties ?? []) {
        const v = p.value?.value;
        if (p.name === "disabled") disabled = v === true;
        else if (p.name === "checked") checked = v === true || v === "true";
        else if (p.name === "expanded") expanded = v === true;
        else if (p.name === "focused") focused = v === true;
      }
      const key = n.backendDOMNodeId != null
        ? `dom:${n.backendDOMNodeId}` : `ax:${role}:${name}:${kept.length}`;
      let ref = this.refByKey.get(key);
      if (!ref) { ref = `e${++this.refCounter}`; this.refByKey.set(key, ref); }
      // Scrub registered secrets (e.g. a verification code in a plain
      // text field, which Chromium does NOT mask) from names and values.
      // Password fields arrive bullet-masked; normalize the bullet count
      // so even the password length does not leak.
      const rawValue = n.value?.value != null ? String(n.value.value) : undefined;
      kept.push({
        ref, role, name: this.redact(name),
        value: rawValue === undefined ? undefined
          : /^•+$/.test(rawValue) ? "••••••••" : this.redact(rawValue),
        disabled, checked, expanded, focused,
        backendNodeId: n.backendDOMNodeId,
        bounds: null,
      });
    }
    // Fuse geometry for interactive nodes. Most snapshots re-see the same
    // nodes (post-action, verify, replan), so reuse cached bounds and
    // only fetch misses — one DOMSnapshot call when there are many,
    // parallel box-model lookups when there are few.
    const misses: AxNode[] = [];
    for (const n of kept) {
      if (!INTERACTIVE.has(n.role) || n.backendNodeId == null) continue;
      const cached = opts.freshBounds ? undefined : this.boundsCache.get(n.backendNodeId);
      if (cached) n.bounds = cached;
      else misses.push(n);
    }
    if (misses.length > DOM_SNAPSHOT_MIN_MISSES) {
      await this.boundsViaDomSnapshot(misses);
    }
    const stillMissing = misses.filter((n) => !n.bounds);
    if (stillMissing.length) {
      await Promise.all(stillMissing.map(async (n) => {
        n.bounds = await this.boxOf(n.backendNodeId!);
      }));
    }
    if (this.boundsCache.size > 4000) this.boundsCache.clear();
    for (const n of misses) {
      if (n.bounds) this.boundsCache.set(n.backendNodeId!, n.bounds);
    }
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

  /** Bounds for many nodes in ONE CDP call. DOMSnapshot layout bounds are
   *  border-box in document coordinates; boxOf returns content-box in
   *  viewport coordinates. Centers agree (verified), w/h differ by the
   *  border+padding. Failures leave bounds null for the boxOf fallback. */
  private async boundsViaDomSnapshot(nodes: AxNode[]): Promise<void> {
    try {
      const { documents } = await this.cdp.send("DOMSnapshot.captureSnapshot",
        { computedStyles: [], includeDOMRects: true });
      const doc = documents?.[0];
      if (!doc?.layout) return;
      const want = new Map(nodes.map((n) => [n.backendNodeId!, n]));
      const { nodeIndex, bounds } = doc.layout;
      const sx = doc.scrollOffsetX ?? 0, sy = doc.scrollOffsetY ?? 0;
      for (let i = 0; i < nodeIndex.length; i++) {
        const node = want.get(doc.nodes.backendNodeId[nodeIndex[i]]);
        if (!node) continue;
        const [x, y, w, h] = bounds[i];
        const vx = x - sx, vy = y - sy;
        node.bounds = { x: vx, y: vy, w, h, cx: vx + w / 2, cy: vy + h / 2 };
      }
    } catch { /* fall through to per-node box model */ }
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

  private findByQuery(q: TargetQuery): AxNode | undefined {
    const wantName = q.name_contains ?? q.name;
    return this.lastSnapshot?.nodes.find((n) =>
      (!q.role || n.role.toLowerCase() === q.role.toLowerCase()) &&
      (!wantName || n.name.toLowerCase().includes(wantName.toLowerCase())));
  }

  private async resolve(
    step: { ref?: string; query?: TargetQuery },
    opts: { needBounds?: boolean } = {},
  ): Promise<AxNode> {
    let node: AxNode | undefined;
    let fromCache = false;
    if (step.ref) node = this.nodeByRef.get(step.ref);
    else if (step.query) {
      // Late binding: reuse the last snapshot when it is milliseconds old
      // (macro steps run back-to-back; the previous step already took a
      // post-action snapshot). Cache miss, a disabled match (the previous
      // action may have enabled it), or a stale snapshot all force a
      // fresh snapshot, preserving the old always-fresh semantics where
      // they matter (LLM-paced steps, consent-gate name checks).
      node = this.findByQuery(step.query);
      const ageMs = this.lastSnapshot
        ? Date.now() - this.lastSnapshot.capturedAt : Infinity;
      if (!node || node.disabled || ageMs > QUERY_CACHE_MAX_AGE_MS) {
        await this.snapshot();
        node = this.findByQuery(step.query);
      } else fromCache = true;
    }
    if (!node) throw new Error(`target not found: ${JSON.stringify(step.ref ?? step.query)}`);
    if (node.disabled) throw new Error(`target [${node.ref}] "${node.name}" is disabled`);
    if ((opts.needBounds ?? true) && INTERACTIVE.has(node.role)) {
      if (!(await this.ensureBounds(node))) {
        if (!fromCache) {
          throw new Error(`target [${node.ref}] "${node.name}" has no visible bounds`);
        }
        // Cached node went stale (removed/replaced since the snapshot):
        // refresh once and re-resolve rather than failing the step.
        await this.snapshot();
        const fresh = this.findByQuery(step.query!);
        if (!fresh) {
          throw new Error(`target not found: ${JSON.stringify(step.query)}`);
        }
        if (fresh.disabled) {
          throw new Error(`target [${fresh.ref}] "${fresh.name}" is disabled`);
        }
        node = fresh;
        if (!(await this.ensureBounds(node))) {
          throw new Error(`target [${node.ref}] "${node.name}" has no visible bounds`);
        }
      }
    }
    return node;
  }

  /** Fresh, visible bounds for an interactive node. Skips the scroll
   *  round trip when the last known center is already in the viewport,
   *  then re-boxes regardless — cached bounds never aim a click. If the
   *  re-box shows the node actually moved out of view, scroll + re-box. */
  private async ensureBounds(node: AxNode): Promise<boolean> {
    const visible = (b: Bounds | null | undefined): b is Bounds =>
      !!b && b.w > 0 && b.h > 0;
    const inViewport = (b: Bounds | null | undefined): boolean =>
      visible(b) && b.cx >= 0 && b.cy >= 0 &&
      b.cx <= this.viewport.w && b.cy <= this.viewport.h;
    if (node.backendNodeId == null) return visible(node.bounds);
    const scroll = () => this.cdp
      .send("DOM.scrollIntoViewIfNeeded", { backendNodeId: node.backendNodeId })
      .catch(() => {});
    const skippedScroll = inViewport(node.bounds);
    if (!skippedScroll) await scroll();
    node.bounds = await this.boxOf(node.backendNodeId);
    if (skippedScroll && visible(node.bounds) && !inViewport(node.bounds)) {
      await scroll();
      node.bounds = await this.boxOf(node.backendNodeId);
    }
    if (visible(node.bounds)) {
      this.boundsCache.set(node.backendNodeId, node.bounds);
      return true;
    }
    return false;
  }

  // ---------- verbs ----------

  async goto(url: string): Promise<void> {
    const loaded = this.cdp.waitEvent("Page.loadEventFired", 15000).catch(() => null);
    await this.cdp.send("Page.navigate", { url });
    await loaded;
    this.boundsCache.clear(); // backend ids/bounds belong to the old page
    await this.snapshot();
  }

  private async mouse(type: string, x: number, y: number, extra: object = {}): Promise<void> {
    await this.cdp.send("Input.dispatchMouseEvent", { type, x, y, ...extra });
  }

  async clickNode(node: AxNode, opts: { selectAll?: boolean } = {}): Promise<void> {
    const { cx, cy } = node.bounds!;
    // Pipeline move+press+release: send all three, await all three.
    // Awaiting mouseMoved alone waits ~a frame for its ack (measured
    // 16.5ms headless, 17ms for the sequential triple); pipelined acks
    // return in ~1.8ms and the events still apply in order (hover state,
    // toggles and post-click snapshot verified). mouseMoved is kept —
    // hover-open menus need it.
    const sends: Promise<any>[] = [
      this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy }),
      this.cdp.send("Input.dispatchMouseEvent",
        { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 }),
      this.cdp.send("Input.dispatchMouseEvent",
        { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 }),
    ];
    if (opts.selectAll) {
      // Ctrl+A in the just-focused field, so fill replaces instead of
      // appending. Mouse and key events share the input queue and apply
      // in order (verified 15/15 on re-fill). windowsVirtualKeyCode is
      // required — without it Chromium ignores the chord and re-fills
      // append (found via verification-code retry). Callers keep a
      // barrier before insertText: pipelining insertText in as well
      // garbles the field (measured — it takes a different path and
      // lands before the selection applies).
      const base = { key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 };
      sends.push(
        this.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...base }),
        this.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }),
      );
    }
    await Promise.all(sends);
  }

  async press(key: string): Promise<void> {
    const codes: Record<string, string> = {
      Enter: "Enter", Tab: "Tab", Escape: "Escape", ArrowDown: "ArrowDown",
      ArrowUp: "ArrowUp", Backspace: "Backspace",
    };
    const base = { key, code: codes[key] ?? key, windowsVirtualKeyCode: key === "Enter" ? 13 : 0 };
    await Promise.all([
      this.cdp.send("Input.dispatchKeyEvent",
        { type: "keyDown", ...base, ...(key === "Enter" ? { text: "\r" } : {}) }),
      this.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }),
    ]);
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

  async checkAssert(a: AssertSpec, textFound?: boolean): Promise<void> {
    if (a.url_contains && !this.lastSnapshot?.url.includes(a.url_contains)) {
      throw new Error(`assert url_contains "${a.url_contains}" failed (url=${this.lastSnapshot?.url})`);
    }
    if (a.text) {
      const found = textFound ?? await this.evaluate<boolean>(
        `document.body.innerText.includes(${JSON.stringify(a.text)})`);
      if (!found) throw new Error(`assert text "${a.text}" not on page`);
    }
  }

  /** Visible body text (capped, secrets scrubbed), for goal verification. */
  async pageText(): Promise<string> {
    const text = await this.evaluate<string>(
      "document.body ? document.body.innerText.slice(0, 20000) : ''").catch(() => "");
    return this.redact(text);
  }

  async screenshot(): Promise<string> {
    const { data } = await this.cdp.send("Page.captureScreenshot", { format: "png" });
    return data as string; // base64
  }

  // ---------- macro execution ----------

  /**
   * Execute one step. By default a fresh snapshot follows every mutating
   * step (local diff push + next-step resolution stay current — the
   * session's cancellation/replan logic relies on this; diffs do not
   * enter a running model generation). snapshotAfter:false defers that snapshot;
   * executeMacro({ lazySnapshots: true }) uses it when the next step does
   * not need fresh snapshot state. Fill value-asserts always snapshot.
   */
  async executeStep(
    step: MacroStep, extracted: Record<string, string>,
    opts: { snapshotAfter?: boolean } = {},
  ): Promise<StepResult> {
    const t0 = performance.now();
    const snapAfter = async () => {
      if (opts.snapshotAfter !== false) await this.snapshot();
    };
    const done = (detail?: string, ext?: string): StepResult =>
      ({ step: this.redactStep(step), ok: true, ms: performance.now() - t0,
         detail: detail ? this.redact(detail) : detail,
         extracted: ext ? this.redact(ext) : ext });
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
        await snapAfter();
        return done(`clicked [${node.ref}] "${node.name}"`);
      }
      case "fill": {
        const node = await this.resolve(step);
        await this.clickNode(node, { selectAll: true });
        await this.cdp.send("Input.insertText", { text: step.text });
        if (step.assert?.value !== undefined) await this.snapshot();
        else await snapAfter();
        if (step.assert?.value !== undefined) {
          const fresh = this.nodeByRef.get(node.ref);
          if ((fresh?.value ?? "") !== step.assert.value) {
            throw new Error(`assert value "${step.assert.value}" failed (got "${fresh?.value ?? ""}")`);
          }
        }
        return done(`filled [${node.ref}]`);
      }
      case "press": await this.press(step.key); await snapAfter(); return done(step.key);
      case "scroll":
        await this.mouse("mouseWheel", 640, 400, { deltaX: step.dx ?? 0, deltaY: step.dy ?? 600 });
        this.boundsCache.clear(); // viewport moved; cached bounds are wrong now
        await snapAfter(); return done("scrolled");
      case "wait_for":
        await this.waitFor(step.any, Math.min(step.timeout_ms ?? 4000, 4000));
        return done("condition met");
      case "assert": {
        // Snapshot and text check are independent: run them in parallel.
        const textFound = step.assert.text
          ? this.evaluate<boolean>(
              `document.body.innerText.includes(${JSON.stringify(step.assert.text)})`)
          : Promise.resolve(undefined);
        const [, found] = await Promise.all([this.snapshot(), textFound]);
        await this.checkAssert(step.assert, found);
        return done("assert ok");
      }
      case "extract": {
        // Reading a value needs no geometry: skip scroll+box entirely
        // (also removes extract's page-scrolling side effect).
        const node = await this.resolve(step, { needBounds: false });
        const text = node.value || node.name;
        extracted[step.into] = this.redact(text);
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
        extracted[step.into] = this.redact(text);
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

  /**
   * Run a whole macro locally in one call. Escalates only on failure.
   *
   * lazySnapshots (opt-in): defer the post-step snapshot when the next
   * step does not need fresh snapshot state — on a large page the AX
   * snapshot is the dominant per-step cost (~31ms at 300 interactive
   * nodes). Snapshots still happen before extract (value freshness),
   * inside wait_for/assert/goto/fill-assert, on failure, and at the end
   * (result snapshot/diff). Trade-off: onDiff fires coalesced at those
   * points instead of after every step, and a step that disables its
   * successor's target is caught by the click landing on a disabled
   * control (a no-op) rather than a resolve error. Default off: the
   * session path keeps per-step snapshots.
   */
  async executeMacro(
    macro: MacroStep[], opts: { lazySnapshots?: boolean } = {},
  ): Promise<MacroResult> {
    const t0 = performance.now();
    const before = this.lastSnapshot;
    const extracted: Record<string, string> = {};
    const steps: StepResult[] = [];
    let timeToFirstActionMs: number | null = null;
    let deferredSnapshot = false;
    for (let i = 0; i < macro.length; i++) {
      const stepT0 = performance.now();
      try {
        const next = macro[i + 1];
        const snapshotAfter = !opts.lazySnapshots ||
          i === macro.length - 1 || next?.do === "extract";
        const r = await this.executeStep(macro[i], extracted, { snapshotAfter });
        const mutating = ["click", "fill", "press", "scroll"].includes(macro[i].do);
        const fillAssert = macro[i].do === "fill" &&
          (macro[i] as any).assert?.value !== undefined;
        if (mutating && !snapshotAfter && !fillAssert) deferredSnapshot = true;
        else if (mutating || ["goto", "wait_for", "assert"].includes(macro[i].do)) {
          deferredSnapshot = false; // this step took a snapshot
        }
        if (timeToFirstActionMs === null) timeToFirstActionMs = performance.now() - t0;
        steps.push(r);
      } catch (e: any) {
        const reason = this.redact(e.message ?? String(e));
        steps.push({ step: this.redactStep(macro[i]), ok: false,
                     ms: performance.now() - stepT0, detail: reason });
        const snap = await this.snapshot().catch(() => this.lastSnapshot);
        return {
          status: e.blocked ? "blocked" : "assertion_failed",
          steps, extracted, failedStep: i, reason,
          diff: snap ? diffSnapshots(before, snap) : null,
          snapshot: snap, totalMs: performance.now() - t0, timeToFirstActionMs,
        };
      }
    }
    if (deferredSnapshot) await this.snapshot().catch(() => null);
    const snap = this.lastSnapshot;
    return {
      status: "done", steps, extracted,
      diff: snap ? diffSnapshots(before, snap) : null,
      snapshot: snap, totalMs: performance.now() - t0, timeToFirstActionMs,
    };
  }
}
