# Fast Browser Agent

**Human-speed browser navigation for agents — delete the screenshot loop.**

Most browser agents work like this: screenshot → model thinks → one click →
new screenshot → repeat. Every step pays full model latency, and the model
spends its vision budget reading pixels of a page the browser already
understands structurally.

Fast Browser Agent replaces that loop with three ideas, inspired by
streaming computer-use systems (e.g. OpenAI's Skydive) and broker-style
browser stacks. Inspired by, not equivalent to: this is **not** a
full-duplex system — see
[What streaming means here](#what-streaming-means-here-and-what-it-doesnt)
below for exactly which directions stream and which do not.

1. **Structured state, diffed locally.** The broker perceives the page
   through the accessibility tree — roles, names, states, bounds — pruned
   and tagged with stable refs (`e1`, `e2`, …). Each new snapshot is diffed
   against the previous one (added / removed / changed refs, URL) and the
   diff is pushed to the local session manager, coalesced over a 30ms
   window, each with a revision number. With today's chat-completions
   transport the model itself receives a fresh snapshot at the start of
   each generation, not the diff stream — diffs drive local cancellation
   and replanning, they do not enter a running generation.
2. **Actions are programs, not clicks.** One model generation emits a macro
   (`fill → click → wait_for → extract → done`) as a stream of JSON actions.
   The broker executes action #1 while the model is still generating
   action #5 (**early execution**), synchronising by watching page state
   (in-page `MutationObserver`), never by sleeping.
3. **Verification is independent of the model.** `{"do":"done"}` is a claim,
   not proof. A caller-supplied spec (expected text / URL / extracted
   values) is checked against fresh page state by code the model does not
   control. A false `done` replans with the exact failures in context; a
   goal actually achieved is accepted even if the model forgets to say so.

Zero runtime dependencies. TypeScript on Node's built-in type-stripping and
WebSocket, talking raw CDP to Chromium.

## Architecture

```
            goal + verification spec
                      │
                      ▼
┌────────────────────────────────────────────────────────────┐
│ PLANNER SESSION (one per generation)                       │
│  demo planner (rule-based) or LLM adapter (SSE)            │
│  macro actions stream OUT, executed on arrival             │
└──────────────▲──────────────────────────┬──────────────────┘
     state diffs pushed IN locally        │ macro actions
     (coalesced; replan/cancel only —     ▼ (early execution)
      never into a running generation)
┌────────────────────────────────────────────────────────────┐
│ SESSION MANAGER                                            │
│  diff queue + coalescing · revisions · ref-invalidation    │
│  cancellation · priority interrupts · repetition guard     │
│  multi-round replanning · goal verification                │
└──────────────▲──────────────────────────┬──────────────────┘
               │                          ▼
┌────────────────────────────────────────────────────────────┐
│ BROKER / EXECUTOR                                          │
│  owns CDP · AX snapshot + stable refs · actionability      │
│  checks · real CDP Input events · consent gate             │
└──────────────▲──────────────────────────┬──────────────────┘
               │ CDP events               │ CDP Input/DOM/Page
               ▼                          ▼
┌────────────────────────────────────────────────────────────┐
│ CHROMIUM (headless shell, temp profile)                    │
└────────────────────────────────────────────────────────────┘
```

The planner interface only ever carries snapshots, diffs and verbs, and
the model itself sees snapshots and verbs (diffs stay local with the
chat transport) — never CDP, the raw DOM, or credentials
(**broker separation**).

Full design notes: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Features

- Raw-CDP broker: accessibility snapshot with stable refs and bounds,
  actionability checks (visible / enabled / has bounds), real input events
  via CDP `Input` (not JS `.click()`).
- Macro verbs: `goto`, `click`, `fill` (with value assertion), `press`,
  `scroll`, `wait_for` (event-driven, timeout-capped), `assert`, `extract`,
  `extract_text`, `screenshot`, `done`. Targets bind by ref or by late-bound
  semantic query (`{role, name_contains}`) for elements that appear later.
- Streaming planner interface (`Planner` / `PlannerSession`), asymmetric
  by design: actions stream out via async generator and execute early;
  diffs are pushed in locally (coalesced, revision-numbered) for
  ref-invalidation cancellation and replanning — with chat APIs they
  cannot enter a generation that is already running.
- OpenAI-compatible LLM adapter with incremental NDJSON action parsing from
  the SSE token stream — works with NVIDIA NIM, OpenAI, and compatible
  providers; or bring your own helper process that authenticates itself
  (`LLM_HELPER`) so no API key enters this process.
- Multi-round goal loop with replanning, repetition guard, ref-invalidation
  cancellation, and independent goal verification.
- Deterministic consent gate: clicks that look irreversible
  (pay / delete / send / …) are blocked unless `consent: true` is passed
  after user approval.
- Benchmark harness with local fixture pages and a labelled simulated
  screenshot-loop baseline. Tests never leave localhost.

## Quickstart

Requires Node ≥ 22 (developed on Node 24; uses built-in TypeScript
type-stripping and global WebSocket).

```bash
git clone https://github.com/WiseAmos/fast-browser-agent.git
cd fast-browser-agent
npm install                 # dev dependency only (@puppeteer/browsers)
npm run setup:browser       # one-time: download chrome-headless-shell into ./.browsers
npm run demo                # snapshot -> streaming planner -> macro -> diff
npm test                    # unit + session/streaming + mock-SSE LLM + live browser
npm run bench               # benchmark vs simulated screenshot-loop baseline
```

Browser binary resolution: `$CHROME_PATH` → `./.browsers/…/chrome-headless-shell`
→ system Chromium/Chrome paths → `chromium` on `PATH`. Set `CHROME_PATH` to
an existing Chromium to skip `setup:browser`. After setup, the demo, tests
and benchmark run offline against local fixtures.

Probe a real page (navigate + snapshot only, never submits forms):

```bash
npm run probe -- https://example.com
```

> Note: the bundled headless Chromium needs a working network route to
> reach real sites. In sandboxed environments without direct egress, real
> pages will fail to load until you route Chromium through a proxy.

## Use a real LLM (NVIDIA NIM / OpenAI-compatible)

The deterministic demo planner is the default. Set env vars to drive the
demo with a real streaming model. NVIDIA NIM exposes an OpenAI-compatible
`POST /chat/completions` with SSE streaming; get a key at
[build.nvidia.com](https://build.nvidia.com) (free tier available).

```bash
export LLM_BASE_URL="https://integrate.api.nvidia.com/v1"
export LLM_MODEL="qwen/qwen4-35b-a3b"   # live-tested default
export LLM_API_KEY="nvapi-..."          # your key; never commit it
npm run demo                            # optional task index: node src/demo.ts 3
```

OpenAI works the same way (`LLM_BASE_URL=https://api.openai.com/v1`, pick a
chat model). Any provider with OpenAI-compatible streaming chat completions
should work.

Alternatively, keep the key out of this process entirely: `LLM_HELPER` names
a command that reads a chat-completions JSON payload on stdin and writes
raw SSE to stdout, authenticating itself (for example a small wrapper
around your secret manager):

```bash
export LLM_HELPER="python3 /path/to/your/nim-helper.py chat-stream"
npm run demo
```

### What streaming means here (and what it doesn't)

"Streaming" in this project names two different mechanisms, and only one
of them reaches the model mid-generation. Chat-completions APIs (NVIDIA
NIM, OpenAI-compatible providers) are request/response with a streamed
reply: once a generation starts, no new input can enter it. So:

- **Actions stream out — real, model-facing.** Tokens arrive over SSE;
  each complete JSON action is parsed incrementally and executed
  immediately, while later actions are still generating (**early
  execution**). This is the direction that deletes the screenshot loop's
  per-step model latency.
- **Diffs are pushed in — local only, replan-only.** State diffs are
  pushed to the planner session as snapshots change (coalesced over 30ms,
  revision-numbered). They are used locally: a diff that removes a ref a
  pending action targets cancels the macro instead of running blind, and
  priority (interrupt-class) diffs flush immediately. But the diff
  content never enters a running generation — the LLM adapter queues
  pushed diffs and does not feed them to the model. If a generation ends
  without `done`, a step fails, or verification rejects a false `done`,
  `runGoal` starts a **new** generation from a fresh snapshot plus
  progress/failure history (1–2 generations per task in live tests).
  That replan round is a turn boundary, however fast it is.

| | Skydive-style full-duplex | This system today |
|---|---|---|
| Model input while generating | New page state enters the running generation and steers it | Impossible over chat completions; diffs wait for the next generation (replan) |
| Model output | Actions stream out, executed as they arrive | Same: SSE tokens → incremental JSON actions → early execution |
| Session shape | One persistent bidirectional session | `SessionManager` persists across rounds; a new `PlannerSession` + generation per round |
| Reaction to a page change mid-plan | Model adjusts in flight | Local code cancels on invalidated refs / assertion failure, then replans from a fresh snapshot |
| Transport | Realtime/Live-style socket (or internal equivalent) | HTTPS POST + SSE per generation (NIM / OpenAI-compatible) |

A Realtime/Live-style transport could close the inbound gap — diffs →
input events, tool calls → actions, one socket — but it is **not
implemented**, and even those APIs mostly interrupt-and-restart rather
than truly steer a running generation. The research and the design for
that transport (including why Gemini Live's audio-only output is a poor
fit and OpenAI's Responses mid-turn steering is the closest match) are in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#full-duplex-transports-research-and-design-not-implemented).

### Live LLM results

Measured 18 Dec 2026 against NVIDIA NIM, `qwen/qwen4-35b-a3b` with
thinking disabled, on the five local fixture tasks:

- All 5 tasks reached `done`; four finished in **1.6–2.7s** total
  (time-to-first-action 0.86–1.26s, dominated by model first-token
  latency; broker actions themselves took 5–68ms).
- The multi-step task took 13.2s after a `wait_for` timeout and replan,
  and ended in a false `done` before confirming. Goal verification was
  added after that run specifically to guard this failure mode; all five
  benchmark tasks now carry verification specs.
- Model notes from the same session: reasoning models must have thinking
  disabled (`chat_template_kwargs.enable_thinking=false`, already set by
  the adapter) or they burn seconds emitting `reasoning_content`;
  `nemotron-3.5-lightning` had faster first token (~0.53s) but looped the
  last action instead of emitting `done` (hence the repetition guard);
  two other free-tier models took 17–20s to first token and were unusable
  for speed. Latency varies by provider, model and tier — measure yours.

### v2 speed work (18 Dec 2026, measured before/after)

- **Broker:** profiled first (`npm run profile`). Mouse acks and per-step
  snapshots dominated. Pipelined Input events, bounds caching,
  DOMSnapshot for large pages, cache-first query resolution and zero-CDP
  extract cut click 14.5ms -> 4.2ms, extract 2.3ms -> 0.05ms, pooled
  action median 4.13ms -> 3.22ms, and bench macro total excluding the
  800ms-delay task 239ms -> ~107ms (**2.2x**). Fill (~6ms) and scroll
  (~13ms, frame-bound headless) remain above the 5ms target.
- **Site memory:** verified macros are cached per origin+path+goal with
  refs rebound to role+name queries, and replayed deterministically.
  Live NIM first runs of 2.3-2.5s repeated in **27-39ms at 0 model
  calls** (~65-90x); verification failure invalidates and falls back to
  the planner. Consent-gated and secret-field steps are never cached.
- **Prompt/model:** compact snapshot format cuts snapshot chars ~51% on
  fixtures (~44% on a synthetic 240-node page); TTFA did not measurably
  move on the free tier (queue variance dominates), but prompt-discipline
  fixes cut one task from 6 rounds/FAIL to 2 rounds/PASS. Twelve more
  NIM models probed; none beat qwen on speed+discipline. A generation
  timeout (10s) plus fallback model (`LLM_FALLBACK_MODEL`, default
  nemotron-3.5-bolt-e4b) now survives per-model endpoint stalls —
  observed live when qwen hung >45s while the fallback answered in 0.64s.
- **User Chrome session:** attach to your own running Chrome
  (`CHROME_CDP_URL`, loopback only) or launch with a persistent profile
  (`CHROME_PROFILE_DIR`), plus a signup flow with consent pause and
  verification-code/CAPTCHA handover. See
  [docs/REAL-WEB.md](docs/REAL-WEB.md) for setup, security and honest
  bot-detection/ToS limits. No stealth, fingerprint spoofing or CAPTCHA
  solving — legitimate user-session automation only.
- **Streaming claims audited:** outbound SSE + early execution is real;
  inbound diffs are local and replan-only with chat APIs. See "What
  streaming means here" above and the full-duplex research in
  [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Benchmark

Measured 18 Dec 2026 on the development machine. Macro mode = this system
with the deterministic planner, median of 3 runs. Baseline = screenshot per
step plus a **simulated** 1200ms vision-model latency per step (labelled
`sim`; screenshot capture and actions are real). Fixture pages are local,
so page-load time ≈ 0 — on the real web, page load dominates both modes.

| task | mode | ok | total ms | time-to-1st-action ms | actions | model calls | actions/sec |
|---|---|---|---|---|---|---|---|
| search+extract | macro | yes | 35 | 8 | 5 | 1 | 144.2 |
| search+extract | memory-repeat | yes | 21 | 7 | 4 | 0 | 187.9 |
| search+extract | baseline(sim) | yes | 5081 | 1315 | 8 | 4 | 1.6 |
| form-fill | macro | yes | 35 | 6 | 7 | 1 | 201.6 |
| form-fill | memory-repeat | yes | 62 | 12 | 6 | 0 | 96.8 |
| form-fill | baseline(sim) | yes | 7587 | 1266 | 12 | 6 | 1.6 |
| multi-step-flow | macro | yes | 19 | 5 | 6 | 1 | 312.8 |
| multi-step-flow | memory-repeat | yes | 20 | 5 | 5 | 0 | 244.2 |
| multi-step-flow | baseline(sim) | yes | 6273 | 1263 | 10 | 5 | 1.6 |
| dynamic-delay | macro | yes | 810 | 4 | 4 | 1 | 4.9 |
| dynamic-delay | memory-repeat | yes | 809 | 3 | 3 | 0 | 3.7 |
| dynamic-delay | baseline(sim) | yes | 3753 | 1255 | 6 | 3 | 1.6 |
| modal-dialog | macro | yes | 18 | 5 | 5 | 1 | 277.2 |
| modal-dialog | memory-repeat | yes | 47 | 6 | 4 | 0 | 85.1 |
| modal-dialog | baseline(sim) | yes | 5020 | 1260 | 8 | 4 | 1.6 |

**Totals: macro 917ms vs baseline(sim) 27714ms = 30.2× faster; model
calls 5 vs 22; success 5/5. Repeat tasks via site memory: 960ms total
(incl. the fixture's own 800ms delay), 0 model calls, success 5/5.** The dynamic-delay task is bounded by the
fixture's real 800ms content delay — the agent waits exactly as long as the
page does, like a human. Treat the ratio as an architecture comparison on
local fixtures, not a real-web claim: real page loads, bot checks and model
latency will compress it.

## Project structure

| File | Role |
|---|---|
| `src/cdp.ts` | Chromium launcher + zero-dependency raw CDP WebSocket client |
| `src/broker.ts` | Owns CDP; AX snapshot/refs, actionability, verbs, macro executor, consent gate |
| `src/diff.ts` | Snapshot diffing, diff merging/coalescing, formatting |
| `src/planner.ts` | `Planner`/`PlannerSession` interface (actions stream out; diffs pushed in, replan-only) + deterministic demo planner |
| `src/llm-planner.ts` | OpenAI-compatible adapter (NVIDIA NIM / OpenAI): SSE token stream → incremental NDJSON actions, executed early |
| `src/session.ts` | SessionManager: diff queue + coalescing, revisions, cancellation, interrupts, early execution, replanning + verification loop |
| `src/verify.ts` | Independent goal verification against fresh page state |
| `src/site-memory.ts` | Verified-macro cache: deterministic replay at 0 model calls, planner fallback on mismatch |
| `src/handover.ts` | Signup flow with consent pause + verification/CAPTCHA human handover; secrets never reach the model |
| `src/profile.ts` | Broker/CDP profiling harness (`npm run profile`) |
| `src/fixtures.ts` | Local test pages (search, form, flow, dynamic, modal, signup) |
| `src/tasks.ts` | Benchmark task specs with verification specs |
| `src/bench.ts` | Benchmark vs naive screenshot-per-step baseline |
| `src/demo.ts` | End-to-end demo printout |
| `src/probe.ts` | Navigate + snapshot a real URL (no form submission) |
| `test/` | Unit, session/streaming, mock-SSE LLM and live-browser integration tests |

## Safety

- **Broker separation:** the model gets refs and verbs only — no CDP, no
  raw DOM scripting, no credential access.
- **Consent gate:** irreversible-looking clicks are blocked in code, not by
  prompt, unless explicitly consented.
- **Goal verification:** `done` must be proven against page state when a
  spec is supplied.
- **Secrets:** API keys come from the environment or a self-authenticating
  helper; nothing secret is stored in the repo. Page content should be
  treated as untrusted data — see limitations.

This is a research MVP, not a hardened product. Do not point it at
accounts, payments or destructive actions without adding the hardening in
the roadmap.

## Limitations and roadmap

Current limitations, honestly:

- Live LLM testing so far is on local fixtures, not real websites. Real
  sites add page-load time, bot detection, CAPTCHAs and login walls; the
  bundled Chromium also needs a network egress route (see Quickstart).
- Goal verification needs a caller-supplied spec; goals with no checkable
  text/URL/extracted proof still rely on the model's `done`.
- Diffs are computed per snapshot and consumed locally (cancellation,
  replanning); continuous MutationObserver diff streaming between
  actions is not finished, and with chat APIs diffs cannot enter a
  running generation at all — inbound streaming to the model would need
  a Realtime/Live/steering transport (researched, not implemented).
- Single tab at a time; attach-to-user-Chrome and persistent-profile
  modes exist (docs/REAL-WEB.md) but warm pool, parallel tabs and
  speculation/prefetch do not yet.
- No routing tiers (API/search/fetch before opening a browser).
  Site-memory replay exists but binds by role+name first-match; changed
  or personalised pages fall back to the planner.
- Visual fallback is just a `screenshot` verb; no Set-of-Mark grounding for
  canvas/maps/broken-ARIA pages.
- Consent gate is a name-pattern check; no credential vault, approval UI,
  prompt-injection fencing or audit log yet.
- Snapshot caps at 400 nodes; iframe/shadow-DOM coverage is whatever
  `Accessibility.getFullAXTree` exposes.

Roadmap, in order:

1. Real-website tasks with verification specs; measure page-load-inclusive
   task time against a human baseline.
2. Pushed diff stream between actions (MutationObserver → broker →
   session manager), not just post-action diffs. This speeds up local
   cancellation; feeding diffs into the model mid-generation additionally
   needs a full-duplex/steering transport (see ARCHITECTURE.md).
3. Background-tab speculation/prefetch (site-memory replay is done).
4. Set-of-Mark visual fallback and parallel tabs.
5. Hardening: credential vault separation, approval UI, injection fencing,
   egress allowlist, hostile-page test suite.

## Contributing

Issues and pull requests are welcome. Please keep the zero-runtime-
dependency rule, run `npm test` before submitting, and include benchmark
numbers (with caveats) for any performance claim. New planner transports
(Realtime/Live APIs, other providers) should implement the
`PlannerSession` interface, extended as described in ARCHITECTURE.md
(tool-result reporting back to the model is the missing piece today).

## License

[MIT](LICENSE) © 2026 Amos Lim
