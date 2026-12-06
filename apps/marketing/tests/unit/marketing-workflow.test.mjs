// Tests for the build-value resolution and smoke-test steps in .github/workflows/marketing-site.yml.
// They pull a step's `run:` script out of the workflow and execute it with bash, with the env a
// runner would give it, so the assertions cover the shell that actually ships.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const WORKFLOW = readFileSync(
  new URL('../../../../.github/workflows/marketing-site.yml', import.meta.url),
  'utf8'
);
const LINES = WORKFLOW.split('\n');
const indentOf = (line) => line.match(/^ */)[0].length;

// Lines of the block that starts at `start` and holds every deeper-indented line after it.
function blockAt(start) {
  const indent = indentOf(LINES[start]);
  const out = [LINES[start]];
  for (let i = start + 1; i < LINES.length; i++) {
    if (LINES[i].trim() !== '' && indentOf(LINES[i]) <= indent) break;
    out.push(LINES[i]);
  }
  return out;
}

function job(name) {
  const start = LINES.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `job ${name} not found`);
  return blockAt(start);
}

// { env: {KEY: 'raw value'}, run: 'script', text } for the step named `name`.
function step(name) {
  const start = LINES.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.notEqual(start, -1, `step ${name} not found`);
  const block = blockAt(start);
  const keyIndent = indentOf(block[0]) + 2;
  const env = {};
  let run = '';
  for (let i = 1; i < block.length; i++) {
    const line = block[i];
    if (indentOf(line) !== keyIndent) continue;
    const key = line.trim();
    if (key === 'env:') {
      for (let j = i + 1; j < block.length; j++) {
        if (block[j].trim() === '') continue;
        if (indentOf(block[j]) <= keyIndent) break;
        const [k, ...rest] = block[j].trim().split(': ');
        env[k] = rest.join(': ');
      }
    }
    if (key === 'run: |') {
      const body = [];
      for (let j = i + 1; j < block.length; j++) {
        if (block[j].trim() !== '' && indentOf(block[j]) <= keyIndent) break;
        body.push(block[j].slice(keyIndent + 2));
      }
      run = body.join('\n');
    }
  }
  return { env, run, text: block.join('\n') };
}

function bash(script, env, extraPath) {
  const dir = mkdtempSync(join(tmpdir(), 'mpa-wf-'));
  const files = {
    GITHUB_ENV: join(dir, 'env'),
    GITHUB_OUTPUT: join(dir, 'output'),
    GITHUB_STEP_SUMMARY: join(dir, 'summary'),
  };
  for (const file of Object.values(files)) writeFileSync(file, '');
  const result = spawnSync('bash', ['-c', script], {
    env: {
      PATH: extraPath ? `${extraPath}:${process.env.PATH}` : process.env.PATH,
      ...files,
      ...env,
    },
    encoding: 'utf8',
  });
  const read = (file) =>
    Object.fromEntries(
      readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const at = line.indexOf('=');
          return [line.slice(0, at), line.slice(at + 1)];
        })
    );
  return {
    status: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
    githubEnv: read(files.GITHUB_ENV),
    githubOutput: read(files.GITHUB_OUTPUT),
  };
}

const VARIABLES = [
  'MARKETING_SITE_URL',
  'MARKETING_API_BASE_URL',
  'MARKETING_APP_URL',
];
const SUFFIXES = ['DEV', 'STAGING', 'PROD'];

describe('Resolve environment step (AC-1, AC-2)', () => {
  const resolve = step('Resolve environment');

  test('maps every per-environment and fallback variable into the step env', () => {
    for (const name of VARIABLES) {
      assert.equal(resolve.env[name], `\${{ vars.${name} }}`, name);
      for (const suffix of SUFFIXES) {
        const key = `${name}_${suffix}`;
        assert.equal(resolve.env[key], `\${{ vars.${key} }}`, key);
      }
    }
  });

  const dispatch = (environment, vars = {}) =>
    bash(resolve.run, {
      EVENT_NAME: 'workflow_dispatch',
      INPUT_ENVIRONMENT: environment,
      ...vars,
    });

  test('prod defaults', () => {
    const r = dispatch('prod');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.githubEnv, {
      NEXT_PUBLIC_SITE_ENV: 'prod',
      NEXT_PUBLIC_SITE_URL: 'https://makepdfaccessible.com',
      NEXT_PUBLIC_API_BASE_URL: 'https://api.makepdfaccessible.com',
      NEXT_PUBLIC_APP_URL: 'https://dashboard.makepdfaccessible.com',
    });
    assert.equal(r.githubOutput.environment, 'prod');
  });

  for (const env of ['dev', 'staging']) {
    test(`${env} defaults to its own hosts`, () => {
      const r = dispatch(env);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.githubEnv, {
        NEXT_PUBLIC_SITE_ENV: env,
        NEXT_PUBLIC_SITE_URL: `https://${env}.makepdfaccessible.com`,
        NEXT_PUBLIC_API_BASE_URL: `https://api-${env}.makepdfaccessible.com`,
        NEXT_PUBLIC_APP_URL: `https://dashboard-${env}.makepdfaccessible.com`,
      });
      assert.equal(r.githubOutput.environment, env);
    });
  }

  test('the per-environment variable wins over the unsuffixed one', () => {
    const r = dispatch('staging', {
      MARKETING_SITE_URL_STAGING: 'https://s.example',
      MARKETING_API_BASE_URL_STAGING: 'https://s-api.example',
      MARKETING_APP_URL_STAGING: 'https://s-app.example',
      MARKETING_SITE_URL: 'https://shared.example',
      MARKETING_API_BASE_URL: 'https://shared-api.example',
      MARKETING_APP_URL: 'https://shared-app.example',
      MARKETING_SITE_URL_DEV: 'https://d.example',
      MARKETING_SITE_URL_PROD: 'https://p.example',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.githubEnv.NEXT_PUBLIC_SITE_URL, 'https://s.example');
    assert.equal(r.githubEnv.NEXT_PUBLIC_API_BASE_URL, 'https://s-api.example');
    assert.equal(r.githubEnv.NEXT_PUBLIC_APP_URL, 'https://s-app.example');
  });

  test('the unsuffixed variable is the fallback before the default', () => {
    const r = dispatch('dev', {
      MARKETING_SITE_URL: 'https://shared.example',
      MARKETING_API_BASE_URL: 'https://shared-api.example',
      MARKETING_APP_URL_DEV: 'https://d-app.example',
      MARKETING_SITE_URL_STAGING: 'https://s.example',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.githubEnv.NEXT_PUBLIC_SITE_URL, 'https://shared.example');
    assert.equal(
      r.githubEnv.NEXT_PUBLIC_API_BASE_URL,
      'https://shared-api.example'
    );
    assert.equal(r.githubEnv.NEXT_PUBLIC_APP_URL, 'https://d-app.example');
  });

  test('pushes and pull requests resolve to prod with prod variables', () => {
    for (const event of ['push', 'pull_request']) {
      const r = bash(resolve.run, {
        EVENT_NAME: event,
        INPUT_ENVIRONMENT: '',
        MARKETING_SITE_URL_PROD: 'https://p.example',
        MARKETING_SITE_URL_DEV: 'https://d.example',
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.githubOutput.environment, 'prod', event);
      assert.equal(r.githubEnv.NEXT_PUBLIC_SITE_ENV, 'prod', event);
      assert.equal(
        r.githubEnv.NEXT_PUBLIC_SITE_URL,
        'https://p.example',
        event
      );
    }
  });

  test('rejects an unknown environment', () => {
    const r = dispatch('qa');
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /::error::Unknown environment 'qa'/);
    assert.deepEqual(r.githubEnv, {});
    assert.deepEqual(r.githubOutput, {});
  });

  test('rejects a value that would inject another line into GITHUB_ENV', () => {
    const r = dispatch('dev', {
      MARKETING_SITE_URL_DEV:
        'https://d.example\nNODE_OPTIONS=--require=/tmp/x',
    });
    assert.notEqual(r.status, 0);
    assert.match(
      r.stderr,
      /::error::MARKETING_SITE_URL for dev contains whitespace/
    );
    assert.deepEqual(r.githubEnv, {});
  });

  for (const bad of [
    'http://d.example',
    'javascript:alert(1)',
    'd.example',
    'https://',
  ]) {
    test(`rejects a value that is not an https URL: ${bad}`, () => {
      const r = dispatch('dev', { MARKETING_APP_URL: bad });
      assert.notEqual(r.status, 0);
      assert.match(
        r.stderr,
        /::error::MARKETING_APP_URL for dev must start with https:\/\//
      );
      assert.deepEqual(r.githubEnv, {});
    });
  }

  test('the build step takes its values from the resolve step, not from vars', () => {
    const build = step('Build static export');
    for (const name of [
      'NEXT_PUBLIC_SITE_URL',
      'NEXT_PUBLIC_API_BASE_URL',
      'NEXT_PUBLIC_APP_URL',
      'NEXT_PUBLIC_SITE_ENV',
    ]) {
      assert.equal(
        build.env[name],
        undefined,
        `${name} overridden in the build step`
      );
    }
    const buildJob = job('build').join('\n');
    assert.ok(
      buildJob.indexOf('- name: Resolve environment') <
        buildJob.indexOf('- name: Build static export')
    );
  });
});

describe('build job (AC-3)', () => {
  test('declares no environment, so pull-request builds are never gated', () => {
    const build = job('build');
    const jobKeys = build
      .filter((line) => indentOf(line) === 4)
      .map((l) => l.trim());
    assert.ok(
      jobKeys.includes('runs-on: ubuntu-latest'),
      'parsed the build job'
    );
    assert.ok(
      !jobKeys.some((key) => key.startsWith('environment')),
      `build job keys: ${jobKeys.join(', ')}`
    );
  });
});

describe('Smoke test step (AC-4, AC-5)', () => {
  const smoke = step('Smoke test');

  test('expects the www redirect only for prod', () => {
    assert.equal(
      smoke.env.EXPECT_WWW_REDIRECT,
      "${{ needs.build.outputs.environment == 'prod' && 'www.makepdfaccessible.com' || '' }}"
    );
  });

  // Runs the step with `node` and `sleep` stubbed, capturing what the script would receive.
  function runSmoke(publishedUrl, expectWww) {
    const dir = mkdtempSync(join(tmpdir(), 'mpa-smoke-'));
    const record = join(dir, 'record');
    writeFileSync(
      join(dir, 'node'),
      `#!/bin/sh\nprintf 'args=%s\\nSITE_URL=%s\\nEXPECT_WWW_REDIRECT=%s\\n' "$*" "$SITE_URL" "$EXPECT_WWW_REDIRECT" > "${record}"\n`
    );
    writeFileSync(join(dir, 'sleep'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, 'node'), 0o755);
    chmodSync(join(dir, 'sleep'), 0o755);
    const r = bash(
      smoke.run,
      {
        PUBLISHED_URL: publishedUrl,
        EXPECT_WWW_REDIRECT: expectWww,
        APP_DIR: 'apps/marketing',
      },
      dir
    );
    assert.equal(r.status, 0, r.stderr);
    return Object.fromEntries(
      readFileSync(record, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => [
          line.slice(0, line.indexOf('=')),
          line.slice(line.indexOf('=') + 1),
        ])
    );
  }

  test('passes the published URL from the publish step', () => {
    assert.equal(
      smoke.env.PUBLISHED_URL,
      '${{ steps.publish.outputs.site_url }}'
    );
  });

  test('runs the smoke script against the apex when publish reported the www alias', () => {
    const got = runSmoke(
      'https://www.makepdfaccessible.com',
      'www.makepdfaccessible.com'
    );
    assert.equal(got.args, 'apps/marketing/scripts/smoke-test.mjs');
    assert.equal(got.SITE_URL, 'https://makepdfaccessible.com');
    assert.equal(got.EXPECT_WWW_REDIRECT, 'www.makepdfaccessible.com');
  });

  test('leaves a non-www URL alone', () => {
    const got = runSmoke('https://d111.cloudfront.net', '');
    assert.equal(got.SITE_URL, 'https://d111.cloudfront.net');
    assert.equal(got.EXPECT_WWW_REDIRECT, '');
  });

  test('the deploy job checks out the smoke script before running it', () => {
    const deploy = job('deploy').join('\n');
    const checkout = deploy.indexOf('apps/marketing/scripts/smoke-test.mjs');
    assert.notEqual(checkout, -1, 'sparse checkout of the smoke script');
    assert.ok(checkout < deploy.indexOf('- name: Smoke test'));
    assert.ok(
      deploy.indexOf('actions/checkout') <
        deploy.indexOf('actions/download-artifact'),
      'checkout must come before the artifact download, or it would clean out/'
    );
  });

  test('the deploy checkout leaves no token behind', () => {
    const deploy = job('deploy');
    const checkout = deploy.findIndex((line) =>
      line.includes('actions/checkout')
    );
    const next = deploy.findIndex(
      (line, i) => i > checkout && line.trim().startsWith('- ')
    );
    const block = deploy.slice(checkout, next).map((line) => line.trim());
    assert.ok(block.includes('persist-credentials: false'), block.join('\n'));
  });
});

describe('Playwright config (AC-6)', () => {
  test('matches only *.spec.ts, so tests/unit/*.test.mjs stay under node:test', () => {
    const config = readFileSync(
      new URL('../../playwright.config.ts', import.meta.url),
      'utf8'
    );
    assert.match(config, /^\s*testMatch: '\*\*\/\*\.spec\.ts',$/m);
  });
});
