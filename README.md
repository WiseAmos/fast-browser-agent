# Fast Browser Agent

**Human-speed browser navigation for agents — delete the screenshot loop.**

Most browser agents work like this: screenshot → model thinks → one click →
new screenshot → repeat. Every step pays full model latency, and the model
spends its vision budget reading pixels of a page the browser already
understands structurally.

Fast Browser Agent replaces that loop with three ideas, inspired by
streaming computer-use systems (e.g. OpenAI's Skydive) and broker-style
browser stacks:

1. **Structured state, streamed as diffs.** The broker perceives the page
   through the accessibility tree — roles, names, states, bounds — pruned
   and tagged with stable refs (`e1`, `e2`, …). After the first snapshot it
   sends only diffs (added / removed / changed refs, URL), coalesced over a
   30ms window, each with a revision number.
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
│ PLANNER SESSION (streaming)                                │
│  demo planner (rule-based) or LLM adapter (SSE)            │
│  emits macro actions incrementally                         │
└──────────────▲──────────────────────────┬──────────────────┘
     state diffs (pushed, coalesced)      │ macro actions
                                          ▼ (executed on arrival)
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

The planner/model only ever sees snapshots, diffs and verbs — never CDP,
the raw DOM, or credentials (**broker separation**).

Full design notes: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Features

- Raw-CDP broker: accessibility snapshot with stable refs and bounds,
  actionability checks (visible / enabled / has bounds), real input events
  via CDP `Input` (not JS `.click()`).
- Macro verbs: `goto`, `click`, `fill` (with value assertion), `press`,
  `scroll`, `wait_for` (event-driven, timeout-capped), `assert`, `extract`,
  `extract_text`, `screenshot`, `done`. Targets bind by ref or by late-bound
  semantic query (`{role, name_contains}`) for elements that appear later.
- Streaming planner interface (`Planner` / `PlannerSession`): diffs pushed
  in, actions emitted via async generator, executed early.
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

### How streaming works here

Public LLM APIs are not full-duplex: input cannot enter a generation that
is already running. So this project streams in the two directions that are
available, and gets most of the benefit:

- **Out:** tokens stream over SSE; each complete JSON action is parsed and
  executed immediately, while later actions are still generating.
- **In:** state diffs are pushed to the planner session as pages change
  (coalesced, revision-numbered). If a generation ends without `done`, or
  a step fails, the session replans from a fresh snapshot with progress and
  failures in context — 1–2 generations per task in live tests.

A Realtime/Live-style API would map diffs → input events and tool calls →
actions on one socket: same `PlannerSession` interface, different
transport (not implemented).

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

## Benchmark

Measured 18 Dec 2026 on the development machine. Macro mode = this system
with the deterministic planner, median of 3 runs. Baseline = screenshot per
step plus a **simulated** 1200ms vision-model latency per step (labelled
`sim`; screenshot capture and actions are real). Fixture pages are local,
so page-load time ≈ 0 — on the real web, page load dominates both modes.

| task | mode | ok | total ms | time-to-1st-action ms | actions | model calls | actions/sec |
|---|---|---|---|---|---|---|---|
| search+extract | macro | yes | 47 | 13 | 5 | 1 | 105.9 |
| search+extract | baseline(sim) | yes | 5044 | 1266 | 8 | 4 | 1.6 |
| form-fill | macro | yes | 86 | 9 | 7 | 1 | 81.8 |
| form-fill | baseline(sim) | yes | 7640 | 1256 | 12 | 6 | 1.6 |
| multi-step-flow | macro | yes | 71 | 20 | 6 | 1 | 84.4 |
| multi-step-flow | baseline(sim) | yes | 6339 | 1260 | 10 | 5 | 1.6 |
| dynamic-delay | macro | yes | 819 | 12 | 4 | 1 | 4.9 |
| dynamic-delay | baseline(sim) | yes | 3770 | 1260 | 6 | 3 | 1.6 |
| modal-dialog | macro | yes | 50 | 12 | 5 | 1 | 99.9 |
| modal-dialog | baseline(sim) | yes | 5080 | 1254 | 8 | 4 | 1.6 |

**Totals: macro 1073ms vs baseline(sim) 27873ms = 26.0× faster; model
calls 5 vs 22; success 5/5.** The dynamic-delay task is bounded by the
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
| `src/planner.ts` | Streaming `Planner`/`PlannerSession` interface + deterministic demo planner |
| `src/llm-planner.ts` | OpenAI-compatible streaming adapter (NVIDIA NIM / OpenAI), incremental NDJSON action parsing from SSE |
| `src/session.ts` | SessionManager: diff queue + coalescing, revisions, cancellation, interrupts, early execution, replanning + verification loop |
| `src/verify.ts` | Independent goal verification against fresh page state |
| `src/fixtures.ts` | Local test pages (search, form, flow, dynamic, modal) |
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
- Diffs are computed per snapshot; continuous MutationObserver diff
  streaming between actions is not finished.
- Single tab, single browser, temp profile per launch — no warm pool,
  persistent login, parallel tabs or speculation/prefetch yet.
- No routing tiers (API/search/fetch before opening a browser), no
  site-memory macro cache (replay known flows with zero model calls).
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
   planner), not just post-action diffs.
3. Site memory (cache successful macros, replay deterministically, LLM only
   on mismatch) + background-tab speculation.
4. Set-of-Mark visual fallback and parallel tabs.
5. Hardening: credential vault separation, approval UI, injection fencing,
   egress allowlist, hostile-page test suite.

## Contributing

Issues and pull requests are welcome. Please keep the zero-runtime-
dependency rule, run `npm test` before submitting, and include benchmark
numbers (with caveats) for any performance claim. New planner transports
(Realtime/Live APIs, other providers) should implement the existing
`PlannerSession` interface.

## License

[MIT](LICENSE) © 2026 Amos Lim
