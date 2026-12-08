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

async function signUp() {
  say('');
  const email = $('email').value.trim();
  try {
    await post('/api/auth/sign-up/email', { email, password: $('password').value,
      name: email.split('@')[0], callbackURL });
    location.href = callbackURL;
  } catch (err) { say(err.message); }
}

$('password-form').addEventListener('submit', async (e) => {
  e.preventDefault(); say('');
  if (signUpFirst) return signUp();
  try {
    await post('/api/auth/sign-in/email', { email: $('email').value.trim(),
      password: $('password').value, callbackURL });
    location.href = callbackURL;
  } catch (err) { say(err.message); }
});

$('sign-up').addEventListener('click', async () => {
  if (!signUpFirst) return signUp();
  // Switch to signing in with an existing account.
  say('');
  await post('/api/auth/sign-in/email', { email: $('email').value.trim(),
    password: $('password').value, callbackURL })
    .then(() => { location.href = callbackURL; })
    .catch((err) => say(err.message));
});

if (params.get('email')) {
  $('email').value = params.get('email');
  $('email-form').requestSubmit();
}
</script></body></html>`;
}

export function accountPage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Your account · Make PDF Accessible</title><style>${STYLE}</style></head>
<body><main>
<h1>Your account</h1>
<div id="who" role="status">Loading…</div>
<button id="sign-out" type="button">Sign out</button>
</main>
<script>
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
fetch('/v1/session', { credentials: 'include' }).then(async (res) => {
  if (res.status === 401) { location.href = '/sign-in?redirect=/account'; return; }
  const s = await res.json();
  document.getElementById('who').innerHTML =
    '<p>Signed in as <strong>' + esc(s.user.email) + '</strong></p>' +
    '<table><caption>Your organizations</caption><tr><th scope="col">Organization</th><th scope="col">Role</th><th scope="col">Tenant id</th></tr>' +
    s.memberships.map((m) => '<tr><td>' + esc(m.name) + '</td><td>' + esc(m.role) + '</td><td><code>' + esc(m.tenantId) + '</code></td></tr>').join('') +
    '</table>';
});
document.getElementById('sign-out').addEventListener('click', async () => {
  await fetch('/api/auth/sign-out', { method: 'POST', credentials: 'include',
    headers: { 'content-type': 'application/json' }, body: '{}' });
  location.href = '/sign-in';
});
</script></body></html>`;
}
