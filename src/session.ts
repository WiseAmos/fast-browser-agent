// SessionManager: glue between broker and planner. Asymmetric
// streaming, not full-duplex: actions stream out of the planner and
// execute early; diffs are pushed in locally and, with chat transport,
// cannot enter a running generation — they drive cancellation and
// replanning only (see docs/ARCHITECTURE.md, "Streaming and the session").
//
// - Diff queue with a coalescing window: bursts of page changes merge
//   into one diff before delivery to the planner session.
// - Revision numbers: every snapshot/diff carries rev; actions planned
//   against an old rev whose refs were removed get cancelled, not run blind.
// - Priority diffs (e.g. dialog appeared) flush immediately but do not
//   by themselves cancel — the dialog may be what the macro expects
//   next. Hard cancellation is interrupt() / assertion failure /
//   repetition guard / invalidated ref.
// - Early execution: actions run as the planner yields them, while the
//   planner is still generating the rest.
import { mergeDiffs } from "./diff.ts";
import { executeReplay, toReplaySteps, type SiteMemory, type SiteMemoryStats } from "./site-memory.ts";
import { verifyGoal } from "./verify.ts";
import type { Planner, PlannerSession } from "./planner.ts";
import type { AxNode, Diff, GoalVerification, MacroResult, MacroStep, Snapshot, StepResult, VerificationResult } from "./types.ts";

export interface StepExecutor {
  executeStep(step: MacroStep, extracted: Record<string, string>): Promise<StepResult>;
  lastSnapshot: Snapshot | null;
  snapshot?: () => Promise<Snapshot>;
  pageText?: () => Promise<string>; // body text for goal verification
}

/** Optional runGoal extras. Omitting them keeps the original behaviour. */
export interface RunGoalOptions {
  /** Site memory / macro cache: replay a verified macro for this
   *  origin+path+goal at 0 model calls; record after verification PASS. */
  siteMemory?: SiteMemory;
}

/** What the site-memory cache did during a runGoal (when one was passed). */
export interface MemoryRunInfo {
  hit: boolean;        // a cached macro was found and replay attempted
  replayOk?: boolean;  // replay passed verification (planner never ran)
  recorded?: boolean;  // this run's verified macro was stored for next time
  key?: string;
  reason?: string;     // miss / fallback / not-recorded explanation
}

export class SessionManager {
  private queue: Diff[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private session: PlannerSession | null = null;
  private invalidatedRefs = new Set<string>();
  private interruptReason: string | null = null;
  deliveredDiffs: Diff[] = []; // for tests/observability

  private executor: StepExecutor;
  private coalesceMs: number;
  constructor(executor: StepExecutor, coalesceMs = 30) {
    this.executor = executor; this.coalesceMs = coalesceMs;
  }

  attach(session: PlannerSession): void { this.session = session; }

  /** Broker calls this on every state change. */
  pushDiff(diff: Diff): void {
    for (const r of diff.removed) this.invalidatedRefs.add(r);
    if (diff.priority === "interrupt") {
      // Priority diff (e.g. dialog): flush + notify immediately, but do NOT
      // cancel — the dialog may be exactly what the macro expects next.
      // Hard cancellation is interrupt() / assertion failure only.
      this.queue.push(diff);
      this.flush();
      return;
    }
    this.queue.push(diff);
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), this.coalesceMs);
    }
  }

  private flush(): void {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (!this.queue.length) return;
    const merged = mergeDiffs(this.queue);
    this.queue = [];
    this.deliveredDiffs.push(merged);
    this.session?.pushDiff(merged);
  }

  interrupt(reason: string): void {
    this.interruptReason = reason;
    this.session?.interrupt(reason);
  }

  /**
   * Multi-round goal loop: stream actions, execute early; when the
   * planner's generation ends without {"do":"done"} (page changed, more
   * steps needed) or a step fails, replan from a fresh snapshot with the
   * failure/history in context. This is the diff->replan half of the
   * streaming design for non-full-duplex LLM APIs.
   */
  async runGoal(planner: Planner, goal: string, maxRounds = 6,
                verify?: GoalVerification,
                opts?: RunGoalOptions): Promise<MacroResult & { memory?: MemoryRunInfo }> {
    const t0 = performance.now();
    const allSteps: StepResult[] = [];
    const extracted: Record<string, string> = {};
    let ttfa: number | null = null;
    let history = "";
    let lastVerification: VerificationResult | undefined;
    // Site memory: replay a previously verified macro for this
    // origin+path+goal deterministically (0 model calls); on any step
    // or verification failure invalidate it and fall through to the
    // planner below, which re-records after its own verification PASS.
    // Node identity is harvested from snapshots/diffs during the run so
    // recorded refs can be rebound to role+name queries (site-memory.ts).
    const memory = opts?.siteMemory;
    const memoryInfo: MemoryRunInfo | undefined = memory ? { hit: false } : undefined;
    let startUrl = "";
    let priorStats: SiteMemoryStats | undefined;
    const nodeByRef = new Map<string, AxNode>();
    const duplicateRefs = new Set<string>();
    let harvestedDiffs = this.deliveredDiffs.length;
    const harvest = (snap: Snapshot | null) => {
      if (!memory || !snap) return;
      const counts = new Map<string, number>();
      for (const n of snap.nodes) {
        const k = `${n.role.toLowerCase()}\n${n.name.toLowerCase()}`;
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
      for (const n of snap.nodes) {
        // First sighting wins: replay starts from the start page, so the
        // earliest name a ref had is the one its query must match there.
        if (!nodeByRef.has(n.ref)) nodeByRef.set(n.ref, n);
        if ((counts.get(`${n.role.toLowerCase()}\n${n.name.toLowerCase()}`) ?? 0) > 1) {
          duplicateRefs.add(n.ref);
        }
      }
      for (; harvestedDiffs < this.deliveredDiffs.length; harvestedDiffs++) {
        const d = this.deliveredDiffs[harvestedDiffs];
        for (const n of [...d.added, ...d.changed]) {
          if (!nodeByRef.has(n.ref)) nodeByRef.set(n.ref, n);
        }
      }
    };
    if (memory) {
      if (this.executor.snapshot) await this.executor.snapshot().catch(() => null);
      harvest(this.executor.lastSnapshot);
      startUrl = this.executor.lastSnapshot?.url ?? "";
      const entry = startUrl ? memory.lookup(startUrl, goal) : undefined;
      if (entry) {
        memoryInfo!.hit = true;
        memoryInfo!.key = entry.key;
        const replay = await executeReplay(entry, this.executor, verify);
        for (const [ref, node] of replay.nodeByRef) {
          if (!nodeByRef.has(ref)) nodeByRef.set(ref, node);
        }
        for (const ref of replay.duplicateRefs) duplicateRefs.add(ref);
        allSteps.push(...replay.steps);
        Object.assign(extracted, replay.extracted);
        ttfa = replay.timeToFirstActionMs;
        priorStats = memory.markReplay(startUrl, goal, replay.ok);
        if (replay.ok) {
          memoryInfo!.replayOk = true;
          return {
            status: "done", steps: allSteps, extracted,
            verification: replay.verification,
            diff: this.deliveredDiffs[this.deliveredDiffs.length - 1] ?? null,
            snapshot: this.executor.lastSnapshot,
            totalMs: performance.now() - t0, timeToFirstActionMs: ttfa,
            rounds: 0, memory: memoryInfo, // 0 planner generations
          };
        }
        memory.invalidate(startUrl, goal);
        memoryInfo!.replayOk = false;
        memoryInfo!.reason = `cached replay failed (${replay.reason}); invalidated, falling back to planner`;
        history += `- CACHED REPLAY FAILED: ${replay.reason}. The page may be ` +
          `partially progressed by the replay steps above; continue from the ` +
          `current page state, do not assume a fresh start.\n` +
          replay.steps.map((s) =>
            `- ${s.ok ? "ok" : "FAIL"} ${JSON.stringify(s.step)} ${s.detail ?? ""}`).join("\n") + "\n";
        harvest(this.executor.lastSnapshot);
      } else {
        memoryInfo!.reason = startUrl
          ? "no cached macro for this origin+path+goal"
          : "no start page snapshot; site memory needs the executor on the start page";
      }
    }
    for (let round = 1; round <= maxRounds; round++) {
      this.invalidatedRefs.clear();
      this.interruptReason = null;
      if (this.executor.snapshot) await this.executor.snapshot();
      harvest(this.executor.lastSnapshot);
      const context = history
        ? `${goal}\n\nProgress so far (round ${round}):\n${history}\nContinue from the current page. Emit {"do":"done"} only if the goal is fully achieved.`
        : goal;
      const result = await this.run(planner.start(context, this.executor.lastSnapshot));
      allSteps.push(...result.steps);
      Object.assign(extracted, result.extracted);
      harvest(this.executor.lastSnapshot);
      if (ttfa === null && result.timeToFirstActionMs !== null) {
        ttfa = result.timeToFirstActionMs;
      }
      const sawDone = result.steps.some((s) => s.step.do === "done" && s.ok);
      history += result.steps.map((s) =>
        `- ${s.ok ? "ok" : "FAIL"} ${JSON.stringify(s.step)} ${s.detail ?? ""}`).join("\n") + "\n";
      // Independent verification: "done" is a claim, not proof (live NIM
      // multi-step-flow false-done, 18 Dec). Check fresh page state with
      // code the model does not control. Verified => done even if the
      // model forgot to say so; claimed-but-unverified => replan with
      // the exact failures in context instead of returning success.
      let verification: VerificationResult | undefined;
      if (verify && result.status !== "blocked" && result.status !== "cancelled") {
        if (this.executor.snapshot) await this.executor.snapshot().catch(() => null);
        const text = this.executor.pageText
          ? await this.executor.pageText().catch(() => "") : "";
        verification = verifyGoal(verify, this.executor.lastSnapshot, extracted, text);
        lastVerification = verification;
        if (verification.ok) {
          // Record ONLY here: independent verification passed. A planner
          // "done" claim, a blocked/cancelled run, or a run with no
          // verification spec never enters the cache.
          if (memory && startUrl) {
            harvest(this.executor.lastSnapshot);
            const conv = toReplaySteps(allSteps, nodeByRef, duplicateRefs);
            if (conv.steps) {
              const entry = memory.record(startUrl, goal, conv.steps, verify, priorStats);
              memoryInfo!.recorded = true;
              memoryInfo!.key = entry.key;
            } else {
              memoryInfo!.recorded = false;
              memoryInfo!.reason = `verified but not recorded: ${conv.reason}`;
            }
          }
          return { ...result, status: "done", steps: allSteps, extracted, verification,
                   snapshot: this.executor.lastSnapshot,
                   totalMs: performance.now() - t0, timeToFirstActionMs: ttfa,
                   rounds: round, memory: memoryInfo } as MacroResult & { memory?: MemoryRunInfo };
        }
        if (sawDone) {
          history += `- VERIFICATION FAILED: planner claimed done but ` +
            `${verification.failures.join("; ")}. The goal is NOT achieved; ` +
            `keep working from the current page.\n`;
        }
        if (round === maxRounds) {
          return { ...result, status: "assertion_failed", steps: allSteps, extracted,
                   verification, snapshot: this.executor.lastSnapshot,
                   reason: `goal verification failed after ${maxRounds} rounds: ` +
                     verification.failures.join("; "),
                   totalMs: performance.now() - t0, timeToFirstActionMs: ttfa,
                   rounds: round, memory: memoryInfo } as MacroResult & { memory?: MemoryRunInfo };
        }
      } else if (sawDone && result.status === "done") {
        return { ...result, steps: allSteps, extracted,
                 totalMs: performance.now() - t0, timeToFirstActionMs: ttfa,
                 rounds: round, memory: memoryInfo } as MacroResult & { memory?: MemoryRunInfo };
      }
      // Ref-invalidation cancellation is a replan signal, not a user
      // interrupt: the page changed under the macro, so loop with a
      // fresh snapshot instead of giving up (live task 2, 18 Dec v2).
      const replanCancel = result.status === "cancelled" &&
        /invalidated by a newer diff/.test(result.reason ?? "");
      if (result.status === "blocked" ||
          (result.status === "cancelled" && !replanCancel)) {
        return { ...result, steps: allSteps, extracted,
                 totalMs: performance.now() - t0, timeToFirstActionMs: ttfa,
                 rounds: round, memory: memoryInfo } as MacroResult & { memory?: MemoryRunInfo };
      }
      // Empty generation = no progress, unless it failed (timeout/stall):
      // then retrying a fresh generation is exactly the recovery.
      if (!result.steps.length && result.status === "done") break;
      if (!result.steps.length) {
        history += `- planner round failed with no actions: ${result.reason ?? result.status}; retry\n`;
      }
    }
    return {
      status: "assertion_failed", steps: allSteps, extracted,
      reason: lastVerification
        ? `goal verification failed: ${lastVerification.failures.join("; ")}`
        : `goal not confirmed done after ${maxRounds} rounds`,
      verification: lastVerification,
      diff: this.deliveredDiffs[this.deliveredDiffs.length - 1] ?? null,
      snapshot: this.executor.lastSnapshot,
      totalMs: performance.now() - t0, timeToFirstActionMs: ttfa,
      memory: memoryInfo,
    };
  }

  /** Consume the planner's action stream, executing each action on arrival. */
  async run(session: PlannerSession): Promise<MacroResult> {
    this.attach(session);
    const t0 = performance.now();
    const extracted: Record<string, string> = {};
    const steps: StepResult[] = [];
    let timeToFirstActionMs: number | null = null;
    let index = 0;
    let lastStepJson = "", repeatCount = 0;
    try {
    for await (const step of session.actions()) {
      // Repetition guard: small models loop the last action instead of
      // emitting done. Cancel the generation and let runGoal replan.
      const stepJson = JSON.stringify(step);
      repeatCount = stepJson === lastStepJson ? repeatCount + 1 : 1;
      lastStepJson = stepJson;
      if (repeatCount > 2 && step.do !== "done") {
        session.interrupt("repetition guard");
        return this.finish("assertion_failed", steps, extracted, t0,
          timeToFirstActionMs, index,
          `repetition guard: planner repeated ${stepJson} ${repeatCount}x; generation cancelled for replan`);
      }
      if (this.interruptReason) {
        return this.finish("cancelled", steps, extracted, t0, timeToFirstActionMs,
          index, `interrupted: ${this.interruptReason}`);
      }
      const ref = (step as any).ref as string | undefined;
      // A ref counts as invalidated only if it is gone from the CURRENT
      // snapshot; refs removed then re-added by later diffs are fine.
      // (Live NIM run 18 Dec: without this, every macro cancelled after
      // one action and replanned, 4-5 rounds per task.)
      const refGone = ref && this.invalidatedRefs.has(ref) &&
        !(this.executor.lastSnapshot?.nodes.some((n) => n.ref === ref));
      if (ref && refGone) {
        return this.finish("cancelled", steps, extracted, t0, timeToFirstActionMs,
          index, `ref ${ref} invalidated by a newer diff; macro cancelled for replan`);
      }
      const stepT0 = performance.now();
      try {
        const r = await this.executor.executeStep(step, extracted);
        if (timeToFirstActionMs === null) timeToFirstActionMs = performance.now() - t0;
        steps.push(r);
      } catch (e: any) {
        steps.push({ step, ok: false, ms: performance.now() - stepT0, detail: e.message });
        // Assertion failure is a priority interrupt back to the planner.
        this.pushDiff({
          rev: this.executor.lastSnapshot?.rev ?? 0, baseRev: 0,
          added: [], removed: [], changed: [],
          priority: "interrupt", reason: `assertion failed at step ${index}: ${e.message}`,
        });
        return this.finish(e.blocked ? "blocked" : "assertion_failed",
          steps, extracted, t0, timeToFirstActionMs, index, e.message);
      }
      index++;
    }
    } catch (e: any) {
      // Planner stream failure (timeout, provider stall, HTTP error):
      // surface as a failed round so runGoal replans instead of hanging
      // or crashing the whole goal (live NIM stall, 18 Dec v2).
      return this.finish("assertion_failed", steps, extracted, t0,
        timeToFirstActionMs, index,
        `planner stream failed: ${e?.message ?? e}`);
    }
    this.flush();
    return this.finish(
      this.interruptReason ? "cancelled" : "done",
      steps, extracted, t0, timeToFirstActionMs,
      this.interruptReason ? index : undefined,
      this.interruptReason ?? undefined);
  }

  private finish(status: MacroResult["status"], steps: StepResult[],
    extracted: Record<string, string>, t0: number,
    ttfa: number | null, failedStep?: number, reason?: string): MacroResult {
    this.flush();
    return {
      status, steps, extracted, failedStep, reason,
      diff: this.deliveredDiffs[this.deliveredDiffs.length - 1] ?? null,
      snapshot: this.executor.lastSnapshot,
      totalMs: performance.now() - t0, timeToFirstActionMs: ttfa,
    };
  }
}
