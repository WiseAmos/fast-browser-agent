// Streaming planner interface.
//
// "How do we stream to the LLM?" — the session is a persistent duplex
// channel, not request/response:
//   broker  --(state diffs, pushed as they happen)-->  planner
//   planner --(macro actions, emitted incrementally)--> broker
// The broker starts executing action #1 while the planner is still
// generating action #5 (early execution). A real LLM plugs in by
// implementing PlannerSession over a streaming API (see llm-planner.ts:
// OpenAI-compatible SSE chat completions, e.g. NVIDIA NIM / OpenAI;
// a Realtime/Live API would map diffs->input events, tool calls->actions).
import type { Diff, MacroStep, Snapshot, TargetQuery } from "./types.ts";

export interface PlannerSession {
  /** Broker pushes state diffs here as they occur (already coalesced). */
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
 * exact streaming interface an LLM would: binds semantic targets to refs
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
