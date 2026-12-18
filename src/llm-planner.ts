// OpenAI-compatible streaming planner adapter.
//
// Works with NVIDIA NIM (https://integrate.api.nvidia.com/v1), OpenAI,
// and any provider exposing POST /chat/completions with SSE streaming.
// Config via env: LLM_BASE_URL, LLM_MODEL, LLM_API_KEY.
// No key set => demo planner stays default (see demo.ts / bench.ts).
//
// Streaming contract (outbound only): the model is instructed to emit
// one JSON macro action per line (NDJSON). As tokens arrive over SSE we
// incrementally extract complete JSON objects and yield them
// immediately, so the broker executes action #1 while the model is
// still writing action #5 (early execution).
// Inbound, there is no streaming to the model: chat completions cannot
// accept input mid-generation. State diffs pushed via pushDiff are
// queued locally and never fed to the model; the model's next sight of
// the page is the fresh snapshot in the next runGoal replan round.
// Only interrupt() aborts the HTTP stream (repetition guard / external
// interrupt) — a priority diff by itself does not. A Realtime/Live/
// steering transport could map diffs->input events and tool
// calls->actions on one socket; not implemented (see
// docs/ARCHITECTURE.md, "Full-duplex transports").
import type { Planner, PlannerSession } from "./planner.ts";
import type { Diff, MacroStep, Snapshot } from "./types.ts";

export interface LlmConfig {
  baseUrl: string; model: string; apiKey?: string;
  /** Command that reads a chat-completions payload on stdin and writes
   *  raw SSE to stdout, authenticating itself (e.g. a vault-backed helper,
   *  so no key enters this process). */
  helperCmd?: string;
  /** Tried once if the primary model fails/times out before any action. */
  fallbackModel?: string;
}

export function llmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LlmConfig | null {
  if (!env.LLM_API_KEY && !env.LLM_HELPER) return null;
  return {
    baseUrl: (env.LLM_BASE_URL ?? "https://integrate.api.nvidia.com/v1").replace(/\/$/, ""),
    // Live-tested 18 Dec 2026 on NIM: qwen4-35b-a3b (thinking off) plans
    // cleanly and emits done; nemotron lightning is faster to first token
    // but loops the last action instead of finishing. Re-probed 18 Dec
    // evening vs bolt-e4b / laguna-xs / inkling-mini / nano-omni etc:
    // none faster (TTFA medians all ~1.0-1.4s, high variance) and the
    // fast ones plan worse (miss checkbox, guess wait text) — qwen stays.
    model: env.LLM_MODEL ?? "qwen/qwen4-35b-a3b",
    apiKey: env.LLM_API_KEY,
    helperCmd: env.LLM_HELPER,
    // Free-tier endpoints stall per-model (qwen hung >45s on 18 Dec v2
    // while bolt-e4b answered in 0.64s); fall back before giving up.
    fallbackModel: env.LLM_FALLBACK_MODEL ?? "nvidia/nemotron-3.5-bolt-e4b",
  };
}

// Kept short on purpose: on fixture pages the system prompt was ~85% of
// prompt chars (1,245 of ~1,460), and every token is prefill latency.
// Discipline rules that live testing showed matter are all retained:
// complete macro in one reply, refs vs query, click-over-Enter,
// wait-then-extract, role-only extract for unseen results. Added
// 18 Dec: verification-key rule — without it the model re-extracted
// into "result" for 6 rounds while the verifier waited on "top"
// (10-19s task); a vague wording still failed (model read "top" as an
// adjective + emitted prose), the explicit KEY="" example fixed it
// 3/3 in probes. Net system 1,245 -> 1,148 chars
// (incl. a case-sensitivity rule: lowercase wait_for "results"
// timed out 4s live; exact-casing example fixed it 3/3 in probes).
export const PLANNER_SYSTEM = `Drive a browser via macro actions. Reply ONLY NDJSON: one JSON action per line, no prose/fences, even when replanning or fixing a failure.
Verbs: {"do":"goto","url":...} {"do":"click","ref":"e12"} {"do":"fill","ref":"e12","text":"..."} {"do":"press","key":"Enter"} {"do":"scroll","dy":600} {"do":"wait_for","any":[{"text":"..."}]} {"do":"extract","query":{"role":"link"},"into":"result"} {"do":"done"}
Emit the COMPLETE macro in one reply, in order, ending {"do":"done"}; never stop after one action. Use snapshot refs for existing elements (never invent refs); query+wait_for for elements appearing later. Prefer clicking the visible submit/search button over Enter. After a page-changing click, wait_for distinctive new text (case-sensitive: exact casing, e.g. "Results" not "results"), then continue; finish with extract when the goal asks for information. Extract unseen results by role, plus name_contains with a topic word from the goal when it names one (e.g. goal mentions revenue: {"role":"heading","name_contains":"revenue"}); never guess exact full names, and wait_for that topic text before extracting. If verification says extracted KEY="" (e.g. extracted top=""), re-extract into exactly that key ("into":"top"), even if already extracted under another name. Omit later actions only if they depend on unknown page content.`;

/**
 * Compact snapshot for the planner prompt. formatSnapshot (diff.ts,
 * kept for human/demo output) repeats every label: on fixtures ~half
 * the nodes are StaticText twins of a heading/button/input name.
 * Here: drop StaticText whose name any other node already carries
 * (unique page text is kept), drop rev/labels/brackets, cap long
 * names. Interactive duplicates are never dropped — refs differ.
 */
export function formatSnapshotCompact(s: Snapshot): string {
  const named = new Set(s.nodes.filter((n) => n.role !== "StaticText" && n.name)
    .map((n) => n.name));
  const seenText = new Set<string>();
  const lines = [`${s.url} | ${s.title}`];
  for (const n of s.nodes) {
    if (n.role === "StaticText") {
      if (!n.name || named.has(n.name) || seenText.has(n.name)) continue;
      seenText.add(n.name);
    }
    const name = n.name.length > 80 ? n.name.slice(0, 79) + "…" : n.name;
    const bits = [`${n.ref} ${n.role}`];
    if (name) bits.push(`"${name}"`);
    if (n.value) bits.push(`value="${n.value}"`);
    if (n.disabled) bits.push("disabled");
    if (n.checked) bits.push("checked");
    if (n.expanded) bits.push("expanded");
    if (n.focused) bits.push("focused");
    lines.push(bits.join(" "));
  }
  return lines.join("\n");
}

/** Incrementally extract complete JSON objects from a token stream. */
export class JsonObjectStream {
  private buf = "";
  push(chunk: string): any[] {
    this.buf += chunk;
    const out: any[] = [];
    for (;;) {
      const start = this.buf.indexOf("{");
      if (start === -1) { this.buf = ""; break; }
      let depth = 0, inStr = false, esc = false, end = -1;
      for (let i = start; i < this.buf.length; i++) {
        const c = this.buf[i];
        if (esc) { esc = false; continue; }
        if (c === "\\") { esc = true; continue; }
        if (c === '"') inStr = !inStr;
        if (inStr) continue;
        if (c === "{") depth++;
        if (c === "}" && --depth === 0) { end = i; break; }
      }
      if (end === -1) { this.buf = this.buf.slice(start); break; }
      const raw = this.buf.slice(start, end + 1);
      this.buf = this.buf.slice(end + 1);
      try { out.push(JSON.parse(raw)); } catch { /* skip malformed */ }
    }
    return out;
  }
}

export class LlmPlanner implements Planner {
  calls = 0;
  private cfg: LlmConfig;
  private fetchFn: typeof fetch;
  constructor(cfg: LlmConfig, fetchFn: typeof fetch = fetch) {
    this.cfg = cfg; this.fetchFn = fetchFn;
  }

  start(goal: string, snapshot: Snapshot | null): PlannerSession {
    this.calls++;
    const cfg = this.cfg, fetchFn = this.fetchFn;
    const abort = new AbortController();
    const diffsSeen: Diff[] = [];
    return {
      pushDiff(d) { diffsSeen.push(d); }, // queued locally, never sent to the model (chat API: no mid-generation input); interrupt() aborts
      interrupt() { abort.abort(); },
      async *actions(): AsyncGenerator<MacroStep> {
        async function* generate(model: string): AsyncGenerator<MacroStep> {
        // Hard generation deadline: free-tier endpoints occasionally
        // stall for minutes; abort and fall back / replan instead.
        const genAbort = new AbortController();
        const onOuterAbort = () => genAbort.abort(abort.signal.reason);
        abort.signal.addEventListener("abort", onOuterAbort);
        const timeoutMs = Number(process.env.LLM_TIMEOUT_MS ?? 10000);
        const timer = setTimeout(() => genAbort.abort(
          new Error(`LLM generation timed out after ${timeoutMs}ms`)), timeoutMs);
        try {
        const payload = {
          model, stream: true, temperature: 0, max_tokens: 400,
          // Reasoning models burn seconds in reasoning_content otherwise;
          // measured live on NIM 18 Dec 2026 (nemotron lightning: 0.59s
          // total with thinking off vs 3.0s+ of reasoning with it on).
          chat_template_kwargs: { enable_thinking: false },
          messages: [
            { role: "system", content: PLANNER_SYSTEM },
            { role: "user", content:
              `Goal: ${goal}\nSnapshot:\n${snapshot ? formatSnapshotCompact(snapshot) : "(no page yet)"}` },
          ],
        };
        let byteStream: AsyncIterable<Uint8Array>;
        if (cfg.helperCmd) {
          const { spawn } = await import("node:child_process");
          const [cmd, ...args] = cfg.helperCmd.split(/\s+/);
          const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
          genAbort.signal.addEventListener("abort", () => child.kill());
          child.stdin.end(JSON.stringify(payload));
          let err = "";
          child.stderr.on("data", (d) => { err += d; });
          child.on("close", (code) => {
            if (code && code !== 0) console.error(`LLM helper exited ${code}: ${err.trim()}`);
          });
          byteStream = child.stdout;
        } else {
          const res = await fetchFn(`${cfg.baseUrl}/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${cfg.apiKey}`,
            },
            body: JSON.stringify(payload),
            signal: genAbort.signal,
          });
          if (!res.ok || !res.body) {
            throw new Error(`LLM request failed: HTTP ${res.status} ${await res.text().catch(() => "")}`);
          }
          byteStream = res.body as AsyncIterable<Uint8Array>;
        }
        const parser = new JsonObjectStream();
        const decoder = new TextDecoder();
        let sseBuf = "";
        for await (const value of byteStream) {
          sseBuf += decoder.decode(value, { stream: true });
          const lines = sseBuf.split("\n");
          sseBuf = lines.pop() ?? "";
          for (const line of lines) {
            const t = line.trim();
            if (!t.startsWith("data:")) continue;
            const data = t.slice(5).trim();
            if (data === "[DONE]") return;
            let delta = "";
            try {
              const j = JSON.parse(data);
              delta = j.choices?.[0]?.delta?.content ?? "";
            } catch { continue; }
            for (const action of parser.push(delta)) {
              if (action && typeof action.do === "string") yield action as MacroStep;
            }
          }
        }
        if (genAbort.signal.aborted) {
          throw (genAbort.signal.reason instanceof Error
            ? genAbort.signal.reason
            : new Error("LLM generation aborted"));
        }
        } finally {
          clearTimeout(timer);
          abort.signal.removeEventListener("abort", onOuterAbort);
        }
        }
        let yielded = 0;
        try {
          for await (const a of generate(cfg.model)) { yielded++; yield a; }
        } catch (e) {
          if (yielded === 0 && cfg.fallbackModel && cfg.fallbackModel !== cfg.model
              && !abort.signal.aborted) {
            console.error(`LLM primary ${cfg.model} failed (${(e as Error).message}); ` +
              `falling back to ${cfg.fallbackModel}`);
            yield* generate(cfg.fallbackModel);
          } else throw e;
        }
      },
    };
  }
}
