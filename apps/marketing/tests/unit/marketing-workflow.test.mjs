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
  'MARKETING_CHECKOUT_BASE_URL',
];
const SUFFIXES = ['DEV', 'STAGING', 'PROD'];
const TOKENS = [
  'MARKETING_CF_ANALYTICS_TOKEN',
  'MARKETING_GOOGLE_SITE_VERIFICATION',
  'MARKETING_BING_SITE_VERIFICATION',
];
const NO_TOKENS = {
  NEXT_PUBLIC_CF_ANALYTICS_TOKEN: '',
  NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION: '',
  NEXT_PUBLIC_BING_SITE_VERIFICATION: '',
};
const TOKEN_VALUES = {
  MARKETING_CF_ANALYTICS_TOKEN: '0123456789abcdef0123456789abcdef',
  MARKETING_GOOGLE_SITE_VERIFICATION: 'abcDEF123_-xyzXYZ7890abcdEFGH',
  MARKETING_BING_SITE_VERIFICATION: '0123456789ABCDEF0123456789ABCDEF',
};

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
      // No checkout in prod yet: the Starter button asks for a pilot.
      NEXT_PUBLIC_CHECKOUT_BASE_URL: '',
      ...NO_TOKENS,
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
        NEXT_PUBLIC_API_BASE_URL: `https://pdf-accessibility-${env}-api.pdf-accessible-nonprod.workers.dev`,
        NEXT_PUBLIC_APP_URL: `https://dashboard-${env}.makepdfaccessible.com`,
        NEXT_PUBLIC_CHECKOUT_BASE_URL: `https://pdf-accessibility-${env}-pipeline.pdf-accessible-nonprod.workers.dev`,
        ...NO_TOKENS,
      });
      assert.equal(r.githubOutput.environment, env);
    });
  }

  test('maps the analytics and verification tokens into the step env', () => {
    for (const name of TOKENS)
      assert.equal(resolve.env[name], `\${{ vars.${name} }}`, name);
  });

  test('prod passes the analytics and verification tokens through', () => {
    const r = dispatch('prod', TOKEN_VALUES);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      r.githubEnv.NEXT_PUBLIC_CF_ANALYTICS_TOKEN,
      TOKEN_VALUES.MARKETING_CF_ANALYTICS_TOKEN
    );
    assert.equal(
      r.githubEnv.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION,
      TOKEN_VALUES.MARKETING_GOOGLE_SITE_VERIFICATION
    );
    assert.equal(
      r.githubEnv.NEXT_PUBLIC_BING_SITE_VERIFICATION,
      TOKEN_VALUES.MARKETING_BING_SITE_VERIFICATION
    );
  });

  for (const env of ['dev', 'staging']) {
    test(`${env} never gets analytics or verification tokens`, () => {
      const r = dispatch(env, TOKEN_VALUES);
      assert.equal(r.status, 0, r.stderr);
      for (const [key, value] of Object.entries(NO_TOKENS))
        assert.equal(r.githubEnv[key], value, key);
    });
  }

  test('refuses a token that could inject into GITHUB_ENV', () => {
    const r = dispatch('prod', {
      MARKETING_CF_ANALYTICS_TOKEN: 'abc\nNODE_OPTIONS=--require=/tmp/x',
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /MARKETING_CF_ANALYTICS_TOKEN may contain only/);
  });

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

  test('prod takes a checkout URL once one is set, and checks it like the others', () => {
    const r = dispatch('prod', {
      MARKETING_CHECKOUT_BASE_URL_PROD: 'https://checkout.example',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      r.githubEnv.NEXT_PUBLIC_CHECKOUT_BASE_URL,
      'https://checkout.example'
    );
    const bad = dispatch('prod', {
      MARKETING_CHECKOUT_BASE_URL_PROD: 'http://checkout.example',
    });
    assert.notEqual(bad.status, 0);
    assert.match(
      bad.stderr,
      /::error::MARKETING_CHECKOUT_BASE_URL for prod must start with https:\/\//
    );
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
      jobKeys.some((key) => key.startsWith('runs-on:')),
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
    const got = runSmoke(
      'https://pdf-accessibility-dev-marketing.example.workers.dev',
      ''
    );
    assert.equal(
      got.SITE_URL,
      'https://pdf-accessibility-dev-marketing.example.workers.dev'
    );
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

describe('Cloudflare Worker deploy (Deployment Spec 11)', () => {
  const preflight = step('Check deploy configuration');
  const publish = step('Deploy the Worker');
  const ALL = {
    DEPLOY_ROLE_ARN:
      'arn:aws:iam::403030570295:role/pdf-accessibility-dev-github-marketing-deploy-role',
    CLOUDFLARE_API_TOKEN: 'token',
    CLOUDFLARE_ACCOUNT_ID: 'account',
    TARGET_ENVIRONMENT: 'dev-web',
  };

  test('reads the three secrets from the <env>-web environment', () => {
    assert.equal(
      preflight.env.DEPLOY_ROLE_ARN,
      '${{ secrets.AWS_MARKETING_DEPLOY_ROLE_ARN }}'
    );
    assert.equal(
      preflight.env.CLOUDFLARE_API_TOKEN,
      '${{ secrets.CLOUDFLARE_API_TOKEN }}'
    );
    assert.equal(
      preflight.env.CLOUDFLARE_ACCOUNT_ID,
      '${{ secrets.CLOUDFLARE_ACCOUNT_ID }}'
    );
    assert.ok(
      job('deploy')
        .join('\n')
        .includes('name: ${{ needs.build.outputs.environment }}-web')
    );
  });

  test('enables the deploy when every secret is set', () => {
    const r = bash(preflight.run, { ...ALL, GITHUB_EVENT_NAME: 'push' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.githubOutput.enabled, 'true');
  });

  for (const [secret, envName] of [
    ['AWS_MARKETING_DEPLOY_ROLE_ARN', 'DEPLOY_ROLE_ARN'],
    ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_TOKEN'],
    ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_ACCOUNT_ID'],
  ]) {
    test(`a push skips with a notice naming ${secret} when it is missing`, () => {
      const r = bash(preflight.run, {
        ...ALL,
        [envName]: '',
        GITHUB_EVENT_NAME: 'push',
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.githubOutput.enabled, 'false');
      assert.match(r.stdout, new RegExp(`::notice::.*${secret}`));
    });

    test(`a manual run fails when ${secret} is missing`, () => {
      const r = bash(preflight.run, {
        ...ALL,
        [envName]: '',
        GITHUB_EVENT_NAME: 'workflow_dispatch',
      });
      assert.equal(r.status, 1);
      assert.match(r.stdout, new RegExp(`::error::.*${secret}`));
    });
  }

  test('deploys stacks/marketing.ts with the build output, not to S3', () => {
    assert.match(
      publish.run,
      /alchemy deploy --config stacks\/marketing\.ts --stage "\$STAGE"/
    );
    assert.equal(
      publish.env.MPA_MARKETING_SITE_DIR,
      '${{ github.workspace }}/out'
    );
    const deploy = job('deploy').join('\n');
    assert.doesNotMatch(deploy, /aws s3|cloudfront/i);
  });

  // Runs the deploy step with pnpm, curl and jq stubbed.
  function runPublish(stage, subdomain) {
    const dir = mkdtempSync(join(tmpdir(), 'mpa-publish-'));
    writeFileSync(join(dir, 'pnpm'), '#!/bin/sh\nexit 0\n');
    writeFileSync(join(dir, 'curl'), '#!/bin/sh\necho "{}"\n');
    writeFileSync(
      join(dir, 'jq'),
      `#!/bin/sh\ncat >/dev/null\necho "${subdomain}"\n`
    );
    for (const tool of ['pnpm', 'curl', 'jq'])
      chmodSync(join(dir, tool), 0o755);
    return bash(
      publish.run,
      { STAGE: stage, CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'a' },
      dir
    );
  }

  test('prod publishes the apex', () => {
    const r = runPublish('prod', '');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.githubOutput.site_url, 'https://makepdfaccessible.com');
  });

  test('dev publishes its workers.dev URL', () => {
    const r = runPublish('dev', 'mpa-nonprod');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      r.githubOutput.site_url,
      'https://pdf-accessibility-dev-marketing.mpa-nonprod.workers.dev'
    );
  });

  test('fails when the workers.dev subdomain cannot be read', () => {
    const r = runPublish('staging', '');
    assert.equal(r.status, 1);
    assert.equal(r.githubOutput.site_url, undefined);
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

// The job-level `if:` of `name`, single-line or folded with `>-`; null when the job has none.
function jobIf(name) {
  const lines = job(name);
  const at = lines.findIndex(
    (line) => indentOf(line) === 4 && line.trim().startsWith('if:')
  );
  if (at === -1) return null;
  const head = lines[at].trim().slice('if:'.length).trim();
  if (head !== '>-' && head !== '>') return head;
  const body = [];
  for (let i = at + 1; i < lines.length; i++) {
    if (lines[i].trim() !== '' && indentOf(lines[i]) <= 4) break;
    body.push(lines[i].trim());
  }
  return body.join(' ').trim();
}

// Evaluates a GitHub Actions `if:` expression over the few contexts these jobs use. Any other
// term left in the expression fails the test, so a new clause can't slip past unexamined.
function evaluate(expression, ctx) {
  let js = expression.trim();
  if (js.startsWith('${{') && js.endsWith('}}')) js = js.slice(3, -2).trim();
  const values = {
    'cancelled()': ctx.cancelled ?? false,
    'github.event_name': ctx.event,
    'github.ref': ctx.ref,
    'needs.build.outputs.environment': ctx.environment,
    'needs.build.result': ctx.build,
    'needs.lighthouse.result': ctx.lighthouse,
  };
  for (const [name, value] of Object.entries(values)) {
    js = js.split(name).join(JSON.stringify(value));
  }
  js = js.replace(/([!=])=/g, '$1==');
  const leftover = (
    js.replace(/'[^']*'|"[^"]*"/g, '').match(/[A-Za-z_][\w.]*(\(\))?/g) ?? []
  ).filter((word) => word !== 'true' && word !== 'false');
  assert.deepEqual(leftover, [], `unhandled terms in ${expression}`);
  const result = Boolean(new Function(`return (${js});`)());
  // Without a status function GitHub adds an implicit success(): every needed job succeeded.
  if (!/\b(success|failure|cancelled|always)\(\)/.test(expression)) {
    const needed = [ctx.build, ctx.lighthouse].filter((r) => r !== undefined);
    return result && !ctx.cancelled && needed.every((r) => r === 'success');
  }
  return result;
}

describe('Lighthouse gate (U11)', () => {
  const MAIN = 'refs/heads/main';
  const RESULTS = ['success', 'failure', 'cancelled', 'skipped'];
  // A job with no `if:` runs whenever its needs succeeded.
  const runsLighthouse = (ctx) => {
    const condition = jobIf('lighthouse');
    return condition === null
      ? ctx.build === 'success'
      : evaluate(condition, ctx);
  };
  const deploys = (ctx) => evaluate(jobIf('deploy'), ctx);

  test('AC-1: Lighthouse runs for every prod build, with the same command', () => {
    for (const event of ['push', 'pull_request', 'workflow_dispatch']) {
      assert.equal(
        runsLighthouse({
          event,
          ref: MAIN,
          environment: 'prod',
          build: 'success',
        }),
        true,
        event
      );
    }
    const lighthouse = job('lighthouse').join('\n');
    assert.match(
      lighthouse,
      /^ {8}run: npx --yes @lhci\/cli@0\.14\.x autorun --config=lighthouserc\.shard\.json$/m
    );
    assert.match(
      lighthouse,
      /^ {8}run: node scripts\/lighthouse-shard\.mjs "\$SHARD_INDEX" "\$SHARD_TOTAL"$/m
    );
    assert.match(
      lighthouse,
      /^ {10}SHARD_INDEX: \$\{\{ strategy\.job-index \}\}$/m
    );
    assert.match(
      lighthouse,
      /^ {10}SHARD_TOTAL: \$\{\{ strategy\.job-total \}\}$/m
    );
    assert.match(lighthouse, /^ {6}fail-fast: false$/m);
    assert.ok(
      lighthouse.indexOf('- name: Select this shard') <
        lighthouse.indexOf('- name: Run Lighthouse CI'),
      'the shard config is written before LHCI runs'
    );
    assert.match(lighthouse, /^ {4}needs: build$/m);
    assert.match(lighthouse, /^ {12}apps\/marketing\/lighthouserc\.json$/m);
    assert.match(
      lighthouse,
      /^ {12}apps\/marketing\/scripts\/lighthouse-shard\.mjs$/m
    );
    assert.match(lighthouse, /uses: actions\/download-artifact@v8/);
  });

  test('AC-2: a dev or staging dispatch skips Lighthouse and still deploys', () => {
    for (const environment of ['dev', 'staging']) {
      for (const ref of [MAIN, 'refs/heads/feature/x']) {
        const ctx = {
          event: 'workflow_dispatch',
          ref,
          environment,
          build: 'success',
        };
        assert.equal(runsLighthouse(ctx), false, `${environment} lighthouse`);
        assert.equal(
          deploys({ ...ctx, lighthouse: 'skipped' }),
          true,
          `${environment} deploy on ${ref}`
        );
      }
    }
  });

  test('AC-3: a prod deploy needs a successful Lighthouse run', () => {
    assert.match(
      job('deploy').join('\n'),
      /^ {4}needs: \[build, lighthouse\]$/m
    );
    for (const event of ['push', 'workflow_dispatch']) {
      for (const lighthouse of RESULTS) {
        assert.equal(
          deploys({
            event,
            ref: MAIN,
            environment: 'prod',
            build: 'success',
            lighthouse,
          }),
          lighthouse === 'success',
          `${event} with lighthouse ${lighthouse}`
        );
      }
    }
  });

  test('AC-4: pull requests, prod off main, failed builds and cancelled runs never deploy', () => {
    for (const environment of ['dev', 'staging', 'prod']) {
      for (const build of RESULTS) {
        for (const lighthouse of RESULTS) {
          const base = { environment, build, lighthouse };
          const label = JSON.stringify(base);
          for (const ref of ['refs/pull/1/merge', MAIN]) {
            assert.equal(
              deploys({ ...base, event: 'pull_request', ref }),
              false,
              `pull_request on ${ref} ${label}`
            );
          }
          if (build !== 'success') {
            for (const event of ['push', 'workflow_dispatch']) {
              assert.equal(
                deploys({ ...base, event, ref: MAIN }),
                false,
                `${event} ${label}`
              );
            }
          }
          assert.equal(
            deploys({
              ...base,
              event: 'workflow_dispatch',
              ref: MAIN,
              cancelled: true,
            }),
            false,
            `cancelled run ${label}`
          );
        }
      }
    }
    assert.equal(
      deploys({
        event: 'workflow_dispatch',
        ref: 'refs/heads/feature/x',
        environment: 'prod',
        build: 'success',
        lighthouse: 'success',
      }),
      false,
      'prod dispatch off main'
    );
  });

  test('AC-5: the Resolve environment comment cites infra/alchemy, not Terraform', () => {
    const at = LINES.findIndex(
      (line) => line.trim() === '- name: Resolve environment'
    );
    assert.notEqual(at, -1, 'Resolve environment step');
    const comment = [];
    for (let i = at - 1; i >= 0 && LINES[i].trim().startsWith('#'); i--) {
      comment.unshift(LINES[i]);
    }
    const text = comment.join('\n');
    assert.ok(comment.length > 0, 'comment above Resolve environment');
    assert.match(text, /infra\/alchemy\/src\/config\.ts/);
    assert.doesNotMatch(text, /infra\/terraform/);
    assert.doesNotMatch(text, /Spec 3B locals/);
  });
});

describe('Unit tests in the build job (U7 AC-5)', () => {
  test('the build job runs test:unit, before the export is uploaded', () => {
    const build = job('build');
    const at = build.findIndex(
      (line) => line.trim() === 'run: pnpm --filter mpa-marketing test:unit'
    );
    assert.notEqual(at, -1, 'build job step running test:unit');
    const install = build.findIndex((line) =>
      line.includes('pnpm install --frozen-lockfile')
    );
    const upload = build.findIndex(
      (line) => line.trim() === '- name: Upload site export'
    );
    assert.ok(install < at, 'test:unit runs after dependencies are installed');
    assert.ok(at < upload, 'test:unit runs before the export is uploaded');
  });

  test('no other job runs test:unit', () => {
    const count = LINES.filter((line) => line.includes('test:unit')).length;
    assert.equal(count, 1);
  });

  test('the package scripts strip types for test:unit and keep the U5 tests in test', () => {
    const { scripts } = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
    );
    assert.equal(
      scripts['test:unit'],
      "node --experimental-strip-types --test 'tests/unit/*.test.mjs'"
    );
    assert.match(scripts.test, /pnpm run check:copy/);
    assert.match(scripts.test, /node --test scripts\/\*\.test\.mjs/);
    assert.match(scripts.test, /pnpm run test:unit/);
  });
});
