# Architecture

Design notes for Fast Browser Agent. The goal is human-speed browser
navigation for agents: not a faster screenshot loop, but deleting the loop.
The design combines a streaming planner session, a broker that owns the
browser and exposes accessibility-tree refs, macro execution, and
independent goal verification. Speculation and site-memory caching are
planned, not yet built.

## Design principles

1. **No turn-based loop.** Perception, reasoning and action overlap in one
   persistent session instead of alternating screenshot → think → click.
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
│ PLANNER SESSION (persistent, streaming)                      │
│  demo planner or LLM adapter                                 │
│  emits macro programs as a stream; executor starts on the    │
│  first complete action, not after full generation            │
└──────────────▲───────────────────────────┬───────────────────┘
        state diffs (pushed)          macro actions (streamed)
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

After that, the broker sends **diffs only**:

```json
{"rev":42,"added":[{"ref":"e55","role":"dialog","name":"Sign in"}],
 "removed":["e20"],"changed":[{"ref":"e31","disabled":true}],
 "url":"https://shop.example/cart"}
```

Diffs are coalesced over a 30ms window so a mutation storm does not spam
the planner, and every diff carries a revision number. Dialog diffs are
priority interrupts and flush immediately. Continuous diff streaming
between actions (injected `MutationObserver` → broker → planner) is
designed but not finished; today diffs are computed per snapshot.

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

Public LLM APIs are not full-duplex: new input cannot enter a generation
already running. The session therefore streams in both available
directions:

- **Actions out:** the LLM adapter consumes the provider's SSE token
  stream, incrementally extracts complete JSON action objects across token
  boundaries, and yields each one immediately. The broker executes action
  #1 while the model is still writing action #5. Measured live: first
  action at 0.86–1.26s (mostly model first-token latency) with broker
  actions themselves at 5–68ms.
- **Diffs in:** state diffs are pushed to the planner session as they
  happen, coalesced and revision-numbered. If a diff removes a ref a
  pending action targets (and the ref is gone from the current snapshot),
  the macro is cancelled for replan instead of running blind.
- **Replanning:** when a generation ends without `done`, or a step fails,
  `runGoal` starts a new streamed generation with a fresh snapshot plus
  history. A repetition guard cancels generations that loop the same action
  (observed with some fast models) instead of letting them burn tokens.

A Realtime/Live-style API would map diffs to input events and tool calls to
actions on a single socket. The `PlannerSession` interface is shaped for
that; only the transport would change.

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
| Diff perception | no re-snapshot/screenshot per step | built (per-snapshot diffs) |
| Streaming generation | execute before the plan completes | built |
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
  pushed diffs between actions remain.
- **Phase 3 — macro DSL + streaming model.** NDJSON macro stream, early
  execution, OpenAI-compatible adapter, replanning, repetition guard, goal
  verification. Done; model tiering remains.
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
- **Cost.** Diffs plus macros should cut tokens per task versus
  screenshots; measure per provider rather than assuming.
