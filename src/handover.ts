// Human handover + account-creation flow.
//
// Principle: the agent does the typing, the USER does the deciding and
// the proving. Three pause points, all supplied by the caller (terminal
// prompt, UI card, test stub) — never by the model:
//
//   consent           — before the submit click that creates the account.
//                       Summary shows exactly what will be submitted
//                       (password shown only as "set, not shown").
//   verification_code — the code arrives out-of-band (email/SMS); the
//                       user reads it and hands it over. It is registered
//                       as a broker secret, typed via fillSecret(), and
//                       scrubbed from snapshots/diffs/results.
//   captcha / manual  — a human challenge, passkey, security key or
//                       similar: execution pauses, the user completes it
//                       in their own browser window, then we resume.
//                       We do NOT solve CAPTCHAs or spoof fingerprints.
//
// This is for creating the user's OWN account, once, with their explicit
// approval — not bulk/fake accounts. Some services' terms prohibit
// automated account creation outright (see docs/REAL-WEB.md); when in
// doubt the user creates the account by hand and the agent helps after.
import type { Broker } from "./broker.ts";
import { verifyGoal } from "./verify.ts";
import type { Snapshot, TargetQuery, VerificationResult } from "./types.ts";

export type HandoverKind = "consent" | "verification_code" | "captcha" | "manual";

export interface HandoverRequest {
  kind: HandoverKind;
  title: string;
  prompt: string;
  /** Consent only: exactly what is about to be submitted (no secrets). */
  summary?: string;
  url?: string;
}

export interface HandoverResponse {
  /** consent: true = proceed. Anything else = do not submit. */
  approved?: boolean;
  /** verification_code: the code the user received out-of-band. */
  code?: string;
  /** captcha/manual: true = user finished in the browser, resume. */
  done?: boolean;
}

export type HandoverHandler = (req: HandoverRequest) => Promise<HandoverResponse>;

// Strict patterns: "verification code" (expected step) must NOT match,
// while a human challenge must. Detection is a pause trigger, not proof
// a challenge exists — worst case we ask the user unnecessarily.
const CAPTCHA_RE =
  /captcha|i'?m not a robot|verify (that )?you('re| are) human|human verification|complete the (security |verification )?challenge|are you a robot|press and hold/i;
const MANUAL_RE =
  /two-factor|2-step verification|authenticator app|security key|use your passkey|passkey to (sign|verify|confirm)|approve (the )?(sign[- ]?in|login) on your|check your (phone|device) to (approve|confirm)/i;

export function detectHandoverNeed(
  snapshot: Snapshot | null, pageText = "",
): { kind: "captcha" | "manual"; reason: string } | null {
  const haystack = [
    pageText,
    ...(snapshot?.nodes.map((n) => n.name) ?? []),
  ].join("\n")
    // Invisible-reCAPTCHA legal badge is not a challenge to solve.
    .replace(/protected by (re)?captcha[^\n]*/gi, "");
  if (CAPTCHA_RE.test(haystack)) {
    return { kind: "captcha", reason: "page shows a human-verification challenge" };
  }
  if (MANUAL_RE.test(haystack)) {
    return { kind: "manual", reason: "page needs a device/authenticator step only the user can do" };
  }
  return null;
}

export interface SignupOptions {
  url: string;
  /** Non-secret field values, keyed by field name. Filled in insertion
   *  order; known keys (email/fullName/username) get default queries. */
  fields: Record<string, string | undefined>;
  fieldQueries?: Record<string, TargetQuery>;
  /** Name of the broker secret holding the password. Caller must have
   *  called broker.registerSecret(passwordSecret, <user's password>). */
  passwordSecret: string;
  passwordQuery?: TargetQuery;
  submitQuery?: TargetQuery;
  codeQuery?: TargetQuery;
  verifyQuery?: TargetQuery;
  /** Text that proves creation, checked independently (verifyGoal). */
  confirmationText?: string;
  handover: HandoverHandler;
  maxCodeAttempts?: number;
  timeoutMs?: number;
}

export interface FlowStep { label: string; ok: boolean; ms: number; detail?: string }
export interface FlowPause { kind: HandoverKind; ms: number }

export interface SignupResult {
  status: "created" | "declined" | "blocked" | "failed";
  /** Stage where the flow ended: form|consent|captcha|verification_code|confirmation */
  stage: string;
  steps: FlowStep[];
  pauses: FlowPause[];
  verification?: VerificationResult;
  totalMs: number;
  /** totalMs minus time spent waiting on the human. */
  automationMs: number;
  reason?: string;
}

const DEFAULT_FIELD_QUERIES: Record<string, TargetQuery> = {
  email: { role: "textbox", name_contains: "Email" },
  fullName: { role: "textbox", name_contains: "Full name" },
  name: { role: "textbox", name_contains: "Full name" },
  username: { role: "textbox", name_contains: "Username" },
};

export async function runSignupFlow(
  broker: Broker, opts: SignupOptions,
): Promise<SignupResult> {
  const t0 = performance.now();
  const steps: FlowStep[] = [];
  const pauses: FlowPause[] = [];
  const timeoutMs = opts.timeoutMs ?? 8000;
  const confirmationText = opts.confirmationText ?? "Account created";
  const maxCodeAttempts = opts.maxCodeAttempts ?? 3;

  const finish = (
    status: SignupResult["status"], stage: string,
    extra: Partial<SignupResult> = {},
  ): SignupResult => {
    const totalMs = performance.now() - t0;
    const pauseMs = pauses.reduce((a, p) => a + p.ms, 0);
    return {
      status, stage, steps, pauses, totalMs,
      automationMs: Math.max(0, totalMs - pauseMs),
      ...extra,
      reason: extra.reason ? broker.redact(extra.reason) : undefined,
    };
  };

  const step = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const s0 = performance.now();
    try {
      const out = await fn();
      steps.push({ label, ok: true, ms: performance.now() - s0 });
      return out;
    } catch (e: any) {
      steps.push({ label, ok: false, ms: performance.now() - s0,
                   detail: broker.redact(e.message ?? String(e)) });
      throw e;
    }
  };

  const pause = async (req: HandoverRequest): Promise<HandoverResponse> => {
    const p0 = performance.now();
    try {
      return await opts.handover({ ...req, url: broker.lastSnapshot?.url });
    } finally {
      pauses.push({ kind: req.kind, ms: performance.now() - p0 });
    }
  };

  const click = (query: TargetQuery, consent = false) =>
    broker.executeStep({ do: "click", query, consent }, {});

  const findNode = (query: TargetQuery) => {
    const want = (query.name_contains ?? query.name ?? "").toLowerCase();
    return broker.lastSnapshot?.nodes.find((n) =>
      (!query.role || n.role.toLowerCase() === query.role.toLowerCase()) &&
      (!want || n.name.toLowerCase().includes(want)));
  };

  const waitForChange = () => broker.waitFor([
    { text: confirmationText },
    { text: "verification code" },
    { text: "not a robot" },
    { text: "Incorrect" },
    { selector: 'input[autocomplete="one-time-code"]' },
  ], timeoutMs).catch(() => null);

  try {
    if (!broker.hasSecret(opts.passwordSecret)) {
      return finish("failed", "form", {
        reason: `password secret "${opts.passwordSecret}" not registered; ` +
          `caller must broker.registerSecret() it from the user's own input first`,
      });
    }

    await step("goto signup page", () => broker.goto(opts.url));

    // A challenge can be sitting on the form before we type anything.
    const earlyBlocker = detectHandoverNeed(broker.lastSnapshot, await broker.pageText());
    if (earlyBlocker) {
      const res = await pause({
        kind: earlyBlocker.kind,
        title: "Human step needed",
        prompt: `${earlyBlocker.reason}. Please complete it in the browser window, then confirm to continue.`,
      });
      if (!(res.done || res.approved)) {
        return finish("declined", earlyBlocker.kind,
          { reason: "user did not complete the human-verification step" });
      }
      await broker.snapshot();
    }

    for (const [key, value] of Object.entries(opts.fields)) {
      if (value === undefined || value === "") continue;
      const query = opts.fieldQueries?.[key] ?? DEFAULT_FIELD_QUERIES[key];
      if (!query) {
        return finish("failed", "form",
          { reason: `no field query for "${key}"; pass fieldQueries.${key}` });
      }
      await step(`fill ${key}`, () =>
        broker.executeStep({ do: "fill", query, text: value }, {}));
    }

    await step("fill password (secret)", () => broker.fillSecret(
      opts.passwordQuery ?? { role: "textbox", name_contains: "Password" },
      opts.passwordSecret));

    // ---- consent gate: nothing is submitted before this approval ----
    const host = safeHost(opts.url);
    const summaryLines = [
      `Create an account on ${host}?`,
      ...Object.entries(opts.fields)
        .filter(([, v]) => v)
        .map(([k, v]) => `  ${k}: ${v}`),
      `  password: set (not shown)`,
    ];
    const consent = await pause({
      kind: "consent",
      title: "Approve account creation",
      prompt: "Review and approve before anything is submitted.",
      summary: summaryLines.join("\n"),
    });
    if (consent.approved !== true) {
      return finish("declined", "consent", {
        reason: "user declined at the consent gate; form was filled but " +
          "NOT submitted (review or clear it in the browser window)",
      });
    }

    await step("submit signup form (approved)", () => click(
      opts.submitQuery ?? { role: "button", name_contains: "Sign up" },
      true, // consent gate passed above; broker regex also enforces this
    ));
    await waitForChange();

    // ---- post-submit state machine: challenge / code / confirmation ----
    let codeAttempts = 0;
    for (let iter = 0; iter < 12; iter++) {
      await broker.snapshot();
      const text = await broker.pageText();

      if (text.toLowerCase().includes(confirmationText.toLowerCase())) {
        const verification = verifyGoal(
          { text: confirmationText }, broker.lastSnapshot, {}, text);
        return verification.ok
          ? finish("created", "confirmation", { verification })
          : finish("failed", "confirmation", {
              verification,
              reason: `confirmation check failed: ${verification.failures.join("; ")}`,
            });
      }

      const blocker = detectHandoverNeed(broker.lastSnapshot, text);
      if (blocker) {
        const res = await pause({
          kind: blocker.kind,
          title: "Human step needed",
          prompt: `${blocker.reason}. Please complete it in the browser ` +
            `window, then confirm and the agent will continue.`,
        });
        if (!(res.done || res.approved)) {
          return finish("declined", blocker.kind, {
            reason: "user did not complete the human-verification step; " +
              "the account may exist in an unverified state",
          });
        }
        await broker.snapshot();
        // If the challenge has its own Continue/Verify button and no
        // code field yet, clicking it is part of the approved signup.
        const codeField = findNode(
          opts.codeQuery ?? { role: "textbox", name_contains: "Verification code" });
        const continueBtn = findNode({ role: "button", name_contains: "Continue" })
          ?? findNode({ role: "button", name_contains: "Verify" });
        if (!codeField && continueBtn) {
          await step("continue after human step", () =>
            click({ role: "button", name_contains: continueBtn.name }, true));
          await waitForChange();
        }
        continue;
      }

      const codeField = findNode(
        opts.codeQuery ?? { role: "textbox", name_contains: "Verification code" });
      if (codeField) {
        if (codeAttempts >= maxCodeAttempts) {
          return finish("failed", "verification_code", {
            reason: `verification code rejected ${codeAttempts} time(s); ` +
              `stopping instead of guessing (account may exist unverified)`,
          });
        }
        codeAttempts++;
        const rejected = /incorrect|invalid|expired/i.test(text);
        const res = await pause({
          kind: "verification_code",
          title: "Enter verification code",
          prompt: (rejected && codeAttempts > 1
            ? "The previous code was rejected. "
            : "") +
            `A verification code was sent to ${opts.fields.email ?? "you"}. ` +
            `Type it here; it goes straight into the page and is never ` +
            `shown to the model.`,
        });
        if (!res.code) {
          return finish("declined", "verification_code", {
            reason: "user did not supply a verification code; the account " +
              "may exist in an unverified state",
          });
        }
        // Code becomes a broker secret before it touches the page, so
        // snapshots/diffs/results scrub it from here on.
        broker.registerSecret("verification-code", res.code.trim());
        await step("fill verification code (secret)", () => broker.fillSecret(
          opts.codeQuery ?? { role: "textbox", name_contains: "Verification code" },
          "verification-code"));
        await step("submit verification code", () => click(
          opts.verifyQuery ?? { role: "button", name_contains: "Verify" }, true));
        await waitForChange();
        continue;
      }

      const alert = broker.lastSnapshot?.nodes.find(
        (n) => (n.role === "alert" || n.role === "status") && n.name);
      if (alert) {
        return finish("failed", "form", { reason: `site said: ${alert.name}` });
      }
      return finish("failed", "form", {
        reason: "unexpected page state after submit (no confirmation, " +
          "code field, challenge or error found); stopping for the user " +
          "to look at the browser window",
      });
    }
    return finish("failed", "form", { reason: "signup flow did not converge" });
  } catch (e: any) {
    return finish(e.blocked ? "blocked" : "failed", "form",
      { reason: e.message ?? String(e) });
  } finally {
    broker.clearSecret("verification-code");
  }
}

function safeHost(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

/**
 * Terminal handover handler for CLI use: prints the request, reads the
 * user's answer from stdin. The verification code is typed by the user
 * into their own terminal and passed only to fillSecret().
 */
export function readlineHandover(): HandoverHandler {
  return async (req) => {
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log(`\n[${req.kind}] ${req.title}`);
      if (req.summary) console.log(req.summary);
      console.log(req.prompt);
      if (req.kind === "consent") {
        const a = await rl.question("Approve? [y/N] ");
        return { approved: /^y(es)?$/i.test(a.trim()) };
      }
      if (req.kind === "verification_code") {
        const code = await rl.question("Verification code (blank to abort): ");
        return { code: code.trim() || undefined };
      }
      await rl.question("Press Enter when done in the browser (Ctrl+C to abort)… ");
      return { done: true };
    } finally {
      rl.close();
    }
  };
}
