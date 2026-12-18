// Planner interface — asymmetric streaming, NOT full-duplex.
//
// "How do we stream to the LLM?" Two directions, only one model-facing:
//   planner --(macro actions, emitted incrementally)--> broker
//   broker  --(state diffs, pushed locally)-->  planner session
// Actions stream OUT: the broker starts executing action #1 while the
// planner is still generating action #5 (early execution). Diffs are
// pushed IN to the local session only: with chat-completions transport
// (llm-planner.ts: OpenAI-compatible SSE, e.g. NVIDIA NIM / OpenAI) a
// diff cannot enter a generation already running — it drives local
// cancellation and the next replan round, whose prompt carries a fresh
// snapshot. A Realtime/Live/steering transport could map diffs->input
// events and tool calls->actions on one socket, but that is not
// implemented (design: docs/ARCHITECTURE.md, "Full-duplex transports").
import type { Diff, MacroStep, Snapshot, TargetQuery } from "./types.ts";

export interface PlannerSession {
  /** Session manager pushes coalesced state diffs here. Local signal
   *  only: with chat transport these never enter a running generation;
   *  they inform cancellation/replanning (see header). */
  pushDiff(diff: Diff): void;
  /** Actions emitted incrementally; broker executes as each arrives. */
  actions(): AsyncGenerator<MacroStep>;
  /** Interrupt signal: dialog/assertion failure/user takeover. */
  interrupt(reason: string): void;
}

export interface Planner {
  start(goal: string, snapshot: Snapshot | null): PlannerSession;
}

/** Semantic step a human/task-spec writes; planner binds it to refs. */
export interface SemanticStep {
  do: MacroStep["do"];
  target?: TargetQuery;
  text?: string;
  url?: string;
  key?: string;
  into?: string;
  consent?: boolean;
  waitText?: string;
  assertValue?: string;
}

/**
 * Deterministic rule-based planner (no API key needed). Implements the
 * same PlannerSession interface as the LLM adapter: binds semantic targets to refs
 * from the snapshot where possible, leaves a query for late binding where
 * the element does not exist yet, and yields actions one at a time.
 */
export class DemoPlanner implements Planner {
  calls = 0;
  private steps: SemanticStep[];
  private yieldDelayMs: number;
  constructor(steps: SemanticStep[], yieldDelayMs = 0) {
    this.steps = steps; this.yieldDelayMs = yieldDelayMs;
  }

  start(_goal: string, snapshot: Snapshot | null): PlannerSession {
    this.calls++;
    const steps = this.steps, delay = this.yieldDelayMs;
    let interrupted: string | null = null;
    const diffsSeen: Diff[] = [];
    return {
      pushDiff(d) { diffsSeen.push(d); }, // dialog diffs are expected in modal flows
      interrupt(reason) { interrupted = reason; },
      async *actions(): AsyncGenerator<MacroStep> {
        for (const s of steps) {
          if (interrupted) return; // stop emitting; broker reports cancellation
          if (delay) await new Promise((r) => setTimeout(r, delay));
          yield bind(s, snapshot);
        }
        yield { do: "done" };
      },
    };
  }
}

function bind(s: SemanticStep, snapshot: Snapshot | null): MacroStep {
  const node = s.target && snapshot?.nodes.find((n) =>
    (!s.target!.role || n.role === s.target!.role) &&
    (!s.target!.name_contains ||
      n.name.toLowerCase().includes(s.target!.name_contains.toLowerCase())));
  const target = node ? { ref: node.ref } : { query: s.target };
  switch (s.do) {
    case "goto": return { do: "goto", url: s.url! };
    case "click": return { do: "click", ...target, consent: s.consent };
    case "fill": return {
      do: "fill", ...target, text: s.text ?? "",
      ...(s.assertValue !== undefined ? { assert: { value: s.assertValue } } : {}),
    };
    case "press": return { do: "press", key: s.key ?? "Enter" };
    case "scroll": return { do: "scroll" };
    case "wait_for": return { do: "wait_for", any: [{ text: s.waitText }], timeout_ms: 8000 };
    case "extract": return { do: "extract", ...target, into: s.into ?? "result" };
    case "extract_text": return { do: "extract_text", text_contains: s.waitText, into: s.into ?? "result" };
    default: throw new Error(`DemoPlanner: unsupported step ${s.do}`);
  }
}
