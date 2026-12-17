// The hosted sign-in page: identifier first. The address decides the way in: a verified
// campus domain goes to its identity provider, anything else signs in with a password or
// with a link sent by e-mail (emaillink.ts). `?link=1` puts the e-mailed link first: the
// page a prospect opens to see the crawl we ran for them (`&email=` fills in the address,
// without sending anything until they press the button).
// Plain HTML and a little script, so it works the same from the dashboard, the console and
// the API docs.

import { renderSVG } from 'uqr';
import { readJson } from './http.ts';
import { STYLE, topBar } from './theme.ts';

/** POST /account {totpURI}: the QR code for an authenticator app, as SVG. */
export async function totpQrResponse(request: Request): Promise<Response> {
  const body = await readJson(request).catch(
    () => ({}) as Record<string, unknown>
  );
  const uri = body.totpURI;
  if (
    typeof uri !== 'string' ||
    uri.length > 512 ||
    !uri.startsWith('otpauth://totp/')
  ) {
    return new Response('send {"totpURI": "otpauth://totp/..."}', {
      status: 400,
    });
  }
  return new Response(renderSVG(uri, { border: 1 }), {
    headers: {
      'content-type': 'image/svg+xml',
      'cache-control': 'no-store',
    },
  });
}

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
<body>
${topBar()}
<main class="narrow"><div class="card">
<h1 id="title">Sign in</h1>
<p id="context" class="hint" hidden></p>
<form id="email-form" novalidate>
  <label for="email">Work e-mail</label>
  <input id="email" name="email" type="email" autocomplete="username" required>
  <button type="submit" id="continue">Continue</button>
</form>
<form id="password-form" hidden novalidate>
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required>
  <button type="submit" id="sign-in-button">Sign in</button>
  <p><button type="button" class="link" id="sign-up">Create an account instead</button></p>
  <p><button type="button" class="link" id="email-link">E-mail me a sign-in link instead</button></p>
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
</div></main>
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
// A sign-in link that failed comes back here with ?error= (BetterAuth's codes).
const LINK_ERRORS = {
  INVALID_TOKEN: 'That sign-in link was used already or has expired. Ask for a new one below.',
  new_user_signup_disabled: 'There is no account for that address yet.',
};
if (params.get('error')) say(LINK_ERRORS[params.get('error')] || params.get('error_description') || params.get('error'));

// ?link=1: sign in with a link sent by e-mail, no password (a prospect seeing their crawl).
const linkFirst = params.get('link') === '1';
const linkErrorURL = new URL('/sign-in?link=1&redirect=' + encodeURIComponent(callbackURL), location.origin).toString();
if (linkFirst) {
  $('title').textContent = 'Sign in to see your results';
  $('context').textContent = 'Enter your work e-mail and we will send you a link to sign in. No password needed.';
  $('context').hidden = false;
  $('continue').textContent = 'E-mail me a sign-in link';
}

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

async function sendLink() {
  say('');
  const email = $('email').value.trim();
  if (!email) return say('Enter your e-mail address.');
  try {
    await post('/api/auth/sign-in/magic-link', { email, callbackURL,
      newUserCallbackURL: callbackURL, errorCallbackURL: linkErrorURL });
    $('email-form').hidden = true;
    $('password-form').hidden = true;
    $('status').textContent = 'Check your e-mail. If ' + email + ' can sign in with a link, we have sent one. It works once, for 15 minutes.';
  } catch (err) { say(err.message); }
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
    if (linkFirst) return sendLink();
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

$('email-link').addEventListener('click', sendLink);

if (params.get('email')) {
  $('email').value = params.get('email');
  // With ?link=1 nothing is sent until the person presses the button: mail scanners open
  // the links in our e-mails, and some run their scripts.
  if (linkFirst) $('continue').focus();
  else $('email-form').requestSubmit();
}
</script></body></html>`;
}

export function accountPage(opts: { trustedOrigins?: string[] } = {}): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Your account · Make PDF Accessible</title><style>${STYLE}</style></head>
<body>
${topBar('<button id="sign-out" class="secondary" type="button" style="margin:0">Sign out</button>')}
<main>
<h1>Your account</h1>
<p id="loading" role="status">Loading…</p>

<section class="card" id="profile" hidden aria-labelledby="profile-title">
  <header><h2 id="profile-title">Profile</h2></header>
  <p>Signed in as <strong id="email"></strong></p>
  <table id="orgs"><caption>Your organizations</caption>
    <thead><tr><th scope="col">Organization</th><th scope="col">Role</th><th scope="col">Plan</th></tr></thead>
    <tbody></tbody></table>
  <p id="no-orgs" class="muted" hidden>You are not in an organization yet.</p>
</section>

<section class="card" id="mfa" hidden aria-labelledby="mfa-title">
  <header><h2 id="mfa-title">Two-step sign-in</h2><span id="mfa-badge" class="badge">Off</span></header>
  <p id="mfa-state"></p>

  <div id="mfa-off" hidden>
    <ol class="steps">
      <li id="step-password"><strong>Confirm it's you.</strong>
        <form id="mfa-start" novalidate>
          <label for="mfa-password">Your password</label>
          <input id="mfa-password" type="password" autocomplete="current-password" required>
          <button type="submit">Continue</button>
        </form>
      </li>
      <li id="step-scan" aria-disabled="true"><strong>Add your account to an authenticator app.</strong>
        <div id="scan" hidden>
          <p>Scan this code with 1Password, Google Authenticator, Microsoft Authenticator or a
          similar app.</p>
          <div class="qr" id="qr" role="img" aria-label="QR code for your authenticator app"></div>
          <p class="hint">Can't scan it? Enter this key in the app instead:<br>
          <code id="mfa-secret"></code> <button type="button" class="link" id="copy-secret">Copy</button></p>
        </div>
      </li>
      <li id="step-code" aria-disabled="true"><strong>Enter the 6-digit code the app shows.</strong>
        <form id="mfa-verify" hidden novalidate>
          <label for="mfa-code">6-digit code</label>
          <input id="mfa-code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" required>
          <button type="submit">Turn on two-step sign-in</button>
        </form>
      </li>
    </ol>
  </div>

  <div id="mfa-backup" hidden>
    <p><strong>Save your backup codes.</strong> Each one signs you in once if you lose your
    phone. Keep them in your password manager. They are not shown again.</p>
    <ul class="codes" id="mfa-codes"></ul>
    <div class="row">
      <button type="button" class="secondary" id="copy-codes">Copy codes</button>
      <button type="button" class="secondary" id="download-codes">Download</button>
      <button type="button" id="mfa-done">I've saved them</button>
    </div>
  </div>

  <div id="mfa-on" hidden>
    <form id="mfa-manage" novalidate>
      <label for="manage-password">Your password, to make changes</label>
      <input id="manage-password" type="password" autocomplete="current-password" required>
      <div class="row">
        <button type="submit" class="secondary" data-action="codes">New backup codes</button>
        <button type="submit" class="danger" data-action="disable" id="disable-mfa">Turn off</button>
      </div>
    </form>
  </div>
  <p id="mfa-error" role="alert" aria-live="assertive"></p>
</section>

<section class="card" id="password" hidden aria-labelledby="password-title">
  <header><h2 id="password-title">Password</h2></header>
  <form id="password-form" novalidate>
    <label for="current-password">Current password</label>
    <input id="current-password" type="password" autocomplete="current-password" required>
    <label for="new-password">New password</label>
    <input id="new-password" type="password" autocomplete="new-password" minlength="10" required aria-describedby="new-password-hint">
    <p class="hint" id="new-password-hint">At least 10 characters. Changing it signs out your other devices.</p>
    <button type="submit">Change password</button>
  </form>
  <p id="password-status" role="status"></p>
  <p id="password-error" role="alert" aria-live="assertive"></p>
</section>

<section class="card" id="sessions" hidden aria-labelledby="sessions-title">
  <header><h2 id="sessions-title">Where you're signed in</h2></header>
  <table id="session-list"><thead><tr><th scope="col">Device</th><th scope="col">Last active</th></tr></thead><tbody></tbody></table>
  <button type="button" class="secondary" id="revoke-others">Sign out everywhere else</button>
  <p id="sessions-status" role="status"></p>
</section>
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
let mfaState = null;
let backupCodes = [];

async function call(method, path, body) {
  const res = await fetch(path, { method, credentials: 'include',
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data.error && data.error.message) || data.message || 'That did not work. Try again.');
  return data;
}
const post = (path, body) => call('POST', path, body || {});
const fail = (id) => (err) => { $(id).textContent = err.message; };

function step(id, active) { $(id).setAttribute('aria-disabled', active ? 'false' : 'true'); }

function showMfa(mfa) {
  mfaState = mfa;
  $('mfa').hidden = false;
  $('mfa-badge').textContent = mfa.enabled ? 'On' : (mfa.required ? 'Required' : 'Off');
  $('mfa-badge').classList.toggle('on', mfa.enabled);
  $('mfa-off').hidden = mfa.enabled;
  $('mfa-on').hidden = !mfa.enabled;
  $('disable-mfa').hidden = Boolean(mfa.required);
  $('mfa-state').textContent = mfa.enabled
    ? 'When you sign in with your password, you also enter a code from your authenticator app.'
      + (mfa.required ? ' Your role requires it, so it stays on.' : '')
    : mfa.required
      ? 'Your role requires it. Set it up to keep managing your organization; it takes about a minute.'
      : 'Protect your account with a code from your phone as well as your password.';
}

function showBackup(codes) {
  backupCodes = codes || [];
  $('mfa-codes').innerHTML = backupCodes.map((c) => '<li>' + esc(c) + '</li>').join('');
  $('mfa-backup').hidden = false;
  $('mfa-done').focus();
}

function device(ua) {
  ua = ua || '';
  const browser = /Edg\\//.test(ua) ? 'Edge' : /Firefox\\//.test(ua) ? 'Firefox' : /Chrome\\//.test(ua) ? 'Chrome' : /Safari\\//.test(ua) ? 'Safari' : 'Browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? browser + ' on ' + os : browser;
}

async function loadSessions() {
  try {
    const [list, current] = await Promise.all([
      call('GET', '/api/auth/list-sessions'),
      call('GET', '/api/auth/get-session').catch(() => null),
    ]);
    const currentToken = current && current.session && current.session.token;
    $('session-list').tBodies[0].innerHTML = list
      .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
      .map((s) => '<tr><td>' + esc(device(s.userAgent)) + (s.token === currentToken ? ' <span class="badge on">This device</span>' : '')
        + '</td><td>' + esc(new Date(s.updatedAt).toLocaleString()) + '</td></tr>').join('');
    $('revoke-others').hidden = list.length < 2;
    $('sessions').hidden = false;
  } catch (e) { /* the rest of the page still works */ }
}

fetch('/v1/session', { credentials: 'include' }).then(async (res) => {
  if (res.status === 401) { location.href = '/sign-in?redirect=/account'; return; }
  const s = await res.json();
  $('loading').hidden = true;
  $('email').textContent = s.user.email;
  $('orgs').tBodies[0].innerHTML = s.memberships.map((m) =>
    '<tr><td>' + esc(m.name) + '</td><td>' + esc(m.role) + '</td><td>' + esc(m.plan || '') + '</td></tr>').join('');
  $('orgs').hidden = s.memberships.length === 0;
  $('no-orgs').hidden = s.memberships.length > 0;
  $('profile').hidden = false;
  if (s.mfa && s.mfa.password !== false) {
    showMfa(s.mfa);
    $('password').hidden = false;
  }
  loadSessions();
  if (params.get('enroll') && s.mfa && !s.mfa.enabled) $('mfa-password').focus();
}).catch(() => { $('loading').textContent = 'Could not load your account. Reload the page to try again.'; });

$('mfa-start').addEventListener('submit', async (e) => {
  e.preventDefault(); $('mfa-error').textContent = '';
  try {
    const out = await post('/api/auth/two-factor/enable', { password: $('mfa-password').value });
    backupCodes = out.backupCodes || [];
    const uri = new URL(out.totpURI);
    $('mfa-secret').textContent = (uri.searchParams.get('secret') || '').replace(/(.{4})/g, '$1 ').trim();
    const qr = await fetch('/account', { method: 'POST', credentials: 'include',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ totpURI: out.totpURI }) });
    if (qr.ok) $('qr').innerHTML = await qr.text(); else $('qr').hidden = true;
    $('mfa-start').hidden = true;
    step('step-password', false); step('step-scan', true); step('step-code', true);
    $('scan').hidden = false;
    $('mfa-verify').hidden = false;
    $('mfa-code').focus();
  } catch (err) { fail('mfa-error')(err); }
});

$('copy-secret').addEventListener('click', () => {
  navigator.clipboard.writeText($('mfa-secret').textContent.split(' ').join(''));
  $('copy-secret').textContent = 'Copied';
});

$('mfa-verify').addEventListener('submit', async (e) => {
  e.preventDefault(); $('mfa-error').textContent = '';
  try {
    await post('/api/auth/two-factor/verify-totp', { code: $('mfa-code').value.split(' ').join('').trim() });
    $('mfa-off').hidden = true;
    showMfa({ ...mfaState, enabled: true });
    $('mfa-on').hidden = true;
    showBackup(backupCodes);
  } catch (err) { fail('mfa-error')(err); }
});

$('copy-codes').addEventListener('click', () => {
  navigator.clipboard.writeText(backupCodes.join(String.fromCharCode(10)));
  $('copy-codes').textContent = 'Copied';
});
$('download-codes').addEventListener('click', () => {
  const blob = new Blob(['Make PDF Accessible backup codes' + String.fromCharCode(10) + backupCodes.join(String.fromCharCode(10)) + String.fromCharCode(10)], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = 'make-pdf-accessible-backup-codes.txt'; a.click();
});
$('mfa-done').addEventListener('click', () => {
  $('mfa-backup').hidden = true;
  $('mfa-on').hidden = false;
  if (next) location.href = next;
});

$('mfa-manage').addEventListener('submit', async (e) => {
  e.preventDefault(); $('mfa-error').textContent = '';
  const action = e.submitter && e.submitter.dataset.action;
  const password = $('manage-password').value;
  try {
    if (action === 'disable') {
      if (!confirm('Turn off two-step sign-in? Your account will be protected by your password alone.')) return;
      await post('/api/auth/two-factor/disable', { password });
      $('manage-password').value = '';
      showMfa({ ...mfaState, enabled: false });
      step('step-password', true); step('step-scan', false); step('step-code', false);
      $('mfa-start').hidden = false; $('scan').hidden = true; $('mfa-verify').hidden = true;
    } else {
      const out = await post('/api/auth/two-factor/generate-backup-codes', { password });
      $('manage-password').value = '';
      $('mfa-on').hidden = true;
      showBackup(out.backupCodes);
    }
  } catch (err) { fail('mfa-error')(err); }
});

$('password-form').addEventListener('submit', async (e) => {
  e.preventDefault(); $('password-error').textContent = ''; $('password-status').textContent = '';
  if ($('new-password').value.length < 10) { $('password-error').textContent = 'Use at least 10 characters.'; return; }
  try {
    await post('/api/auth/change-password', { currentPassword: $('current-password').value,
      newPassword: $('new-password').value, revokeOtherSessions: true });
    $('current-password').value = ''; $('new-password').value = '';
    $('password-status').textContent = 'Password changed. Your other devices are signed out.';
    loadSessions();
  } catch (err) { fail('password-error')(err); }
});

$('revoke-others').addEventListener('click', async () => {
  try {
    await post('/api/auth/revoke-other-sessions');
    $('sessions-status').textContent = 'Signed out everywhere else.';
    loadSessions();
  } catch (err) { $('sessions-status').textContent = err.message; }
});

$('sign-out').addEventListener('click', async () => {
  await post('/api/auth/sign-out').catch(() => {});
  location.href = '/sign-in';
});
</script></body></html>`;
}
