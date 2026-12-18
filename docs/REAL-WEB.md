# Real-web use: your Chrome session, persistent profiles, account creation

This project was built and tested against local fixtures. Taking it to the
real web changes three things: **network egress** (can the browser reach
the internet at all), **bot detection** (will the site serve a normal page
to this browser), and **trust** (whose accounts and credentials are in
play). This doc covers all three honestly, including what still cannot be
automated.

Scope and guardrails, up front:

- This is for the **user's own browser, own accounts, own identity**, with
  explicit approval before anything irreversible (account creation,
  purchases, sends).
- We do **not** build stealth/fingerprint spoofing, CAPTCHA solving, or
  fake/bulk account creation. When a site asks "are you human?", a human
  answers — in their own browser window (handover, below).
- Secrets (passwords, verification codes) are supplied by the user/caller
  and typed by the broker; they never enter snapshots, diffs, or model
  context.

## The three browser modes

| Mode | How | Browser | Profile | Use it for |
|---|---|---|---|---|
| **Attach** | `CHROME_CDP_URL=http://127.0.0.1:9222` | Chrome **you** launched and can see | Yours (dedicated dir, see below) | Real-web tasks, account creation, anything needing your session/network |
| **Persistent** | `CHROME_PROFILE_DIR=~/.fba-chrome-profile` | Launched by the agent | Kept across runs | Repeated tasks on sites you log into once |
| **Ephemeral** | (default) | Launched by the agent | Throwaway temp dir, deleted on close | Tests, fixtures, one-off public pages |

Precedence: explicit `Broker.open({ cdpUrl })` / `{ profileDir }` options
beat env vars; `CHROME_CDP_URL` beats `CHROME_PROFILE_DIR`.
`CHROME_HEADLESS=0` launches a visible window in persistent/ephemeral
mode (needed so a human can take over for CAPTCHA/verification).
`broker.mode` / `broker.profileDir` report what you got.

Attach mode opens **its own tab** in your Chrome and, on `close()`, closes
only that tab and disconnects. It never kills your browser or touches
your other tabs. Persistent mode shuts Chrome down gracefully so cookies
and storage flush to the profile; ephemeral mode deletes its temp profile.

### Attaching to your Chrome (recommended for real web)

Since **Chrome 136**, `--remote-debugging-port` is ignored when Chrome
uses its **default** data directory — Google made this change because
infostealers were abusing the debug port to extract cookies from users'
real profiles. A non-default `--user-data-dir` is now required, and that
profile has a different encryption key and starts signed out of
everything ([Chrome for Developers][remote-debugging-port]). So the
supported setup is a **dedicated agent profile**: launch it once, sign in
to the sites you want the agent to use *inside that window*, and reuse it.

```sh
# macOS
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome \
  --remote-debugging-port=9222 --user-data-dir="$HOME/.fba-chrome-profile"

# Windows (PowerShell)
& "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --remote-debugging-port=9222 --user-data-dir="$HOME\.fba-chrome-profile"

# Linux
google-chrome --remote-debugging-port=9222 \
  --user-data-dir="$HOME/.fba-chrome-profile"
```

(Per-OS command shapes follow Google's own agent configuration docs
([Chrome DevTools for agents][devtools-config]).) Then:

```sh
export CHROME_CDP_URL=http://127.0.0.1:9222
```

Verify with `curl http://127.0.0.1:9222/json/version` — attach resolves
that endpoint's `webSocketDebuggerUrl` (falling back to `/json/list`).

Notes and gotchas:

- If a Chrome with that profile is already running *without* the flag,
  launching again just opens a window in the existing process and no port
  appears. Quit that profile's Chrome first, or use a fresh profile dir.
- Chrome **144+** also offers an opt-in flow for debugging your *real*
  profile: enable remote debugging at `chrome://inspect/#remote-debugging`
  and approve each connection in a dialog
  ([Chrome for Developers][devtools-mcp-session],
  [auto-connect][devtools-auto-connect]). Google's own warning applies:
  an agent connected that way can access all data in that profile —
  open tabs, cookies, storage. The dedicated-profile route above is the
  safer default; it limits blast radius to accounts you chose to sign in
  there.
- A fresh dedicated profile has no history, extensions, or saved
  passwords. That is a feature for safety, and (see bot detection) a
  mild negative for looking like an established user. Signing in once and
  using it normally over time is the legitimate fix.

### CDP security — read this

The DevTools port is **unauthenticated full control** of that browser:
any process that can connect can read cookies, run JS in any tab, and
open `file://` URLs. There is no password, token, or TLS. Therefore:

- **Loopback only.** This codebase refuses non-loopback `CHROME_CDP_URL`
  values unless `CHROME_CDP_ALLOW_REMOTE=1` is set explicitly. Never add
  `--remote-debugging-address=0.0.0.0`, never port-forward 9222 to a LAN
  or the internet. For a remote machine, tunnel:
  `ssh -L 9222:localhost:9222 <host>` and attach to `127.0.0.1`.
- **Dedicated profile.** Don't attach a debug port to the profile holding
  your everyday logins (banking, primary email). The dedicated profile
  above exists precisely to bound this.
- **Avoid `--remote-allow-origins=*`.** It weakens the origin checks that
  stop random web pages from talking to your debug port (DNS-rebinding
  class attacks). Our client connects from Node without a browser Origin,
  so you don't need the flag at all.
- Close the dedicated Chrome when you're done; a listening debug port on
  a shared machine is an open door to that profile's sessions.

## Egress reality

- **This sandbox:** the standalone Chromium this project launches
  (`chrome-headless-shell` in `./.browsers`) has **no internet egress** —
  verified 18 Dec 2026: `--dump-dom https://example.com` returns empty,
  while shell tools reach the web through a proxy that Chromium doesn't
  use. Real-web runs therefore cannot happen from a locally launched
  browser here; fixtures on `127.0.0.1` are the test surface. (If egress
  is ever provisioned for Chromium, re-verify before trusting it.)
- **Your machine:** attach mode inherits your Chrome's normal network —
  your residential/mobile IP, your DNS, your VPN if you run one. That is
  both the point (sites see a normal user connection) and the
  responsibility (traffic is attributable to you; rate and behaviour
  should look like your own use, because they are).

## Bot detection, honestly

Large sites score visitors in layers — roughly: **IP type/reputation**
(residential vs datacenter ASN, abuse history), **connection/TLS
fingerprint**, **browser signals** (headless markers, automation flags,
canvas/WebGL/fonts/timezone consistency), and **behaviour** (rate, timing,
navigation patterns) — fused into a risk score that decides allow /
challenge / block ([Browserless][bot-detection],
[Murphy Proxies][why-proxies-blocked] — vendor guides, but the layer
model is standard). Account creation is among the most heavily scored
flows, because fake-account abuse is exactly what these systems exist to
stop.

What each mode looks like to that scoring:

- **Ephemeral headless in a datacenter/sandbox:** worst case. Datacenter
  IP, headless browser, brand-new profile with no history. Expect
  challenges or outright blocks on protected sites; fine for fixtures
  and unprotected public pages.
- **Persistent profile on your machine:** residential IP and a profile
  that accumulates real cookies/history over time. Headless launches
  still carry headless signals; `CHROME_HEADLESS=0` (visible window)
  removes that layer.
- **Attach to your Chrome:** the strongest legitimate position — real
  headed Chrome, your IP, a profile you actually use, human present for
  challenges. This is not "bypassing" detection; it is the agent acting
  inside a genuine user session with consent, which is the use case
  Google's own agent tooling now supports.

What attach mode does **not** do: it doesn't make automation invisible,
and we don't try. Input arrives via CDP at machine timing, navigation
patterns can look non-human, and sites may still challenge, rate-limit,
or flag the account — especially at signup, especially if many actions
happen quickly. If a site blocks or challenges, the correct responses
are: slow down, do it by hand, or use the site's official API if one
exists. Not: rotate IPs, spoof fingerprints, or solve CAPTCHAs
programmatically. Those are out of scope for this project by design.

## Account creation with handover

`src/handover.ts` implements the flow for creating **your own** account:

```ts
import { Broker } from "./src/broker.ts";
import { readlineHandover, runSignupFlow } from "./src/handover.ts";

const broker = await Broker.open();          // CHROME_CDP_URL attach
broker.registerSecret("password", userSuppliedPassword); // never to model
const result = await runSignupFlow(broker, {
  url: "https://example.com/signup",
  fields: { email, fullName, username },     // non-secret, caller-supplied
  passwordSecret: "password",
  handover: readlineHandover(),              // or your UI's handler
});
```

Pause points (the executor stops and waits; the model is not involved):

1. **Consent gate** — after filling, before the submit click. The user
   sees exactly what will be submitted (password shown only as
   "set (not shown)") and must approve. Decline = nothing submitted.
   Defence in depth: the broker's own consent regex also blocks
   "Sign up"/"Register"/"Checkout"-style clicks without `consent: true`.
2. **Verification code** — after submit, when a code field appears, the
   user supplies the code they received by email/SMS. It is registered
   as a broker secret *before* typing, filled via `fillSecret()`, and
   scrubbed from snapshots/diffs/results. (Chromium masks password
   fields in the accessibility tree itself, but a code in a plain text
   field would otherwise appear in snapshots in clear — hence scrubbing.
   Wrong code ⇒ re-pause, up to `maxCodeAttempts`, then stop rather
   than guess.)
3. **CAPTCHA / manual** — if a human challenge, passkey, security-key or
   authenticator step is detected (before or after submit), execution
   pauses while the user completes it in the browser window, then
   resumes. Detection is heuristic text matching; worst case it asks
   unnecessarily. We never solve challenges programmatically.

The result reports `status` (`created` only when the confirmation text
is independently verified via `verifyGoal`), the stage it ended at,
per-step timings, pause durations, and `automationMs` (total minus human
wait). Declining at the code/challenge stage warns that the account may
exist in an unverified state — that is a real possibility on real sites,
not a formality.

### Terms-of-service limits

Creating *your own* account with agent assistance is still **automated
account creation**, and some services prohibit it regardless of whose
account it is. Instagram's Terms of Use, for example, bar creating
accounts "in an automated way without our express permission", and Meta
may restrict accounts created or operated through automated means
(summaries: [Viralis][ig-automation-terms],
[USPosted][ig-automation-rules]; always check the service's current
official terms). Practical consequences:

- For services with such terms (most large social platforms), the safe
  route is: **you create the account by hand** in the dedicated profile,
  then the agent helps with ordinary tasks afterwards — or use the
  official API where one exists. Even post-signup automation can risk
  restriction on those platforms; that risk sits with the account.
- One account, your real identity details, normal pace. Bulk, fake,
  impersonation, or ban-evasion accounts are out of scope entirely.
- Sites that offer an official signup API / OAuth ("Sign in with…")
  should be used through that route instead of form automation.

## What still can't be automated (by design or in practice)

- **CAPTCHA solving** — human handover only.
- **Phone/SMS verification** beyond the user reading and supplying the
  code; no virtual numbers, no SIM farms.
- **Identity/KYC checks** (government ID, selfie/liveness, bank
  verification) — user does these personally, full stop.
- **Passkeys / security keys / authenticator approvals** — user performs
  them in the browser during a manual pause.
- **Payments and other irreversible actions** — consent gate at minimum;
  many should simply stay manual.
- **Sites that block the session anyway.** A challenge wall, a
  "suspicious activity" lock, or an account restriction can happen even
  in a genuine user session if behaviour looks automated. The remedy is
  manual completion or the official API, not evasion tooling.
- **Anything requiring egress from this sandbox's Chromium** (see
  above) — real-web work runs attached to a browser on a machine with
  normal network access.

## Troubleshooting attach

| Symptom | Likely cause | Fix |
|---|---|---|
| Connection refused on 9222 | Chrome not launched with the flag, or launched on the default profile (136+ ignores it), or that profile was already running without the flag | Quit that profile's Chrome; relaunch with `--remote-debugging-port=9222 --user-data-dir=<dedicated dir>` |
| `/json/version` works, attach still fails | Non-loopback URL refused by our guard, or wrong port | Use `http://127.0.0.1:<port>`; SSH-tunnel remote machines |
| Agent tab opens but site is signed out | Dedicated profile starts empty | Sign in once inside that Chrome window; it persists in the profile |
| Signup pauses for CAPTCHA every time | Site scoring the session (new profile, fast actions) | Complete it by hand via handover; slow down; consider manual signup |
| Form filled, submit blocked | Consent gate working as intended | Approve via the handover handler; planner clicks need `consent: true` |

[remote-debugging-port]: https://developer.chrome.com/blog/remote-debugging-port
[devtools-config]: https://developer.chrome.com/docs/devtools/agents/get-started/configuration
[devtools-mcp-session]: https://developer.chrome.com/blog/chrome-devtools-mcp-debug-your-browser-session?authuser=2
[devtools-auto-connect]: https://developer.chrome.com/docs/devtools/agents/use-cases/auto-connect
[bot-detection]: https://www.browserless.io/blog/bot-detection
[why-proxies-blocked]: https://murphyproxies.com/guides/why-proxies-get-blocked
[ig-automation-terms]: https://viralis.space/articles/is-social-media-automation-allowed
[ig-automation-rules]: https://usposted.com/blog/instagram-automation-rules/
