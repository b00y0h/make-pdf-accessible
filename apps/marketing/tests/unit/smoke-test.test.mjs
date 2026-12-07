// Unit tests for scripts/smoke-test.mjs. Every check runs against a local node:http server on
// 127.0.0.1; nothing here touches the network or the real domain.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runSmokeChecks } from '../../scripts/smoke-test.mjs';

const SCRIPT = fileURLToPath(
  new URL('../../scripts/smoke-test.mjs', import.meta.url)
);
const WWW_HOST = 'www.example.test';

const GOOD_HEADERS = {
  'strict-transport-security': 'max-age=63072000; includeSubDomains; preload',
  'content-security-policy': "default-src 'self'",
  'x-frame-options': 'DENY',
};

// A server that behaves like the deployed site. `overrides` breaks one thing at a time. With
// `wwwFor` set to the apex host, it plays the www host instead: every path 301s to the apex.
function startServer(overrides = {}, wwwFor = null) {
  const config = {
    status: { '/': 200, '/pricing/': 200, '/free-report/': 200 },
    headers: { ...GOOD_HEADERS },
    missingStatus: 404,
    wwwStatus: 301,
    // null: the correct https://<apex>/pricing/; false: no header; a function gets the apex.
    wwwLocation: null,
    ...overrides,
  };
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const apex = wwwFor;
    if (wwwFor) {
      const headers = {};
      const location =
        typeof config.wwwLocation === 'function'
          ? config.wwwLocation(apex)
          : (config.wwwLocation ?? `https://${apex}${req.url}`);
      if (location !== false) headers.location = location;
      res.writeHead(config.wwwStatus, headers);
      res.end();
      return;
    }
    if (req.url in config.status) {
      const headers = req.url === '/' ? config.headers : {};
      res.writeHead(config.status[req.url], {
        'content-type': 'text/html',
        ...headers,
      });
      res.end('<html></html>');
      return;
    }
    res.writeHead(config.missingStatus, { 'content-type': 'text/html' });
    res.end('<html>not found</html>');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        base,
        requests,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function check(overrides, options = {}) {
  const server = await startServer(overrides);
  const apex = server.base.replace('http://', '');
  const www = await startServer(overrides, apex);
  try {
    const result = await runSmokeChecks({
      siteUrl: server.base,
      expectWwwRedirect: WWW_HOST,
      wwwBaseUrl: www.base,
      ...options,
    });
    return {
      ...result,
      requests: server.requests,
      wwwRequests: www.requests,
      apex,
    };
  } finally {
    await server.close();
    await www.close();
  }
}

function assertOnlyFailure(result, pattern) {
  assert.equal(
    result.failures.length,
    1,
    `expected exactly one failure, got: ${JSON.stringify(result.failures)}`
  );
  assert.match(result.failures[0], pattern);
}

describe('runSmokeChecks', () => {
  test('passes against a server that sends everything', async () => {
    const result = await check({});
    assert.deepEqual(result.failures, []);
    assert.ok(result.passes.length >= 8, JSON.stringify(result.passes));
  });

  test('requests a random /smoke-missing-<id>/ path and the www /pricing/ path', async () => {
    const result = await check({});
    const missing = result.requests.filter((url) =>
      /^\/smoke-missing-[a-z0-9]+\/$/.test(url)
    );
    assert.equal(missing.length, 1, JSON.stringify(result.requests));
    assert.deepEqual(result.wwwRequests, ['/pricing/']);
  });

  test('a trailing slash on the site URL does not double the slash', async () => {
    const server = await startServer({});
    try {
      const result = await runSmokeChecks({ siteUrl: `${server.base}/` });
      assert.deepEqual(result.failures, []);
      assert.ok(server.requests.includes('/pricing/'));
      assert.ok(!server.requests.some((url) => url.startsWith('//')));
    } finally {
      await server.close();
    }
  });

  for (const path of ['/', '/pricing/', '/free-report/']) {
    test(`fails when ${path} does not return 200`, async () => {
      const status = { '/': 200, '/pricing/': 200, '/free-report/': 200 };
      status[path] = 500;
      const result = await check({ status });
      assertOnlyFailure(result, new RegExp(`${path} .*500.*200`));
    });
  }

  test('fails when a page answers with a redirect instead of 200', async () => {
    const result = await check({
      status: { '/': 200, '/pricing/': 301, '/free-report/': 200 },
    });
    assertOnlyFailure(result, /\/pricing\/ .*301/);
  });

  test('fails when strict-transport-security is missing', async () => {
    const headers = { ...GOOD_HEADERS };
    delete headers['strict-transport-security'];
    const result = await check({ headers });
    assertOnlyFailure(result, /strict-transport-security/);
  });

  test('fails when content-security-policy is missing', async () => {
    const headers = { ...GOOD_HEADERS };
    delete headers['content-security-policy'];
    const result = await check({ headers });
    assertOnlyFailure(result, /content-security-policy/);
  });

  test('fails when x-frame-options is missing', async () => {
    const headers = { ...GOOD_HEADERS };
    delete headers['x-frame-options'];
    const result = await check({ headers });
    assertOnlyFailure(result, /x-frame-options/);
  });

  test('fails when x-frame-options is not DENY', async () => {
    const result = await check({
      headers: { ...GOOD_HEADERS, 'x-frame-options': 'SAMEORIGIN' },
    });
    assertOnlyFailure(result, /x-frame-options.*SAMEORIGIN/);
  });

  test('fails when an unknown path does not return 404', async () => {
    const result = await check({ missingStatus: 200 });
    assertOnlyFailure(result, /smoke-missing-.*200.*404/);
  });

  test('fails when the www host does not answer 301', async () => {
    const result = await check({ wwwStatus: 302 });
    assertOnlyFailure(result, /www.*302.*301/);
  });

  test('fails when the www redirect has no location', async () => {
    const result = await check({ wwwLocation: false });
    assertOnlyFailure(result, /location/);
  });

  test('fails when the www redirect drops the trailing slash', async () => {
    // Same apex host: only the missing trailing slash differs.
    const result = await check({
      wwwLocation: (apex) => `https://${apex}/pricing`,
    });
    assert.deepEqual(result.failures, [
      `www redirect location: https://${result.apex}/pricing (expected https://${result.apex}/pricing/)`,
    ]);
  });

  test('fails when the www redirect points at another host', async () => {
    const result = await check({
      wwwLocation: 'https://elsewhere.example/pricing/',
    });
    assertOnlyFailure(result, /elsewhere\.example/);
  });

  test('skips the www check when no redirect host is expected', async () => {
    const result = await check({ wwwStatus: 200 }, { expectWwwRedirect: '' });
    assert.deepEqual(result.failures, []);
    assert.equal(result.passes.length, 7, JSON.stringify(result.passes));
    assert.deepEqual(result.wwwRequests, []);
  });

  test('reports an unreachable site as a failure instead of throwing', async () => {
    const server = await startServer({});
    const base = server.base;
    await server.close();
    const result = await runSmokeChecks({ siteUrl: base, timeoutMs: 2000 });
    // The three pages and the 404 probe each report the failed request.
    assert.equal(result.failures.length, 4, JSON.stringify(result.failures));
    for (const failure of result.failures) {
      assert.match(failure, / -> request failed: /);
    }
  });
});

// Runs the script as the deploy job does: `node scripts/smoke-test.mjs` with env vars.
function runCli(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], {
      env: { PATH: process.env.PATH, ...env },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('close', (code) => resolve({ code, output }));
  });
}

describe('smoke-test.mjs command line', () => {
  let good;
  let goodWww;
  let bad;
  before(async () => {
    good = await startServer({});
    goodWww = await startServer({}, good.base.replace('http://', ''));
    bad = await startServer({
      headers: { ...GOOD_HEADERS, 'x-frame-options': 'SAMEORIGIN' },
    });
  });
  after(async () => {
    await good.close();
    await goodWww.close();
    await bad.close();
  });

  test('exits 0 when every check passes', async () => {
    const { code, output } = await runCli({
      SITE_URL: good.base,
      EXPECT_WWW_REDIRECT: WWW_HOST,
      SMOKE_WWW_BASE_URL: goodWww.base,
    });
    assert.equal(code, 0, output);
    assert.match(output, /All 9 smoke checks passed/);
  });

  test('exits non-zero when a check fails', async () => {
    const { code, output } = await runCli({ SITE_URL: bad.base });
    assert.notEqual(code, 0, output);
    assert.match(output, /x-frame-options/);
  });

  test('exits non-zero when the www redirect check fails', async () => {
    const { code, output } = await runCli({
      SITE_URL: good.base,
      EXPECT_WWW_REDIRECT: WWW_HOST,
      SMOKE_WWW_BASE_URL: bad.base.replace(/:\d+$/, ':1'),
    });
    assert.notEqual(code, 0, output);
  });

  test('exits non-zero without SITE_URL', async () => {
    const { code, output } = await runCli({});
    assert.notEqual(code, 0, output);
    assert.match(output, /SITE_URL/);
  });
});
