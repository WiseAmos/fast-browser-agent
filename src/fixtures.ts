// Local fixture pages + static server. Tests/bench never leave localhost.
import { createServer, type Server } from "node:http";

const page = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

/** Code the /signup fixture accepts. Test-only; never rendered on-page. */
export const SIGNUP_TEST_CODE = "424242";

export const FIXTURES: Record<string, string> = {
  "/search": page("Search", `
    <h1>Fixture Search</h1>
    <label>Search <input type="search" aria-label="Search" id="q"></label>
    <button id="go">Search</button>
    <div id="out"></div>
    <script>
      const run = () => {
        const q = document.getElementById('q').value;
        document.getElementById('out').innerHTML =
          '<h2>Results for ' + q + '</h2><ul>' +
          '<li><a href="/item">Result Alpha — $129</a></li>' +
          '<li><a href="/item">Result Beta — $149</a></li></ul>';
      };
      document.getElementById('go').onclick = run;
      document.getElementById('q').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') run();
      });
    </script>`),

  "/form": page("Signup", `
    <h1>Create account</h1>
    <form id="f">
      <label>Name <input aria-label="Name" id="name"></label>
      <label>Email <input aria-label="Email" id="email" type="email"></label>
      <label>City <input aria-label="City" id="city"></label>
      <label><input type="checkbox" aria-label="Subscribe" id="sub"> Subscribe</label>
      <button type="submit">Create account</button>
    </form>
    <div id="out"></div>
    <script>
      document.getElementById('f').onsubmit = (e) => {
        e.preventDefault();
        document.getElementById('out').innerHTML =
          '<p role="status">Account created for ' +
          document.getElementById('name').value + '</p>';
      };
    </script>`),

  "/flow": page("Booking", `
    <h1>Book a slot</h1><div id="stage">
      <button id="plan">Choose Pro plan</button>
    </div>
    <script>
      const stage = document.getElementById('stage');
      document.getElementById('plan').onclick = () => {
        stage.innerHTML = '<label>Date <input aria-label="Date" id="date"></label>' +
          '<button id="next">Continue</button>';
        document.getElementById('next').onclick = () => {
          stage.innerHTML = '<p>Pro plan on ' + document.getElementById('date').value + '</p>' +
            '<button id="confirm">Confirm booking</button>';
          document.getElementById('confirm').onclick = () => {
            stage.innerHTML = '<p role="status">Booking confirmed</p>';
          };
        };
      };
    </script>`),

  "/dynamic": page("Dynamic", `
    <h1>Dynamic content</h1>
    <button id="load">Load report</button>
    <div id="out"></div>
    <script>
      document.getElementById('load').onclick = () => {
        document.getElementById('out').textContent = 'Loading...';
        setTimeout(() => {
          document.getElementById('out').innerHTML =
            '<h2>Quarterly revenue: $4.2M</h2>';
        }, 800);
      };
    </script>`),

  "/modal": page("Modal", `
    <h1>Settings</h1>
    <button id="open">Rename workspace</button>
    <div id="out"></div>
    <script>
      document.getElementById('open').onclick = () => {
        const d = document.createElement('div');
        d.setAttribute('role', 'dialog'); d.setAttribute('aria-label', 'Rename');
        d.innerHTML = '<label>New name <input aria-label="New name" id="nn"></label>' +
          '<button id="ok">Save name</button>';
        document.body.appendChild(d);
        document.getElementById('ok').onclick = () => {
          document.getElementById('out').innerHTML =
            '<p role="status">Workspace renamed to ' + document.getElementById('nn').value + '</p>';
          d.remove();
        };
      };
    </script>`),

  "/item": page("Item", `<h1>Result Alpha</h1><p>Price $129</p>`),

  // Account-creation flow for handover tests: form -> (optional human
  // challenge) -> email verification code -> confirmation. The code is a
  // fixed test value that is deliberately NOT shown on the page: in real
  // life it arrives out-of-band (email/SMS) and the user supplies it via
  // the handover API, so it must never enter a snapshot/diff/model
  // context. Tests hand SIGNUP_TEST_CODE to the flow the same way.
  "/signup": signupPage(false),
  "/signup-captcha": signupPage(true),
};

function signupPage(withChallenge: boolean): string {
  return page("Sign up", `
    <h1>Create your account</h1>
    <div id="stage">
      <form id="f">
        <label>Email <input aria-label="Email" id="email" type="email" autocomplete="email"></label>
        <label>Full name <input aria-label="Full name" id="fullname" autocomplete="name"></label>
        <label>Username <input aria-label="Username" id="username" autocomplete="username"></label>
        <label>Password <input aria-label="Password" id="password" type="password" autocomplete="new-password"></label>
        <button type="submit">Sign up</button>
      </form>
      <div id="err"></div>
    </div>
    <script>
      const stage = document.getElementById('stage');
      const val = (id) => document.getElementById(id).value.trim();
      const codeStep = (email, username) => {
        stage.innerHTML =
          '<h2>Check your email</h2>' +
          '<p>We sent a 6-digit verification code to ' + email + '.</p>' +
          '<label>Verification code <input aria-label="Verification code" id="code" ' +
          'inputmode="numeric" autocomplete="one-time-code"></label>' +
          '<button id="verify">Verify</button><div id="err"></div>';
        document.getElementById('verify').onclick = () => {
          if (val('code') === '${SIGNUP_TEST_CODE}') {
            stage.innerHTML = '<p role="status">Account created — welcome, @' +
              username + '</p><p>Your account is ready.</p>';
          } else {
            document.getElementById('err').innerHTML =
              '<p role="alert">Incorrect code, try again.</p>';
          }
        };
      };
      const challengeStep = (email, username) => {
        stage.innerHTML =
          '<h2>One more step</h2>' +
          '<p>Please complete the verification challenge.</p>' +
          '<label><input type="checkbox" aria-label="I\\'m not a robot" id="robot"> ' +
          'I\\'m not a robot</label>' +
          '<button id="continue">Continue</button><div id="err"></div>';
        document.getElementById('continue').onclick = () => {
          if (!document.getElementById('robot').checked) {
            document.getElementById('err').innerHTML =
              '<p role="alert">Please confirm you are not a robot.</p>';
            return;
          }
          codeStep(email, username);
        };
      };
      document.getElementById('f').onsubmit = (e) => {
        e.preventDefault();
        const email = val('email'), username = val('username');
        const err = (m) => {
          document.getElementById('err').innerHTML = '<p role="alert">' + m + '</p>';
        };
        if (!email.includes('@')) return err('Enter a valid email address.');
        if (!val('fullname')) return err('Enter your full name.');
        if (!username) return err('Choose a username.');
        if (document.getElementById('password').value.length < 8) {
          return err('Password must be at least 8 characters.');
        }
        ${withChallenge ? "challengeStep(email, username);" : "codeStep(email, username);"}
      };
    </script>`);
}

export function startFixtureServer(): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    const html = FIXTURES[req.url ?? "/"];
    res.writeHead(html ? 200 : 404, { "Content-Type": "text/html" });
    res.end(html ?? "not found");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as any;
      resolve({ server, base: `http://127.0.0.1:${addr.port}` });
    });
  });
}
