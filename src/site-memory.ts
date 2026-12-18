// Site memory / macro cache: repeat tasks replay deterministically at
// ~0 model calls instead of paying a planner generation every time.
//
// Key   = origin+path of the page the goal started on + normalised goal
//         signature (query/hash stripped: they are usually session state,
//         not page identity; numbers/dates in the goal are kept, so
//         "Book for 2026-12-20" and "Book for 2026-12-21" never collide).
// Value = the successful macro with every ref replaced by a query target
//         ({role, name_contains} captured while the run executed), so
//         replay survives ref renumbering across sessions/browsers, plus
//         the verification spec that proved it and usage stats.
//
// Safety rules (the cache must never become a consent bypass):
// - Record ONLY after independent goal verification passes (enforced by
//   the caller in session.ts; replay likewise refuses to run without a
//   verification spec to check against).
// - A macro containing a consent-gated click (same regex as broker.ts)
//   is never recorded: consent was given for that one execution, not
//   for every future repeat. Stored `consent:true` is stripped on
//   record AND on replay, so a hand-edited cache file cannot smuggle
//   consent past the broker gate either; if a page renames a benign
//   button to "Pay now", replay hits the broker gate, fails, and falls
//   back to the planner.
// - Fill steps into password/OTP/card-like fields are never recorded:
//   the cache file would otherwise persist secrets. Other fill text IS
//   persisted verbatim (that is what makes replay work), so treat the
//   cache file as sensitive; it is gitignored by default.
// - Any replay step failure or verification failure invalidates the
//   entry and falls back to the planner, which re-records on success.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { verifyGoal } from "./verify.ts";
import type {
  AxNode, GoalVerification, MacroStep, Snapshot, StepResult, VerificationResult,
} from "./types.ts";

export const DEFAULT_SITE_MEMORY_PATH = ".site-memory.json";

// Must mirror CONSENT_RE in broker.ts (not exported there; broker is the
// enforcement point, this copy only decides what is safe to cache).
const CONSENT_RE = /\b(pay|delete|send|place order|buy now|confirm order|remove)\b/i;
// Fields whose fill text must never be persisted to the cache file.
const SENSITIVE_FIELD_RE =
  /password|passwd|otp|one[- ]time|cvv|cvc|card number|ssn|social security|secret|api[- ]?key|token/i;
const MAX_RECORDED_STEPS = 100;

export interface SiteMemoryStats {
  uses: number;          // replay attempts
  successes: number;     // replays that passed verification
  failures: number;      // replays that failed a step or verification
  lastUsedAt: string | null;
}

export interface SiteMemoryEntry {
  key: string;
  origin: string;
  path: string;
  goal: string;            // original goal text, for humans debugging the file
  goalSignature: string;   // normalised goal, part of the key
  steps: MacroStep[];      // query-bound macro (no refs, no consent flags)
  verify?: GoalVerification;
  stats: SiteMemoryStats;
  recordedAt: string;
  updatedAt: string;
}

export interface SiteMemoryOptions {
  /** JSON file path. Default ".site-memory.json" (cwd-relative). */
  path?: string;
  /** false = in-memory only (tests, bench, demo fixtures). Default true. */
  persist?: boolean;
}

/** Lowercase, collapse whitespace, strip edge punctuation. Keeps digits. */
export function normalizeGoal(goal: string): string {
  return goal.toLowerCase().replace(/\s+/g, " ").trim()
    .replace(/^[\s"'`.,;:!?]+|[\s"'`.,;:!?]+$/g, "");
}

export function originPath(url: string): { origin: string; path: string } {
  try {
    const u = new URL(url);
    // file:// and friends have origin "null"; fall back to protocol+host.
    const origin = u.origin !== "null" ? u.origin : `${u.protocol}//${u.host}`;
    return { origin, path: u.pathname || "/" };
  } catch {
    return { origin: "", path: url.split(/[?#]/)[0] };
  }
}

export function siteKey(url: string, goal: string): string {
  const { origin, path } = originPath(url);
  return JSON.stringify([`${origin}${path}`, normalizeGoal(goal)]);
}

export function isConsentGatedName(name: string): boolean {
  return CONSENT_RE.test(name);
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export interface ReplayConversion {
  steps: MacroStep[] | null; // null = not safely recordable, see reason
  reason?: string;
}

/**
 * Convert executed steps into a replayable macro: refs become
 * {role, name_contains} queries using node identity captured during the
 * run; done/screenshot steps drop out. Returns null (do not record)
 * rather than a macro that might click the wrong thing on replay:
 * unknown ref, ambiguous duplicate role+name, consent-gated click, or
 * a sensitive fill. Only ok steps are kept, so a failed attempt that a
 * replan recovered from records prefix + continuation, not the failure.
 */
export function toReplaySteps(
  results: StepResult[],
  nodeByRef: Map<string, AxNode>,
  duplicateRefs: Set<string> = new Set(),
): ReplayConversion {
  const steps: MacroStep[] = [];
  for (const r of results) {
    if (!r.ok) continue;
    const step = r.step;
    if (step.do === "done" || step.do === "screenshot") continue;
    if (step.do === "click" || step.do === "fill" || step.do === "extract") {
      let query = step.query ? clone(step.query) : undefined;
      let targetName = query?.name_contains ?? query?.name ?? "";
      if (!query && step.ref) {
        const node = nodeByRef.get(step.ref);
        if (!node) {
          return { steps: null, reason: `ref ${step.ref} was never captured; cannot bind it to a query` };
        }
        if (duplicateRefs.has(step.ref)) {
          return { steps: null, reason: `"${node.name}" (${node.role}) is ambiguous on the page; query replay could hit the wrong element` };
        }
        if (!node.name && !node.role) {
          return { steps: null, reason: `ref ${step.ref} has no role/name to bind a query to` };
        }
        query = node.name
          ? { role: node.role, name_contains: node.name }
          : { role: node.role };
        targetName = node.name;
      }
      if (!query) return { steps: null, reason: `${step.do} step has neither ref nor query` };
      if (step.do === "click" && isConsentGatedName(targetName)) {
        return { steps: null, reason: `click "${targetName}" is consent-gated; consent does not carry over to replays` };
      }
      if (step.do === "fill" && SENSITIVE_FIELD_RE.test(targetName)) {
        return { steps: null, reason: `fill into "${targetName}" looks sensitive; refusing to persist its text` };
      }
      const { ref: _ref, consent: _consent, ...rest } = step as any;
      steps.push({ ...clone(rest), query });
    } else {
      steps.push(clone(step));
    }
  }
  if (!steps.length) return { steps: null, reason: "no replayable steps (goal needed no actions)" };
  if (steps.length > MAX_RECORDED_STEPS) {
    return { steps: null, reason: `macro too long to cache (${steps.length} steps)` };
  }
  return { steps };
}

/** Minimal executor surface replay needs; Broker satisfies it structurally. */
export interface ReplayExecutor {
  executeStep(step: MacroStep, extracted: Record<string, string>): Promise<StepResult>;
  lastSnapshot: Snapshot | null;
  snapshot?: () => Promise<Snapshot>;
  pageText?: () => Promise<string>;
}

export interface ReplayOutcome {
  ok: boolean;
  steps: StepResult[];
  extracted: Record<string, string>;
  verification?: VerificationResult;
  reason?: string;
  failedStep?: number;
  totalMs: number;
  timeToFirstActionMs: number | null;
  /** Node identity seen during replay, so a planner fallback that
   *  re-records can still bind refs the replay resolved mid-macro. */
  nodeByRef: Map<string, AxNode>;
  duplicateRefs: Set<string>;
}

/**
 * Execute a cached macro deterministically (no planner, no model) and
 * verify the result independently. Query targets are resolved against
 * the executor's freshest snapshot to a current ref when possible —
 * the broker snapshots after every step, so lastSnapshot is current,
 * and this saves the extra snapshot broker.resolve() would take per
 * query step. A query that does not match the current snapshot is sent
 * as-is for broker late binding. Stored consent flags are stripped:
 * replay always goes through the broker consent gate.
 */
export async function executeReplay(
  entry: SiteMemoryEntry,
  executor: ReplayExecutor,
  verify?: GoalVerification,
): Promise<ReplayOutcome> {
  const t0 = performance.now();
  const spec = verify ?? entry.verify;
  const extracted: Record<string, string> = {};
  const steps: StepResult[] = [];
  const nodeByRef = new Map<string, AxNode>();
  const duplicateRefs = new Set<string>();
  let ttfa: number | null = null;
  const finish = (ok: boolean, extra: Partial<ReplayOutcome> = {}): ReplayOutcome => ({
    ok, steps, extracted, totalMs: performance.now() - t0,
    timeToFirstActionMs: ttfa, nodeByRef, duplicateRefs, ...extra,
  });
  const harvest = (snap: Snapshot | null) => {
    if (!snap) return;
    const counts = new Map<string, number>();
    for (const n of snap.nodes) {
      const k = `${n.role.toLowerCase()}\n${n.name.toLowerCase()}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    for (const n of snap.nodes) {
      if (!nodeByRef.has(n.ref)) nodeByRef.set(n.ref, n);
      if ((counts.get(`${n.role.toLowerCase()}\n${n.name.toLowerCase()}`) ?? 0) > 1) {
        duplicateRefs.add(n.ref);
      }
    }
  };
  if (!spec) {
    return finish(false, { reason: "cached macro has no verification spec; refusing unverified replay" });
  }
  for (let i = 0; i < entry.steps.length; i++) {
    harvest(executor.lastSnapshot);
    const stored = entry.steps[i];
    let step: MacroStep = clone(stored);
    if ((step.do === "click" || step.do === "fill" || step.do === "extract") && step.query) {
      const q = step.query;
      const wantName = q.name_contains ?? q.name;
      const node = executor.lastSnapshot?.nodes.find((n) =>
        (!q.role || n.role.toLowerCase() === q.role.toLowerCase()) &&
        (!wantName || n.name.toLowerCase().includes(wantName.toLowerCase())));
      if (node) {
        const { query: _query, ...rest } = step as any;
        step = { ...rest, ref: node.ref };
      }
    }
    if (step.do === "click") delete (step as any).consent; // never replay consent
    const stepT0 = performance.now();
    try {
      const r = await executor.executeStep(step, extracted);
      if (ttfa === null) ttfa = performance.now() - t0;
      steps.push(r);
      if (!r.ok) {
        return finish(false, { failedStep: i, reason: r.detail ?? `replay step ${i} (${step.do}) failed` });
      }
    } catch (e: any) {
      steps.push({ step, ok: false, ms: performance.now() - stepT0, detail: e.message });
      return finish(false, { failedStep: i, reason: e.message });
    }
  }
  if (executor.snapshot) await executor.snapshot().catch(() => null);
  harvest(executor.lastSnapshot);
  const text = executor.pageText ? await executor.pageText().catch(() => "") : "";
  const verification = verifyGoal(spec, executor.lastSnapshot, extracted, text);
  return verification.ok
    ? finish(true, { verification })
    : finish(false, {
        verification,
        reason: `replay verification failed: ${verification.failures.join("; ")}`,
      });
}

interface SiteMemoryFile { version: 1; entries: SiteMemoryEntry[] }

export class SiteMemory {
  readonly path: string | null; // null = in-memory only
  private byKey = new Map<string, SiteMemoryEntry>();

  constructor(opts: SiteMemoryOptions | string = {}) {
    const o: SiteMemoryOptions = typeof opts === "string" ? { path: opts } : opts;
    this.path = o.persist === false ? null : (o.path ?? DEFAULT_SITE_MEMORY_PATH);
    if (this.path) this.load();
  }

  get size(): number { return this.byKey.size; }
  entries(): SiteMemoryEntry[] { return [...this.byKey.values()].map(clone); }

  lookup(url: string, goal: string): SiteMemoryEntry | undefined {
    const entry = this.byKey.get(siteKey(url, goal));
    return entry ? clone(entry) : undefined;
  }

  /**
   * Store a verified macro. Caller must only call this after goal
   * verification passed. Stats carry over from a previous entry for the
   * same key (or from priorStats, when the old entry was invalidated
   * after a failed replay and the planner re-recorded).
   */
  record(url: string, goal: string, steps: MacroStep[],
         verify?: GoalVerification, priorStats?: SiteMemoryStats): SiteMemoryEntry {
    const { origin, path } = originPath(url);
    const key = siteKey(url, goal);
    const existing = this.byKey.get(key);
    const now = new Date().toISOString();
    const entry: SiteMemoryEntry = {
      key, origin, path, goal, goalSignature: normalizeGoal(goal),
      steps: clone(steps), verify: verify ? clone(verify) : undefined,
      stats: priorStats ?? existing?.stats ??
        { uses: 0, successes: 0, failures: 0, lastUsedAt: null },
      recordedAt: existing?.recordedAt ?? now, updatedAt: now,
    };
    this.byKey.set(key, entry);
    this.save();
    return clone(entry);
  }

  /** Record a replay attempt in stats; returns the updated stats. */
  markReplay(url: string, goal: string, ok: boolean): SiteMemoryStats | undefined {
    const entry = this.byKey.get(siteKey(url, goal));
    if (!entry) return undefined;
    entry.stats.uses++;
    if (ok) entry.stats.successes++; else entry.stats.failures++;
    entry.stats.lastUsedAt = new Date().toISOString();
    entry.updatedAt = entry.stats.lastUsedAt;
    this.save();
    return clone(entry.stats);
  }

  invalidate(url: string, goal: string): boolean {
    const removed = this.byKey.delete(siteKey(url, goal));
    if (removed) this.save();
    return removed;
  }

  private load(): void {
    let raw: string;
    try { raw = readFileSync(this.path!, "utf8"); }
    catch { return; } // no cache file yet: start empty
    try {
      const parsed = JSON.parse(raw) as SiteMemoryFile;
      if (parsed.version !== 1 || !Array.isArray(parsed.entries)) return;
      for (const e of parsed.entries) {
        if (e && typeof e.key === "string" && Array.isArray(e.steps)) {
          this.byKey.set(e.key, e);
        }
      }
    } catch { /* corrupt cache must never break the agent: start empty,
                 the next save overwrites it */ }
  }

  save(): void {
    if (!this.path) return;
    const file: SiteMemoryFile = { version: 1, entries: [...this.byKey.values()] };
    mkdirSync(dirname(this.path) || ".", { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n");
    renameSync(tmp, this.path); // atomic: a crash never leaves half a cache
  }
}
