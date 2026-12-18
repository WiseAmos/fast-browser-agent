// OpenAI-compatible streaming planner adapter.
//
// Works with NVIDIA NIM (https://integrate.api.nvidia.com/v1), OpenAI,
// and any provider exposing POST /chat/completions with SSE streaming.
// Config via env: LLM_BASE_URL, LLM_MODEL, LLM_API_KEY.
// No key set => demo planner stays default (see demo.ts / bench.ts).
//
// Streaming contract: the model is instructed to emit one JSON macro
// action per line (NDJSON). As tokens arrive over SSE we incrementally
// extract complete JSON objects and yield them immediately, so the
// broker executes action #1 while the model is still writing action #5.
// State diffs pushed mid-generation are queued; an interrupt diff
// aborts the HTTP stream. (A Realtime/Live API would instead map diffs
// to input events and tool calls to actions on one socket — same
// PlannerSession interface, different transport.)
import { formatSnapshot } from "./diff.ts";
import type { Planner, PlannerSession } from "./planner.ts";
import type { Diff, MacroStep, Snapshot } from "./types.ts";

export interface LlmConfig {
  baseUrl: string; model: string; apiKey?: string;
  /** Command that reads a chat-completions payload on stdin and writes
   *  raw SSE to stdout, authenticating itself (e.g. a vault-backed helper,
   *  so no key enters this process). */
  helperCmd?: string;
}

export function llmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LlmConfig | null {
  if (!env.LLM_API_KEY && !env.LLM_HELPER) return null;
  return {
    baseUrl: (env.LLM_BASE_URL ?? "https://integrate.api.nvidia.com/v1").replace(/\/$/, ""),
    // Live-tested 18 Dec 2026 on NIM: qwen4-35b-a3b (thinking off) plans
    // cleanly and emits done; nemotron lightning is faster to first token
    // but loops the last action instead of finishing.
    model: env.LLM_MODEL ?? "qwen/qwen4-35b-a3b",
    apiKey: env.LLM_API_KEY,
    helperCmd: env.LLM_HELPER,
  };
}

const SYSTEM = `You drive a web browser via macro actions. Reply with ONLY
newline-delimited JSON, one action per line, no prose, no code fences.
Verbs: {"do":"goto","url":...} {"do":"click","ref":"e12"}
{"do":"fill","ref":"e12","text":"...","assert":{"value":"..."}}
{"do":"press","key":"Enter"} {"do":"scroll","dy":600}
{"do":"wait_for","any":[{"text":"..."}],"timeout_ms":8000}
{"do":"extract","query":{"role":"link","name_contains":"..."},"into":"result"}
Use refs from the snapshot when the element exists; use query for
elements that will appear later. Emit actions as soon as you decide them.
Prefer clicking the visible submit/search/confirm button over pressing
Enter. After a click that changes the page, wait_for a distinctive text
that will appear, then extract. Finish with extract when the goal asks
for information. Do not invent refs.
Emit the COMPLETE macro in one reply: every action needed to achieve
the goal, in order, ending with {"do":"done"}. Do not stop after one
action. Use query targets and wait_for for elements that appear later.
Only omit later actions if they truly depend on unknown page content.
For extract of a result you have not seen yet, query by role only
(e.g. {"role":"link"}) or wait first, never guess its exact name.`;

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
      pushDiff(d) { diffsSeen.push(d); }, // priority diffs inform; interrupt() aborts
      interrupt() { abort.abort(); },
      async *actions(): AsyncGenerator<MacroStep> {
        const payload = {
          model: cfg.model, stream: true, temperature: 0, max_tokens: 400,
          // Reasoning models burn seconds in reasoning_content otherwise;
          // measured live on NIM 18 Dec 2026 (nemotron lightning: 0.59s
          // total with thinking off vs 3.0s+ of reasoning with it on).
          chat_template_kwargs: { enable_thinking: false },
          messages: [
            { role: "system", content: SYSTEM },
            { role: "user", content:
              `Goal: ${goal}\n\nPage snapshot:\n${snapshot ? formatSnapshot(snapshot) : "(no page yet)"}` },
          ],
        };
        let byteStream: AsyncIterable<Uint8Array>;
        if (cfg.helperCmd) {
          const { spawn } = await import("node:child_process");
          const [cmd, ...args] = cfg.helperCmd.split(/\s+/);
          const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
          abort.signal.addEventListener("abort", () => child.kill());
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
            signal: abort.signal,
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
      },
    };
  }
}
