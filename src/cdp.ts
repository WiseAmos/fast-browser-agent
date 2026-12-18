// Minimal raw-CDP client + Chromium launcher. Zero dependencies:
// Node 24 gives us global WebSocket and TypeScript type-stripping.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

export interface LaunchedChrome { proc: ChildProcess; wsUrl: string; userDataDir: string }

export function launchChrome(chromePath = findChrome()): Promise<LaunchedChrome> {
  const userDataDir = mkdtempSync(join(tmpdir(), "fba-profile-"));
  const args = [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`,
    "--window-size=1280,800", "about:blank",
  ];
  return new Promise((resolve, reject) => {
    const proc = spawn(chromePath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`Chromium launch timeout. stderr:\n${buf}`)), 15000);
    proc.stderr!.on("data", (d) => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(timer); resolve({ proc, wsUrl: m[1], userDataDir }); }
    });
    proc.on("error", (e) => { clearTimeout(timer); reject(e); });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited (${code}) before DevTools ready. stderr:\n${buf}`));
    });
  });
}

type Handler = (params: any) => void;

export class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: Function; reject: Function }>();
  private handlers = new Map<string, Set<Handler>>();
  sessionId: string | null = null;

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
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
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
