#!/usr/bin/env node
/**
 * `make wordpress`: a local WordPress (WordPress Playground, no Docker or PHP install needed)
 * with the Make PDF Accessible plugin from integrations/wordpress and real sample PDFs in the
 * media library, pointed at a jobs API that works.
 *
 * By default the plugin starts unconnected, so you can try one-click connect against the local
 * stack (`make local`, in another terminal): Settings -> Make PDF Accessible, Create account
 * and connect, sign up or sign in, Approve. WP_CONNECT=key skips that: it mints a connector key
 * and a webhook endpoint with the local demo key and saves them in the plugin, as before.
 *
 * Environment:
 *   WP_CONNECT         "key" to start already connected (default: unconnected, for one-click)
 *   MPA_API            Jobs API address (default http://localhost:8787, the local stack)
 *   MPA_ADMIN_KEY      An API key with connectors:manage, used to mint the connector key and the
 *                      webhook endpoint (default: the local demo key, for a local MPA_API only)
 *   MPA_CONNECTOR_KEY  Use this connector key instead of minting one
 *   MPA_WEBHOOK_SECRET Use this webhook signing secret instead of registering an endpoint
 *   WP_PORT            WordPress port (default 9400)
 *   WP_VERSION         WordPress version (default latest)
 *   PHP_VERSION        PHP version (default 8.3)
 *   WP_SOURCE          An unpacked WordPress to use instead of downloading one (offline use)
 *
 * Every start is a fresh site, seeded again. The connector key and webhook secret are kept in
 * scripts/local/wordpress/.state/ and reused while the API still accepts them.
 */
import { spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const pluginDir = path.join(root, 'integrations/wordpress');
const e2eDir = path.join(pluginDir, 'tests/e2e');
const samplesDir = path.join(root, 'services/pipeline/eval/corpus');
const stateDir = path.join(here, '.state');

const DEMO_KEY = 'mpa_dev_demo_0000000000000000000000000000';
const api = (process.env.MPA_API || 'http://localhost:8787').replace(
  /\/+$/,
  ''
);
const apiHost = new URL(api).hostname;
const apiIsLocal = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(apiHost);
const adminKey = process.env.MPA_ADMIN_KEY || (apiIsLocal ? DEMO_KEY : '');
const port = process.env.WP_PORT || '9400';
const site = `http://127.0.0.1:${port}`;
const webhookUrl = `${site}/wp-json/make-pdf-accessible/v1/webhook`;

const say = (text) => console.log(`\x1b[1;34m==>\x1b[0m ${text}`);
const fail = (text) => {
  console.error(`\x1b[1;31mError:\x1b[0m ${text}`);
  process.exit(1);
};

async function call(method, route, key, body) {
  let response;
  try {
    response = await fetch(api + route, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    return {
      status: 0,
      body: { error: { message: String(error.cause || error) } },
    };
  }
  let parsed = {};
  try {
    parsed = await response.json();
  } catch {
    // not JSON
  }
  return { status: response.status, body: parsed };
}

const errorText = (r) =>
  `${r.status} ${r.body?.error?.message || r.body?.message || JSON.stringify(r.body)}`;

// --- The jobs API ----------------------------------------------------------------------------
say(`Checking the jobs API at ${api}`);
try {
  const health = await fetch(`${api}/healthz`);
  if (!health.ok) throw new Error(`HTTP ${health.status}`);
} catch (error) {
  fail(
    apiIsLocal
      ? `nothing answers at ${api}. Start the local stack first, in another terminal: make local`
      : `${api} does not answer (${error.message}).`
  );
}

mkdirSync(stateDir, { recursive: true });
const stateFile = path.join(
  stateDir,
  `${apiHost.replace(/[^a-z0-9.-]/gi, '_')}-${port}.json`
);
const state = existsSync(stateFile)
  ? JSON.parse(readFileSync(stateFile, 'utf8'))
  : {};

// --- Connector key ---------------------------------------------------------------------------
const preconnect =
  process.env.WP_CONNECT === 'key' || Boolean(process.env.MPA_CONNECTOR_KEY);
let connectorKey = process.env.MPA_CONNECTOR_KEY || '';
if (preconnect && !connectorKey && state.connector_key) {
  const me = await call('GET', '/v1/connectors/me', state.connector_key);
  if (me.status === 200) {
    connectorKey = state.connector_key;
    say(`Reusing connector "${me.body.connector.name}"`);
  }
}
if (preconnect && !connectorKey) {
  if (!adminKey) {
    fail(
      'no connector key. Set MPA_CONNECTOR_KEY to one from the dashboard (Settings > Integrations), ' +
        'or MPA_ADMIN_KEY to an API key that may create connectors.'
    );
  }
  // A connector is unique per site address, and a revoked one still holds it, so a site whose
  // key was lost gets a fresh address suffix.
  let externalId = site;
  for (let attempt = 0; attempt < 2 && !connectorKey; attempt++) {
    const made = await call('POST', '/v1/connectors', adminKey, {
      kind: 'wordpress',
      external_id: externalId,
      name: `Local WordPress (${site})`,
      config: { publish: 'replace_pdf', redirect: true },
    });
    if (made.status === 201) {
      connectorKey = made.body.api_key;
      state.connector_key = connectorKey;
      state.connector_id = made.body.connector.id;
      say(`Created connector ${made.body.connector.id} for ${externalId}`);
    } else if (made.status === 409) {
      externalId = `${site}/?local=${Date.now()}`;
    } else {
      fail(`could not create a connector: ${errorText(made)}`);
    }
  }
}

// --- Webhook endpoint ------------------------------------------------------------------------
// The service posts job.completed to the site. Only a local stack can reach 127.0.0.1; against
// a deployed API the plugin's five-minute check of running jobs finishes them instead.
let webhookSecret = process.env.MPA_WEBHOOK_SECRET || '';
if (preconnect && !webhookSecret && apiIsLocal && adminKey) {
  if (state.webhook_secret && state.endpoint_id) {
    const list = await call('GET', '/v1/webhooks/endpoints', adminKey);
    const kept = (list.body.endpoints || []).find(
      (e) => e.id === state.endpoint_id && e.active && e.url === webhookUrl
    );
    if (kept) webhookSecret = state.webhook_secret;
  }
  if (!webhookSecret) {
    const made = await call('POST', '/v1/webhooks/endpoints', adminKey, {
      url: webhookUrl,
      description: 'Local WordPress (make wordpress)',
      events: ['job.completed', 'job.failed', 'job.partial'],
    });
    if (made.status !== 201)
      fail(`could not register the webhook endpoint: ${errorText(made)}`);
    webhookSecret = made.body.secret;
    state.webhook_secret = webhookSecret;
    state.endpoint_id = made.body.endpoint.id;
    say(`Registered webhook endpoint ${webhookUrl}`);
  } else {
    say('Reusing the webhook endpoint');
  }
}
writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n', {
  mode: 0o600,
});

writeFileSync(
  path.join(stateDir, 'site.json'),
  JSON.stringify(
    {
      api_base: api,
      connector_key: connectorKey,
      webhook_secret: webhookSecret,
    },
    null,
    2
  ),
  { mode: 0o600 }
);
const blueprint = {
  $schema: 'https://playground.wordpress.net/blueprint-schema.json',
  landingPage: '/wp-admin/upload.php?mode=list',
  steps: [
    {
      step: 'defineWpConfigConsts',
      consts: { WP_DEBUG: true, WP_DEBUG_LOG: true, WP_DEBUG_DISPLAY: false },
    },
    {
      step: 'setSiteOptions',
      options: { permalink_structure: '/%postname%/' },
    },
    {
      step: 'activatePlugin',
      pluginPath:
        '/wordpress/wp-content/plugins/make-pdf-accessible/make-pdf-accessible.php',
    },
    {
      step: 'runPHP',
      code: "<?php require '/wordpress/wp-load.php'; require '/mpa-local/seed.php';",
    },
  ],
};
writeFileSync(
  path.join(stateDir, 'blueprint.json'),
  JSON.stringify(blueprint, null, 2)
);
writeFileSync(
  path.join(stateDir, 'seed.php'),
  readFileSync(path.join(here, 'seed.php'))
);

// --- WordPress -------------------------------------------------------------------------------
const cli = path.join(e2eDir, 'node_modules/.bin/wp-playground-cli');
if (!existsSync(cli))
  fail(
    `missing ${cli}; run: cd ${path.relative(process.cwd(), e2eDir)} && npm ci`
  );

say(
  `Starting WordPress at ${site} (first start downloads WordPress, about a minute)`
);
const args = [
  'server',
  `--port=${port}`,
  `--php=${process.env.PHP_VERSION || '8.3'}`,
  `--mount=${pluginDir}:/wordpress/wp-content/plugins/make-pdf-accessible`,
  `--mount=${samplesDir}:/mpa-samples`,
  `--mount=${stateDir}:/mpa-local`,
  `--blueprint=${path.join(stateDir, 'blueprint.json')}`,
];
let copy = null;
if (process.env.WP_SOURCE) {
  // Copied, so the source stays clean.
  copy = mkdtempSync(path.join(tmpdir(), 'mpa-wordpress-'));
  cpSync(process.env.WP_SOURCE, copy, { recursive: true });
  args.push(
    '--wordpress-install-mode=install-from-existing-files',
    `--mount-before-install=${copy}:/wordpress`
  );
} else {
  args.push(`--wp=${process.env.WP_VERSION || 'latest'}`);
}
const child = spawn(cli, args, { stdio: ['ignore', 'pipe', 'inherit'] });

// Print the walkthrough once Playground says WordPress is ready (after the blueprint ran).
let announced = false;
child.stdout.on('data', (chunk) => {
  process.stdout.write(chunk);
  if (announced || !/Ready!/.test(String(chunk))) return;
  announced = true;
  const connectLines = connectorKey
    ? ''
    : `
  The plugin is not connected yet. Try one-click connect:
    1. Open Settings (below). The free scan runs on its own.
    2. Choose "Create account and connect this site". Sign up with any e-mail and password
       (or "Sign in and connect" with demo@example.com / demo-password-1).
    3. Approve the site. You land back in WordPress, connected, on the setup step.
`;
  console.log(`
  Local WordPress is running. Sign in as admin / password.
${connectLines}
    Media Library   ${site}/wp-admin/upload.php?mode=list   (hover a PDF: "Make accessible")
    PDF Inventory   ${site}/wp-admin/upload.php?page=make-pdf-accessible-inventory
    Settings        ${site}/wp-admin/options-general.php?page=make-pdf-accessible-settings
    Site            ${site}/   (links to the sample PDFs)

    Jobs API        ${api}   ${!connectorKey ? '(one-click connect sets up the key and webhook)' : webhookSecret ? '(jobs finish through the signed webhook)' : '(no webhook: running jobs are checked every five minutes)'}${
      apiIsLocal
        ? `\n    Job inspector   ${api}/   (sign in: demo@example.com / demo-password-1)`
        : ''
    }

  Each start is a fresh site. Press Ctrl-C to stop.
`);
});

for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => child.kill(signal));
child.on('exit', (code) => {
  if (copy) rmSync(copy, { recursive: true, force: true });
  process.exit(code ?? 0);
});
