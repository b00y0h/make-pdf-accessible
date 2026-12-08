// The hosted sign-in page: identifier first. The address decides the way in: a verified
// campus domain goes to its identity provider, anything else signs in with a password.
// Plain HTML and a little script, so it works the same from the dashboard, the console and
// the API docs.

const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 26rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin-top: 1rem; font-weight: 600; }
  input { width: 100%; padding: .55rem; font-size: 1rem; box-sizing: border-box; }
  button { margin-top: 1.2rem; padding: .6rem 1.1rem; font-size: 1rem; cursor: pointer; }
  .hint { color: GrayText; font-size: .9rem; }
  [role=alert] { color: #b00020; margin-top: 1rem; }
  table { border-collapse: collapse; margin-top: 1rem; }
  td, th { border: 1px solid GrayText; padding: .3rem .6rem; text-align: left; }
`;

export function signInPage(opts: {
  local: boolean;
  trustedOrigins: string[];
}): string {
  const hint = opts.local
    ? `<p class="hint">Local accounts: demo@example.com / demo-password-1 (password),
       ada@stateu.test / campus-password-1 (State University, SAML),
       grace@northwind.test / campus-password-1 (Northwind College, OIDC).</p>`
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · Make PDF Accessible</title><style>${STYLE}</style></head>
<body><main>
<h1 id="title">Sign in</h1>
<p id="context" class="hint" hidden></p>
<form id="email-form" novalidate>
  <label for="email">Work e-mail</label>
  <input id="email" name="email" type="email" autocomplete="username" required>
  <button type="submit">Continue</button>
</form>
<form id="password-form" hidden novalidate>
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required>
  <button type="submit" id="sign-in-button">Sign in</button>
  <p><button type="button" id="sign-up">Create an account instead</button></p>
</form>
<form id="code-form" hidden novalidate>
  <label for="code">Code from your authenticator app</label>
  <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" required>
  <p class="hint">Lost your phone? Enter one of your backup codes instead.</p>
  <button type="submit">Verify</button>
</form>
<p id="status" role="status"></p>
<p id="error" role="alert"></p>
${hint}
</main>
<script>
const params = new URLSearchParams(location.search);
// Only go back to our own apps after sign-in; anything else goes to the account page.
const TRUSTED = ${JSON.stringify(opts.trustedOrigins).replace(/</g, '\\u003c')};
let callbackURL = new URL('/account', location.origin).toString();
try {
  const back = new URL(params.get('redirect') || '/account', location.origin);
  if (back.origin === location.origin || TRUSTED.includes(back.origin)) callbackURL = back.toString();
} catch (e) {}
const errorCallbackURL = new URL('/sign-in', location.origin).toString();
const $ = (id) => document.getElementById(id);
const say = (msg) => { $('error').textContent = msg || ''; };
if (params.get('error')) say(params.get('error_description') || params.get('error'));

// Arriving from a site that is connecting (?for=, ?mode=signup, ?email=): new people
// create an account first, and the address they gave the site is filled in.
const signUpFirst = params.get('mode') === 'signup';
if (params.get('for')) {
  $('context').textContent = 'to connect ' + params.get('for');
  $('context').hidden = false;
}
if (signUpFirst) {
  $('title').textContent = 'Create your account';
  $('password').autocomplete = 'new-password';
  $('sign-in-button').textContent = 'Create account';
  $('sign-up').textContent = 'I already have an account: sign in';
}

async function post(path, body) {
  const res = await fetch(path, { method: 'POST', credentials: 'include',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data.error && data.error.message) || data.message || 'Sign-in failed');
  return data;
}

$('email-form').addEventListener('submit', async (e) => {
  e.preventDefault(); say('');
  const email = $('email').value.trim();
  if (!email) return say('Enter your e-mail address.');
  try {
    const route = await post('/v1/sign-in/discover', { email });
    if (route.method === 'sso') {
      $('status').textContent = 'Taking you to ' + route.organization + '…';
      const res = await post('/api/auth/sign-in/sso', { providerId: route.providerId,
        callbackURL, errorCallbackURL, loginHint: email });
      location.href = res.url;
      return;
    }
    $('password-form').hidden = false;
    $('password').focus();
  } catch (err) { say(err.message); }
});

// After a password sign-in: the second step when two-step sign-in is on, then the account
// page first when it is required (owners, admins, billing) and not yet on.
async function afterPassword(result) {
  if (result && result.twoFactorRedirect) {
    $('password-form').hidden = true;
    $('code-form').hidden = false;
    $('code').focus();
    return;
  }
  await finish();
}
async function finish() {
  const res = await fetch('/v1/session', { credentials: 'include' });
  const session = res.ok ? await res.json() : null;
  if (session && session.mfa && session.mfa.required && !session.mfa.enabled) {
    location.href = '/account?enroll=1&redirect=' + encodeURIComponent(callbackURL);
    return;
  }
  location.href = callbackURL;
}
$('code-form').addEventListener('submit', async (e) => {
  e.preventDefault(); say('');
  const code = $('code').value.split(' ').join('').trim();
  try {
    // Six digits is the app's code; anything else is a backup code.
    await post(/^[0-9]{6}$/.test(code) ? '/api/auth/two-factor/verify-totp'
      : '/api/auth/two-factor/verify-backup-code', { code });
    await finish();
  } catch (err) { say(err.message); }
});

async function signUp() {
  say('');
  const email = $('email').value.trim();
  try {
    await post('/api/auth/sign-up/email', { email, password: $('password').value,
      name: email.split('@')[0], callbackURL });
    await finish();
  } catch (err) { say(err.message); }
}

$('password-form').addEventListener('submit', async (e) => {
  e.preventDefault(); say('');
  if (signUpFirst) return signUp();
  try {
    await afterPassword(await post('/api/auth/sign-in/email', { email: $('email').value.trim(),
      password: $('password').value, callbackURL }));
  } catch (err) { say(err.message); }
});

$('sign-up').addEventListener('click', async () => {
  if (!signUpFirst) return signUp();
  // Switch to signing in with an existing account.
  say('');
  await post('/api/auth/sign-in/email', { email: $('email').value.trim(),
    password: $('password').value, callbackURL })
    .then(afterPassword)
    .catch((err) => say(err.message));
});

if (params.get('email')) {
  $('email').value = params.get('email');
  $('email-form').requestSubmit();
}
</script></body></html>`;
}

export function accountPage(opts: { trustedOrigins?: string[] } = {}): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Your account · Make PDF Accessible</title><style>${STYLE}</style></head>
<body><main>
<h1>Your account</h1>
<div id="who" role="status">Loading…</div>
<section id="mfa" hidden aria-labelledby="mfa-title">
  <h2 id="mfa-title">Two-step sign-in</h2>
  <p id="mfa-state"></p>
  <form id="mfa-start" hidden novalidate>
    <label for="mfa-password">Your password</label>
    <input id="mfa-password" type="password" autocomplete="current-password" required>
    <button type="submit">Set up two-step sign-in</button>
  </form>
  <form id="mfa-verify" hidden novalidate>
    <p>Add this key to an authenticator app (1Password, Google Authenticator, Microsoft
    Authenticator and others), then enter the 6-digit code it shows.</p>
    <p>Key: <code id="mfa-secret"></code></p>
    <p class="hint">Or open this link on the phone with the app: <a id="mfa-uri" href="#">add to authenticator</a></p>
    <label for="mfa-code">6-digit code</label>
    <input id="mfa-code" inputmode="numeric" autocomplete="one-time-code" required>
    <button type="submit">Turn on</button>
  </form>
  <div id="mfa-backup" hidden>
    <p><strong>Save these backup codes</strong> somewhere safe, such as your password manager.
    Each works once if you lose your phone. They are not shown again.</p>
    <pre id="mfa-codes"></pre>
    <button id="mfa-done" type="button">I saved them</button>
  </div>
  <p id="mfa-error" role="alert"></p>
</section>
<button id="sign-out" type="button">Sign out</button>
</main>
<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const params = new URLSearchParams(location.search);
// Where to go once enrolled: this origin or one of our own apps, such as the dashboard.
const TRUSTED = ${JSON.stringify(opts.trustedOrigins ?? []).replace(/</g, '\\u003c')};
let next = null;
try {
  const r = new URL(params.get('redirect') || '/account', location.origin);
  if (params.get('redirect') && (r.origin === location.origin || TRUSTED.includes(r.origin))) next = r.toString();
} catch (e) {}
let backupCodes = [];

async function post(path, body) {
  const res = await fetch(path, { method: 'POST', credentials: 'include',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data.error && data.error.message) || data.message || 'That did not work');
  return data;
}
function showMfa(mfa) {
  $('mfa').hidden = false;
  if (mfa.enabled) {
    $('mfa-state').textContent = 'On. You enter a code from your authenticator app when you sign in with your password.';
    return;
  }
  $('mfa-state').textContent = mfa.required
    ? 'Required for your role. Set it up to keep managing your organization.'
    : 'Off. Turn it on to protect your account with a code from your phone.';
  $('mfa-start').hidden = false;
}

fetch('/v1/session', { credentials: 'include' }).then(async (res) => {
  if (res.status === 401) { location.href = '/sign-in?redirect=/account'; return; }
  const s = await res.json();
  $('who').innerHTML =
    '<p>Signed in as <strong>' + esc(s.user.email) + '</strong></p>' +
    '<table><caption>Your organizations</caption><tr><th scope="col">Organization</th><th scope="col">Role</th><th scope="col">Tenant id</th></tr>' +
    s.memberships.map((m) => '<tr><td>' + esc(m.name) + '</td><td>' + esc(m.role) + '</td><td><code>' + esc(m.tenantId) + '</code></td></tr>').join('') +
    '</table>';
  if (s.mfa) showMfa(s.mfa);
  if (params.get('enroll') && s.mfa && !s.mfa.enabled) $('mfa-password').focus();
});

$('mfa-start').addEventListener('submit', async (e) => {
  e.preventDefault(); $('mfa-error').textContent = '';
  try {
    const out = await post('/api/auth/two-factor/enable', { password: $('mfa-password').value });
    backupCodes = out.backupCodes || [];
    const uri = new URL(out.totpURI);
    $('mfa-secret').textContent = (uri.searchParams.get('secret') || '').replace(/(.{4})/g, '$1 ').trim();
    $('mfa-uri').href = out.totpURI;
    $('mfa-start').hidden = true;
    $('mfa-verify').hidden = false;
    $('mfa-code').focus();
  } catch (err) { $('mfa-error').textContent = err.message; }
});

$('mfa-verify').addEventListener('submit', async (e) => {
  e.preventDefault(); $('mfa-error').textContent = '';
  try {
    await post('/api/auth/two-factor/verify-totp', { code: $('mfa-code').value.split(' ').join('').trim() });
    $('mfa-verify').hidden = true;
    $('mfa-codes').textContent = backupCodes.join(String.fromCharCode(10));
    $('mfa-backup').hidden = false;
    $('mfa-state').textContent = 'On.';
    $('mfa-done').focus();
  } catch (err) { $('mfa-error').textContent = err.message; }
});

$('mfa-done').addEventListener('click', () => {
  $('mfa-backup').hidden = true;
  if (next) location.href = next;
});

$('sign-out').addEventListener('click', async () => {
  await fetch('/api/auth/sign-out', { method: 'POST', credentials: 'include',
    headers: { 'content-type': 'application/json' }, body: '{}' });
  location.href = '/sign-in';
});
</script></body></html>`;
}
