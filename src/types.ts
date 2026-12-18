// Shared types for the fast browser agent MVP.
// The model/planner only ever sees Snapshots, Diffs and MacroSteps.
// It never sees CDP, the raw DOM, or credentials (broker separation).

export interface Bounds { x: number; y: number; w: number; h: number; cx: number; cy: number }

export interface AxNode {
  ref: string;                 // stable ref, e.g. "e12"
  role: string;                // button, textbox, link, heading, ...
  name: string;                // accessible name
  value?: string;
  disabled?: boolean;
  checked?: boolean;
  expanded?: boolean;
  focused?: boolean;
  bounds?: Bounds | null;
  backendNodeId?: number;      // broker-internal, stripped before model use in prod
}

export interface Snapshot {
  rev: number;
  url: string;
  title: string;
  nodes: AxNode[];
  capturedAt: number;
}

export interface Diff {
  rev: number;                 // revision this diff produces
  baseRev: number;             // revision it applies on top of
  added: AxNode[];
  removed: string[];           // refs
  changed: AxNode[];
  url?: string;
  title?: string;
  priority: "normal" | "interrupt"; // dialog / assertion failure => interrupt
  reason?: string;
}

export interface TargetQuery { role?: string; name_contains?: string; name?: string }

export type MacroStep =
  | { do: "goto"; url: string }
  | { do: "click"; ref?: string; query?: TargetQuery; consent?: boolean }
  | { do: "fill"; ref?: string; query?: TargetQuery; text: string; assert?: AssertSpec }
  | { do: "press"; key: string }
  | { do: "scroll"; dy?: number; dx?: number }
  | { do: "wait_for"; any: WaitCond[]; timeout_ms?: number }
  | { do: "assert"; assert: AssertSpec }
  | { do: "extract"; ref?: string; query?: TargetQuery; into: string }
  | { do: "extract_text"; selector?: string; text_contains?: string; into: string }
  | { do: "screenshot"; into?: string }
  | { do: "done"; summary?: string };

export interface WaitCond { text?: string; url_contains?: string; selector?: string; role?: string; name_contains?: string }
export interface AssertSpec { value?: string; text?: string; url_contains?: string }

export interface StepResult {
  step: MacroStep;
  ok: boolean;
  ms: number;
  detail?: string;
  extracted?: string;
}

/** Caller-supplied proof a goal is achieved; checked independently of the model. */
export interface GoalVerification {
  text?: string | string[];            // must appear in page text / AX names
  url_contains?: string;
  extracted?: Record<string, string>;  // key -> required substring
}
export interface VerificationResult {
  ok: boolean;
  checks: string[];    // passed checks, human-readable
  failures: string[];  // failed checks, fed back to the planner on replan
}

export type MacroStatus = "done" | "assertion_failed" | "blocked" | "cancelled" | "error";

export interface MacroResult {
  status: MacroStatus;
  steps: StepResult[];
  extracted: Record<string, string>;
  diff: Diff | null;
  snapshot: Snapshot | null;
  failedStep?: number;
  reason?: string;
  totalMs: number;
  timeToFirstActionMs: number | null;
  rounds?: number; // planner generations used (runGoal)
  verification?: VerificationResult; // independent goal check, when a spec was supplied
}
