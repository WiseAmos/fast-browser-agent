// Minimal raw-CDP client + Chromium launcher/attacher. Zero dependencies:
// Node 24 gives us global WebSocket and TypeScript type-stripping.
//
// Three ways to get a browser (see docs/REAL-WEB.md):
//   attach     — connect to a Chrome the USER already launched with
//                --remote-debugging-port (CHROME_CDP_URL). The user's own
//                session, profile and network; we never kill it.
//   persistent — launch Chrome with a caller-chosen profile dir
//                (CHROME_PROFILE_DIR) that survives restarts, so logins
//                the user establishes once are still there next run.
//   ephemeral  — launch with a throwaway temp profile (default; tests).
//
// SECURITY: CDP is unauthenticated full control of the browser — cookies,
// every tab, arbitrary JS, local files. Anyone who can reach the debug
// port owns that browser profile. Therefore: loopback endpoints only
// (non-loopback refused unless explicitly overridden), never expose the
// port to a LAN/internet, and use a dedicated profile for agent work
// rather than the profile holding your everyday logins. Since Chrome 136
// the debugging switches are ignored on the default data directory
// anyway; a non-default --user-data-dir is required.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export function findChrome(): string {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  // Project-local chrome-headless-shell (npm run setup:browser)
  const base = join(process.cwd(), ".browsers", "chrome-headless-shell");
  if (existsSync(base)) {
    for (const ver of readdirSync(base)) {
      const p = join(base, ver, "chrome-headless-shell-linux64", "chrome-headless-shell");
      if (existsSync(p)) return p;
    }
  }
  for (const p of ["/usr/bin/chromium", "/usr/bin/chromium-browser",
                   "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"]) {
    if (existsSync(p)) return p;
  }
  return "chromium"; // last resort: PATH lookup; set CHROME_PATH if this fails
}

export type ChromeMode = "ephemeral" | "persistent" | "attach";

export interface LaunchOptions {
  /** Persistent profile directory. Omit for an ephemeral temp profile. */
  profileDir?: string;
  /** Default true. Set false on a desktop for a visible window the user
   *  can watch and take over (CAPTCHA / verification handover). */
  headless?: boolean;
  /** Fixed debugging port (so other tools can attach). Default 0 = random. */
  remoteDebuggingPort?: number;
  extraArgs?: string[];
}

export interface LaunchedChrome {
  proc: ChildProcess;
  wsUrl: string;
  userDataDir: string;
  profileDir: string;
  mode: "ephemeral" | "persistent";
  headless: boolean;
}

export function launchChrome(
  chromePath = findChrome(), opts: LaunchOptions = {},
): Promise<LaunchedChrome> {
  const headless = opts.headless ?? true;
  const mode = opts.profileDir ? "persistent" : "ephemeral";
  const userDataDir = opts.profileDir
    ? resolve(opts.profileDir)
    : mkdtempSync(join(tmpdir(), "fba-profile-"));
  if (opts.profileDir) mkdirSync(userDataDir, { recursive: true });
  const args = [
    ...(headless ? ["--headless=new"] : []),
    // --no-sandbox is needed in containers/CI; a headed desktop Chrome
    // should keep its sandbox, so only add it for headless launches.
    ...(headless ? ["--no-sandbox"] : []),
    // NOTE: no --disable-frame-rate-limit / --run-all-compositor-stages
    // flags here, tempting as they look (input acks drop from ~16.5ms to
    // ~1ms): measured, they peg a CPU core at idle in headless shell
    // (4 CPU-sec per 3s wall) and slow everything else down (AX tree
    // 1.9->6.4ms, goto 14->81ms on a 1.5-CPU box). Pipelined input
    // events in broker.ts get the click win without the burn.
    "--disable-gpu", "--disable-dev-shm-usage",
    "--no-first-run", "--no-default-browser-check",
    `--remote-debugging-port=${opts.remoteDebuggingPort ?? 0}`,
    `--user-data-dir=${userDataDir}`,
    "--window-size=1280,800",
    ...(opts.extraArgs ?? []),
    "about:blank",
  ];
  return new Promise((resolvePromise, reject) => {
    const proc = spawn(chromePath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`Chromium launch timeout. stderr:\n${buf}`));
    }, 15000);
    proc.stderr!.on("data", (d) => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        resolvePromise({ proc, wsUrl: m[1], userDataDir, profileDir: userDataDir, mode, headless });
      }
    });
    proc.on("error", (e) => { clearTimeout(timer); reject(e); });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited (${code}) before DevTools ready. stderr:\n${buf}`));
    });
  });
}

// ---------- mode resolution (env + explicit overrides) ----------

export type ChromeConfig =
  | { mode: "attach"; cdpUrl: string; allowRemote: boolean }
  | { mode: "persistent"; profileDir: string; headless: boolean }
  | { mode: "ephemeral"; headless: boolean };

export interface ChromeConfigOverrides {
  cdpUrl?: string;
  profileDir?: string;
  headless?: boolean;
  allowRemoteCdp?: boolean;
}

/**
 * Precedence: explicit override (cdpUrl, then profileDir) >
 * CHROME_CDP_URL (attach to the user's running Chrome) >
 * CHROME_PROFILE_DIR (persistent launch) > ephemeral.
 * CHROME_HEADLESS=0 launches a visible window. CHROME_CDP_ALLOW_REMOTE=1
 * lifts the loopback-only rule for attach (discouraged; see header).
 */
export function resolveChromeConfig(
  env: Record<string, string | undefined> = process.env,
  overrides: ChromeConfigOverrides = {},
): ChromeConfig {
  const headless = overrides.headless ?? (env.CHROME_HEADLESS !== "0");
  const cdpUrl = overrides.cdpUrl ?? (overrides.profileDir ? undefined : env.CHROME_CDP_URL);
  if (cdpUrl) {
    const allowRemote = overrides.allowRemoteCdp ?? (env.CHROME_CDP_ALLOW_REMOTE === "1");
    validateCdpUrl(cdpUrl, allowRemote);
    return { mode: "attach", cdpUrl, allowRemote };
  }
  const profileDir = overrides.profileDir ?? env.CHROME_PROFILE_DIR;
  if (profileDir) {
    if (!profileDir.trim()) throw new Error("CHROME_PROFILE_DIR is empty");
    return { mode: "persistent", profileDir, headless };
  }
  return { mode: "ephemeral", headless };
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

function validateCdpUrl(raw: string, allowRemote: boolean): URL {
  let url: URL;
  try { url = new URL(raw); } catch {
    throw new Error(
      `Invalid CDP URL "${raw}". Expected e.g. http://127.0.0.1:9222 ` +
      `(the --remote-debugging-port of a Chrome you launched) or a ws:// DevTools URL.`);
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) {
    throw new Error(`Unsupported CDP URL protocol "${url.protocol}" in "${raw}"; use http:// or ws://.`);
  }
  if (!allowRemote && !isLoopbackHost(url.hostname)) {
    throw new Error(
      `Refusing non-loopback CDP endpoint "${raw}": the DevTools port is ` +
      `unauthenticated full control of the browser and must stay on ` +
      `localhost. Tunnel it over SSH (ssh -L 9222:localhost:9222 <host>) ` +
      `and attach to http://127.0.0.1:9222, or set CHROME_CDP_ALLOW_REMOTE=1 ` +
      `only if you fully understand the exposure.`);
  }
  return url;
}

// ---------- attach to a running Chrome ----------

export interface AttachedChrome {
  wsUrl: string;
  /** "browser" = browser-level endpoint (we can open our own tab);
   *  "target" = a single existing page target (we drive that tab). */
  endpoint: "browser" | "target";
  browser?: string;
  protocolVersion?: string;
  userAgent?: string;
  targetUrl?: string;
}

const ATTACH_HINT =
  `Is Chrome running with remote debugging on that port? Launch a ` +
  `dedicated-profile Chrome, e.g.:\n` +
  `  google-chrome --remote-debugging-port=9222 --user-data-dir="$HOME/.fba-chrome-profile"\n` +
  `(Chrome 136+ ignores --remote-debugging-port on the default profile; ` +
  `a non-default --user-data-dir is required, and that profile starts ` +
  `signed out — sign in once inside that window.) Then set ` +
  `CHROME_CDP_URL=http://127.0.0.1:9222. See docs/REAL-WEB.md.`;

/**
 * Resolve a user-supplied CDP endpoint to a WebSocket URL.
 * Accepts http://127.0.0.1:9222 (queries /json/version, falls back to
 * /json/list) or a direct ws:// DevTools URL. Never launches or kills
 * anything; the browser belongs to the user.
 */
export async function attachChrome(
  cdpUrl: string,
  opts: { allowRemote?: boolean; timeoutMs?: number } = {},
): Promise<AttachedChrome> {
  const allowRemote = opts.allowRemote ?? false;
  const url = validateCdpUrl(cdpUrl, allowRemote);
  const timeoutMs = opts.timeoutMs ?? 5000;

  if (url.protocol === "ws:" || url.protocol === "wss:") {
    return {
      wsUrl: cdpUrl,
      endpoint: url.pathname.includes("/devtools/page/") ? "target" : "browser",
    };
  }

  const base = `${url.protocol}//${url.host}`;
  const getJson = async (path: string): Promise<any> => {
    const res = await fetch(base + path, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`GET ${path} -> HTTP ${res.status}`);
    return res.json();
  };

  let versionError: unknown = null;
  try {
    const v = await getJson("/json/version");
    if (v?.webSocketDebuggerUrl) {
      // The returned WS URL should point back at the same loopback host;
      // refuse a surprise non-loopback redirect target.
      validateCdpUrl(v.webSocketDebuggerUrl, allowRemote);
      return {
        wsUrl: v.webSocketDebuggerUrl, endpoint: "browser",
        browser: v.Browser, protocolVersion: v["Protocol-Version"],
        userAgent: v["User-Agent"],
      };
    }
    versionError = new Error("/json/version returned no webSocketDebuggerUrl");
  } catch (e) { versionError = e; }

  // Fallback: page-target endpoint from /json/list (older/partial setups).
  try {
    const targets = await getJson("/json/list");
    const page = Array.isArray(targets)
      ? targets.find((t: any) => t.type === "page" && t.webSocketDebuggerUrl)
      : null;
    if (page) {
      validateCdpUrl(page.webSocketDebuggerUrl, allowRemote);
      return { wsUrl: page.webSocketDebuggerUrl, endpoint: "target", targetUrl: page.url };
    }
    throw new Error("/json/list has no page target with a webSocketDebuggerUrl; open a tab in that Chrome");
  } catch (e: any) {
    throw new Error(
      `Could not attach to Chrome at ${cdpUrl}: ` +
      `${(versionError as Error)?.message ?? versionError}; ${e.message}. ${ATTACH_HINT}`);
  }
}

type Handler = (params: any) => void;

export class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: Function; reject: Function }>();
  private handlers = new Map<string, Set<Handler>>();
  sessionId: string | null = null;
  /** Opt-in round-trip stats: per-method call count + summed ms.
   *  Off by default so the hot path pays one boolean check. */
  statsEnabled = false;
  readonly stats = new Map<string, { count: number; ms: number }>();

  resetStats(): void { this.stats.clear(); }

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev: any) => {
      const msg = JSON.parse(ev.data.toString());
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else p.resolve(msg.result);
      } else if (msg.method) {
        for (const h of this.handlers.get(msg.method) ?? []) h(msg.params);
      }
    });
  }

  static connect(wsUrl: string): Promise<CdpClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.addEventListener("open", () => resolve(new CdpClient(ws)));
      ws.addEventListener("error", (e: any) => reject(new Error(`CDP WS error: ${e.message ?? e}`)));
    });
  }

  send<T = any>(method: string, params: Record<string, any> = {}, useSession = true): Promise<T> {
    const id = this.nextId++;
    const payload: any = { id, method, params };
    if (useSession && this.sessionId) payload.sessionId = this.sessionId;
    const result = new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
    if (this.statsEnabled) {
      const t0 = performance.now();
      const record = () => {
        const s = this.stats.get(method) ?? { count: 0, ms: 0 };
        s.count++; s.ms += performance.now() - t0;
        this.stats.set(method, s);
      };
      result.then(record, record);
    }
    return result;
  }

  on(method: string, handler: Handler): void {
    if (!this.handlers.has(method)) this.handlers.set(method, new Set());
    this.handlers.get(method)!.add(handler);
  }

  waitEvent(method: string, timeoutMs = 10000): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting ${method}`)), timeoutMs);
      const h = (p: any) => { clearTimeout(timer); this.handlers.get(method)?.delete(h); resolve(p); };
      this.on(method, h);
    });
  }

  close(): void { try { this.ws.close(); } catch { /* noop */ } }
}
