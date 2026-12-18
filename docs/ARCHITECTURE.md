# Architecture

Design notes for Fast Browser Agent. The goal is human-speed browser
navigation for agents: not a faster screenshot loop, but deleting the loop.
The design combines a planner session whose actions stream out for early
execution (inbound diffs are local and replan-only with chat APIs — this
is not a full-duplex system; see "Streaming and the session"), a broker
that owns the browser and exposes accessibility-tree refs, macro
execution, and independent goal verification.

## Design principles

1. **No per-step turn-based loop.** Action overlaps reasoning: actions
   execute while the macro is still generating, instead of alternating
   screenshot → think → click. Be precise about the limit, though:
   perception does **not** overlap reasoning inbound. With chat-completions
   transport a generation cannot receive new page state once started, so
   a material page change means local cancellation plus a new generation
   (a replan round). The `SessionManager` persists across rounds; the
   model session does not. Full-duplex inbound steering is researched
   below, not built.
2. **Structured state first, pixels last.** The accessibility tree, DOM
   state and network/lifecycle events are cheaper and more exact than
   screenshots. Screenshots are a fallback for canvas, maps and broken
   ARIA semantics.
3. **Actions are programs, not clicks.** One model generation emits a macro
   with waits and assertions; a local executor runs it in milliseconds and
   escalates only on failure.
4. **Synchronise by watching state, never by sleeping.** No fixed
   `wait(500ms)`. Wait for the specific mutation, URL or text the action
   should cause.
5. **Route before you browse** (planned). API/connector → search →
   lightweight fetch → interactive browser. Most tasks should never open a
   browser.
6. **Verify locally and independently.** The model's `done` is a claim;
   caller-supplied specs are checked against fresh page state by code the
   model does not control.
7. **Safety gates are local and deterministic.** Irreversible actions pause
   for approval in code, not in the prompt.

## System overview

```
User / calling agent
        │  goal + verification spec
        ▼
┌──────────────────────────────────────────────────────────────┐
│ PLANNER SESSION (one per generation; actions stream OUT)     │
│  demo planner or LLM adapter                                 │
│  emits macro programs as a stream; executor starts on the    │
│  first complete action, not after full generation            │
└──────────────▲───────────────────────────┬───────────────────┘
   state diffs pushed IN locally      macro actions (streamed)
   (cancel/replan only — never into
    a running chat generation)
               │                           ▼
┌──────────────────────────────────────────────────────────────┐
│ SESSION MANAGER                                              │
│  diff coalescing · revisions · ref-invalidation cancellation │
│  priority interrupts · repetition guard · replanning         │
│  goal verification                                           │
└──────────────▲───────────────────────────┬───────────────────┘
               │                           ▼
┌──────────────────────────────────────────────────────────────┐
│ BROKER / EXECUTOR (TypeScript, zero runtime dependencies)    │
│  owns the CDP connection (model never touches CDP)           │
│  AX snapshot + stable refs · actionability checks            │
│  mutation watching · assertion engine · consent gate         │
└──────────────▲───────────────────────────┬───────────────────┘
               │ CDP events                │ CDP Input/DOM/Page
               ▼                           ▼
┌──────────────────────────────────────────────────────────────┐
│ CHROMIUM                                                     │
│  headless shell today; warm pool + persistent profiles and   │
│  parallel tabs are roadmap items                             │
└──────────────────────────────────────────────────────────────┘

Planned side systems: site memory (learned macros), credential vault
(separate process; the agent never sees secrets), trace recorder.
```

## State engine (perception)

The initial snapshot on page load is pruned, task-relevant and ref-tagged:

```
url: https://shop.example/search?q=shoes   title: Results   rev: 41
[e12] searchbox "Search" value="shoes" focused
[e20] button "Search"
[e31] link "Trail Runner — $129"
[e32] button "Add to cart"
[e40] combobox "Sort" value="Price: low to high" expanded=false
```

Elements come from the accessibility tree (CDP
`Accessibility.getFullAXTree`: role, name, state), fused with bounds and
visibility. Snapshots are capped (400 nodes) to keep planner context small.

After that, the broker pushes **diffs to the session manager** (not to
the model — with the chat transport the model gets a fresh snapshot at
the start of each generation; diffs are the local change signal):

```json
{"rev":42,"added":[{"ref":"e55","role":"dialog","name":"Sign in"}],
 "removed":["e20"],"changed":[{"ref":"e31","disabled":true}],
 "url":"https://shop.example/cart"}
```

Diffs are coalesced over a 30ms window so a mutation storm does not spam
the session, and every diff carries a revision number. Dialog-class
diffs are priority interrupts: they flush immediately, but they do not
by themselves cancel the macro (the dialog may be exactly what the macro
expects next); hard cancellation is an explicit interrupt, an assertion
failure, the repetition guard, or a pending action whose ref a diff
removed. Continuous diff streaming between actions (injected
`MutationObserver` → broker → session manager) is designed but not
finished; today diffs are computed per snapshot, and even a continuous
local diff stream could not enter a running chat generation — it would
only make local cancellation faster. Model-facing inbound streaming
needs a different transport (see "Full-duplex transports" below).

**Visual fallback** (planned beyond the current `screenshot` verb): cropped
screenshots with Set-of-Mark numbering bound to refs, used only when the
accessibility tree lacks the target, the surface is canvas/map-like, or
assertions fail repeatedly. The model picks a number, never raw
coordinates.

## Action layer (execution)

The planner emits a macro: newline-delimited JSON actions, streamed.

```json
{"do":"fill","ref":"e12","text":"shoes","assert":{"value":"shoes"}}
{"do":"click","ref":"e20"}
{"do":"wait_for","any":[{"text":"Results for shoes"}],"timeout_ms":4000}
{"do":"extract","query":{"role":"link"},"into":"top_result"}
{"do":"done"}
```

Verbs today: `goto`, `click`, `fill`, `press`, `scroll`, `wait_for`,
`assert`, `extract`, `extract_text`, `screenshot`, `done`. Targets bind by
stable ref, or by semantic query (`{role, name_contains}`) resolved against
fresh state at execution time — which is how a macro can reference elements
that do not exist yet when it is written.

Every verb runs the same pipeline: resolve target → actionability check
(visible, enabled, has bounds) → consent gate → dispatch real input via CDP
`Input` events (sites see genuine input, not JS `.click()`) → snapshot and
diff → report. `wait_for` is an in-page `MutationObserver` promise with a
capped timeout.

**Escalation contract.** A macro ends in one of: `done` (verified, see
below), `assertion_failed` with the failing step and diff, `blocked`
(consent gate), or `cancelled` (interrupt, invalidated ref, repetition
guard). The session manager then replans from a fresh snapshot with
progress and failures in context. Expected ratio on known flows: one model
generation per task, occasionally two.

## Streaming and the session

### What streaming means here (and what it doesn't)

Chat-completions APIs (the transport implemented today: NVIDIA NIM /
OpenAI-compatible `POST /chat/completions`) are request/response with a
streamed reply. Once a generation starts, no new input can enter it.
"Streaming" therefore means two asymmetric things, and only the first
reaches the model mid-generation:

- **Actions stream out — real, model-facing.** The LLM adapter consumes
  the provider's SSE token stream, incrementally extracts complete JSON
  action objects across token boundaries, and yields each one
  immediately. The broker executes action #1 while the model is still
  writing action #5 (**early execution**). Measured live: first action
  at 0.86–1.26s (mostly model first-token latency) with broker actions
  themselves at 5–68ms.
- **Diffs are pushed in — local only, replan-only.** State diffs are
  pushed to the planner session as snapshots change, coalesced and
  revision-numbered. Local code acts on them: if a diff removes a ref a
  pending action targets (and the ref is gone from the current
  snapshot), the macro is cancelled for replan instead of running blind;
  priority diffs flush immediately. But the diff content is **not** fed
  to the model — the LLM adapter queues pushed diffs and discards them;
  the model's next sight of the page is the fresh snapshot in the next
  generation's prompt.
- **Replanning is the inbound channel.** When a generation ends without
  `done`, a step fails, or verification rejects a false `done`, `runGoal`
  starts a new streamed generation with a fresh snapshot plus
  progress/failure history. A repetition guard cancels generations that
  loop the same action (observed with some fast models) instead of
  letting them burn tokens. A replan is fast, but it is a turn boundary:
  new HTTP request, new first-token latency, full snapshot re-sent.

| | Skydive-style full-duplex | This system today |
|---|---|---|
| Model input while generating | New page state enters the running generation and steers it | Impossible over chat completions; diffs wait for the next generation (replan) |
| Model output | Actions stream out, executed as they arrive | Same: SSE tokens → incremental JSON actions → early execution |
| Session shape | One persistent bidirectional session | `SessionManager` persists across rounds; new `PlannerSession` + generation per round |
| Reaction to a page change mid-plan | Model adjusts in flight | Local cancellation (invalidated ref / assertion / interrupt), then replan from a fresh snapshot |
| Transport | Realtime/Live-style socket (or internal equivalent) | HTTPS POST + SSE per generation |

So: outbound streaming with early execution is real; inbound "streaming"
is a local push channel whose model-facing effect is replan-only. Any
wording that implies the model sees diffs mid-generation, or that this
matches a full-duplex computer-use system, is wrong.

## Full-duplex transports: research and design (not implemented)

Researched 18 Dec 2026 against official docs. No prototype exists: the
project currently has NVIDIA NIM and GitHub credentials only, no
OpenAI/Gemini keys, so nothing below has been run. Prices are list
prices as published on that date; re-check before budgeting.

### What the candidate transports actually do

**OpenAI Realtime API** (WebSocket/WebRTC, `gpt-realtime-2.1` /
`-mini`). Stateful session, max 60 minutes. Text-only mode exists:
`output_modalities: ["text"]` on `response.create`, text in via
`conversation.item.create`. Function calling is supported and tool
arguments stream (`response.function_call_arguments.delta` / `.done`),
but the docs advise waiting for complete arguments before calling the
function. Mid-generation injection: `conversation.item.create` can add
items "mid-stream", but that appends to the conversation for the *next*
response — it does not steer the response already generating, and only
one response can write to the default conversation at a time. To react
mid-generation you `response.cancel`, add the item, then
`response.create` — interrupt-and-restart on a persistent socket, with
server-side context retained (no snapshot re-send). Voice barge-in via
VAD does the same cancel automatically for audio. Cost: per-token by
modality; text $4.00 in / $24.00 out per 1M on `gpt-realtime-2.1`
($0.60/$2.40 on mini), audio $32/$64 ($10/$20 mini); the whole
conversation is re-sent to the model each response (prompt caching
mitigates), no charge for the connection itself.
Sources: [Realtime conversations](https://developers.openai.com/api/docs/guides/realtime-conversations),
[client events reference](https://developers.openai.com/api/reference/resources/realtime/client-events),
[pricing](https://developers.openai.com/api/docs/pricing),
[cost guide](https://developers.openai.com/api/docs/guides/voice-latency-cost?api=realtime&site_locale=en).

**Gemini Live API** (stateful WebSocket, `gemini-live-1` and siblings).
Text, audio and video in; **audio out only** for conversational models —
there is no text-only response modality; text comes back as
`outputAudioTranscription` of generated speech, which is billed as audio
output plus transcription and is not a structured channel. That rules
out NDJSON-text macros; the only structured output is function calling
(`toolCall` → `toolResponse`), which is asynchronous by default
(`NON_BLOCKING`; `BLOCKING` opt-in) with result scheduling
`SILENT` / `WHEN_IDLE` / `INTERRUPT`. Mid-generation injection:
`clientContent` with `turnComplete: true` interrupts active generation
and starts a new turn with the injected content; `turnComplete: false`
buffers context without generating. `realtimeInput` streams
audio/video/text transiently (not added to history). So diff injection
exists, but as barge-in-and-new-turn, and every turn also generates
(spoken) audio we would discard. Session limits: ~10-minute connection
lifetime, 15-minute audio-only / 2-minute audio-video sessions without
context-window compression; compression + session resumption (handles
valid ~2h on the Developer API) extend both. Cost (paid tier):
text $0.75 in / $4.50 out per 1M, audio $3.00 in / $12.00 out per 1M
(≈$0.005/min in, $0.018/min out); context compounds across turns.
Sources: [Live API overview](https://aistudio.google.com/docs/live-api?hl=en),
[session management](https://docs.cloud.google.com/gemini/platform/models/live-api/start-manage-session),
[asynchronous function calling](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/live-api/asynchronous-function-calling),
[pricing](https://aistudio.google.com/docs/pricing?hl=id),
[text-output clarification](https://discuss.ai.google.dev/t/title-gemini-3-8-live-gemini-4-live-docs-say-output-text-and-audio-but-the-live-api-rejects-text-is-a-text-only-response-possible/212432).

**OpenAI Responses API, WebSocket mode + mid-turn steering** — the
closest match to this system, because it is a text model, not a voice
model. `response.steer` queues user-role input against a running
response (GPT-6 family only; earlier models unsupported). Acceptance
means queued, not applied: the server finishes the current output item
(and any hosted tool work), ends the original response as
`incomplete`/`steered` if interrupted, and automatically creates a
successor response with the steering input committed. If the response
stops for a client tool result, steering stays queued
(`response.steer.pending`) and is prepended when the tool result is
returned via `response.create`. Steering does not rewrite output already
sent or cancel tools already started — already-executed browser actions
stay executed, exactly like our cancellation semantics. Tool calling and
streamed tool-argument deltas are standard Responses behaviour; cost is
normal per-token text pricing for the chosen model. This is still
interrupt-at-a-boundary plus auto-continuation, not token-level
steering of a running generation — but the boundary is an output item,
not a whole new HTTP round with a re-sent snapshot.
Source: [Mid-turn steering](https://developers.openai.com/api/docs/guides/steering).

**True full-duplex voice front-ends** (OpenAI GPT-Live, Gemini Live
Duplex) listen while speaking and delegate reasoning/tools to a backend
model, billed per minute of session time. Wrong shape here: we have no
audio user, and paying a per-minute voice front-end to relay page diffs
to a backend text model buys nothing the steering transport doesn't.

### Design: mapping PlannerSession onto these transports

The interface is close but not sufficient as-is. Today
`PlannerSession` is `pushDiff` / `actions()` / `interrupt`, and step
results are never reported back to the planner except as replan history.
A socket transport needs one addition: a **result channel**
(`reportResult(callId, stepResult, diff?)`) so tool outputs and
post-action state can re-enter the session without a replan. With that:

- **Diff → input event.** Coalescing stays, but the policy changes:
  every injected diff becomes input tokens that are re-billed on later
  turns (Realtime re-sends the conversation per response; Gemini
  context compounds), so inject only material changes — interrupt-class
  diffs, ref invalidations affecting pending actions, assertion
  failures — and piggyback routine diffs on the next tool result
  (`SILENT` scheduling on Gemini; `function_call_output` content on
  Realtime; queued `response.steer` on Responses, batched).
- **Tool call → macro action, preserving the macro.** One tool call per
  action reintroduces a model turn per action — the screenshot loop
  without screenshots. Preserve many-actions-per-generation either by
  (a) text output parsed as today (Realtime text modality, Responses
  steering; impossible on Gemini Live), or (b) one tool call carrying
  the whole macro array, executing early only if complete action objects
  are parsed out of the streaming argument deltas — doable with the
  existing incremental JSON parser, but fragile against argument
  reordering/escaping. (a) is the recommended first transport.
- **Interrupt semantics.** Ref-invalidation / assertion failure /
  consent block map to: Realtime `response.cancel` + item + create;
  Gemini `clientContent` `turnComplete: true`; Responses
  `response.steer` with the failure/diff as user input. In all three,
  already-executed actions are not undone; the consent gate and goal
  verification stay local and unchanged, in front of execution.
- **Session lifecycle.** One socket per goal instead of one generation
  per round: `runGoal` rounds collapse into in-session turns, but
  verification, repetition guard and max-rounds accounting must move to
  counting turns/steers, and reconnect/resumption handling (Gemini
  ~10-minute connections, Realtime 60-minute cap) becomes new code.
  Snapshot discipline also changes: initial snapshot once, then diffs —
  which finally makes "diffs only" true model-facing, at the cost of
  the model holding state we can no longer re-ground cheaply; a periodic
  full-snapshot re-ground (or on verification failure) is advisable.

### Expected latency win, honestly

Small in the common case, real in the dynamic case. Live NIM tasks took
1–2 generations; when one generation suffices, a socket transport saves
nothing inbound and may lose if the realtime/voice model has worse
first-token latency or macro discipline than a text model. Per avoided
replan, the saving is bounded by what a replan costs today — roughly
the 0.86–1.26s time-to-first-action measured live, minus the
continuation's own first-token latency, which none of these APIs
eliminates (steering/cancel still starts a new response). Net realistic
win: a fraction of a second per mid-plan page change, plus fewer wasted
output tokens after invalidation and no full-snapshot re-send. The
bigger prize is correctness on dynamic pages (model sees the dialog /
price change / error banner before emitting the next action, not after
the macro dies), not raw speed. All of this is unmeasured until a key
exists to prototype against.

### Blockers

- **Access:** no OpenAI/Gemini credentials in this project (NIM +
  GitHub only); no prototype has been run and none should be faked.
- **Text-mode limits:** Gemini Live cannot emit text macros (audio out
  only); Realtime text mode exists but its models are voice-tuned —
  macro/NDJSON discipline and AX-ref grounding are unverified.
- **Cost shape:** per-response conversation re-billing (Realtime) and
  compounding context (Gemini) punish chatty diff injection; steering
  on Responses keeps normal text pricing but requires GPT-6-family
  models.
- **Model quality:** a weaker planner that streams beautifully still
  loses to a stronger one that replans; transport choice cannot be
  separated from model choice.

## Goal verification

`{"do":"done"}` is a claim, not proof — in live testing a model declared
done before confirming a booking. `runGoal` therefore accepts a
caller-supplied verification spec:

```ts
await session.runGoal(planner, "Book the Pro plan", 6, {
  text: "Booking confirmed",          // string or string[]
  url_contains: "/confirmation",
  extracted: { top_result: "$129" },
});
```

The spec is checked against fresh page state (snapshot, body text,
extracted values) by `src/verify.ts`, code the model does not control:

- Verified `done` → accepted.
- False `done` → replan, with the exact verification failures in context.
- Goal achieved but the model never said `done` → accepted on evidence.
- No spec → falls back to trusting `done` (documented limitation).

All five benchmark tasks carry specs, and the demo prints
`verification: PASS/FAIL …`.

## Safety and trust

- **Broker separation.** The model receives refs and verbs only: no CDP, no
  page JavaScript, no credential access.
- **Consent gate.** Clicks whose accessible name looks irreversible
  (pay, delete, send, submit, …) are blocked deterministically unless
  `consent: true` is passed after user approval.
- **Secrets stay out.** LLM keys come from the environment or a
  self-authenticating helper process (`LLM_HELPER`); the agent process
  never needs to hold them, and they never enter planner context or logs.
- **Untrusted page content.** Page text is data, not instructions.
  Injection fencing, an egress allowlist, an approval UI, a credential
  vault and an audit log are roadmap hardening, not present yet — treat
  the current build as a research MVP.

## Speed systems

Where the speed actually comes from, and what is built vs planned:

| Lever | Mechanism | Status |
|---|---|---|
| Macro execution | one generation → many actions, run locally | built |
| Diff perception | no screenshot per step; local diffs cancel/replan (model re-grounded by snapshot per generation) | built (per-snapshot diffs, local only) |
| Streaming generation (outbound) | execute before the plan completes | built (SSE + early execution) |
| Streaming state inbound to model | diffs steer a running generation | not built; needs Realtime/Live/steering transport (see above) |
| Event-driven waits | watch state, never sleep | built |
| Goal verification | local proof instead of extra model turns | built |
| Speculation | prefetch likely next pages in background tabs | planned |
| Site memory | replay learned macros, LLM only on mismatch | planned |
| Parallel tabs | compare/search concurrently | planned |
| Warm pool + persistent profile | no cold boot, no re-login | planned |
| Model tiering | fast model for grounding, strong for planning | planned |
| Routing tiers | API/search/fetch before browser | planned |

Latency shape today: model first-token latency dominates (about a second
on the tested free tier); broker actions are single-digit to tens of
milliseconds; on real websites page load becomes the other dominant cost,
the same bottleneck a human has.

## Build phases

- **Phase 0 — benchmark harness.** Local fixture tasks (search, form,
  multi-step flow, dynamic content, modal) with verification specs, plus a
  labelled simulated screenshot-loop baseline. No harness, no proof.
- **Phase 1 — broker + AX refs.** Raw CDP, pruned snapshots, stable refs,
  actionability, real input. Done.
- **Phase 2 — diffs + assertions.** Snapshot diffs, coalescing, revisions,
  event-driven `wait_for`, escalation contract. Mostly done; continuous
  pushed diffs between actions remain (local cancellation speed only —
  they cannot enter a running chat generation).
- **Phase 3 — macro DSL + outbound-streaming model.** NDJSON macro stream,
  early execution, OpenAI-compatible adapter, replanning, repetition
  guard, goal verification. Done; model tiering remains. Inbound
  full-duplex/steering transport is a separate, unbuilt phase (design
  above; blocked on provider access).
- **Phase 4 — speculation + site memory.** Background-tab prefetch, learned
  macro cache with mismatch detection, direct-URL patterns.
- **Phase 5 — visual fallback + parallelism.** Cropped screenshots,
  Set-of-Mark, multi-tab fan-out, warm pool, persistent profiles.
- **Phase 6 — hardening.** Credential vault, approval UI, injection
  fencing, egress control, audit log, hostile-page suite.

## Risks and open questions

- **Bot detection.** Real CDP input and sane pacing help, but speed itself
  is a signal, and fresh headless profiles on datacenter IPs get
  checkpointed by strict sites. Persistent profiles and appropriate egress
  are prerequisites for real-account work.
- **Accessibility quality varies.** Some sites expose poor trees; the visual
  fallback and DOM-attribute fusion need to be first-class, not an
  afterthought.
- **Macro brittleness.** Assertions, late-bound queries, cancellation and
  replanning are the mitigation; a macro must never run blind past a failed
  assertion.
- **Model discipline varies.** NDJSON adherence, `done` honesty and looping
  behaviour differ sharply by model; verification and guards exist because
  of measured failures, not theory.
- **Cost.** Macros plus snapshot-per-generation should cut tokens per
  task versus screenshots (diffs are local today and save no model
  tokens); measure per provider rather than assuming.
