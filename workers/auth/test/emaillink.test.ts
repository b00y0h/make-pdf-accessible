import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  LINKS_PER_WINDOW,
  claimByEmail,
  linkMail,
  linkPageUrl,
  mayGetLink,
  sendLink,
  signInLinkPage,
} from '../src/emaillink.ts';
import type { Env } from '../src/env.ts';

const TENANT = '5b0e2c1a-8d4f-4a77-9c1e-2f3b4c5d6e7f';
const OTHER = '6c1f3d2b-9e5a-4b88-8d2f-3a4b5c6d7e8f';
const USER = '0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';

interface Seen {
  sql: string;
  values?: unknown[];
}

interface World {
  ssoRequired?: boolean;
  user?: { two_factor: boolean } | null;
  waiting?: number;
  recent?: number;
  found?: { id: string; tenant_id: string; site_id: string }[];
  /** Crawl ids another sign-in claimed first. */
  raced?: string[];
}

/** A pool for both pool.query and transactions, answering from `world`. */
function fakePool(world: World) {
  const seen: Seen[] = [];
  const answer = (sql: string, values?: unknown[]) => {
    seen.push({ sql, values });
    if (sql.includes('FROM tenant_domains'))
      return world.ssoRequired
        ? [
            {
              tenant_id: TENANT,
              name: 'State',
              sso_required: true,
              provider_id: 'state',
              enabled: true,
            },
          ]
        : [];
    if (sql.includes('FROM auth."user"')) return world.user ? [world.user] : [];
    if (sql.includes('count(*)::int AS n FROM free_crawls'))
      return [{ n: world.waiting ?? 0 }];
    if (sql.includes('FROM auth.verification'))
      return [{ n: world.recent ?? 1 }];
    if (sql.startsWith('SELECT id, tenant_id, site_id FROM free_crawls'))
      return world.found ?? [];
    if (sql.includes('UPDATE free_crawls')) {
      return (world.raced ?? []).includes(String(values?.[0]))
        ? []
        : [{ id: values?.[0] }];
    }
    return [];
  };
  const client = {
    query: async (sql: string, values?: unknown[]) => ({
      rows: answer(sql, values),
    }),
    release: () => undefined,
  };
  return {
    seen,
    pool: {
      query: client.query,
      connect: async () => client,
    } as unknown as pg.Pool,
  };
}

describe('who may get a sign-in link', () => {
  it('sends one to an address with a crawl waiting for it', async () => {
    const { pool, seen } = fakePool({ user: null, waiting: 1 });
    expect(await mayGetLink(pool, ' Dean@College.edu ')).toEqual({
      allowed: true,
    });
    // The waiting crawls are looked up by the address, in lower case.
    expect(
      seen.find((s) => s.sql.startsWith('SELECT set_config'))?.values
    ).toEqual(['app.lookup_domain', 'college.edu']);
    expect(seen.map((s) => s.values)).toContainEqual([
      'app.claim_email',
      'dean@college.edu',
    ]);
  });

  it('sends one to an existing account without two-step sign-in', async () => {
    const { pool } = fakePool({ user: { two_factor: false } });
    expect((await mayGetLink(pool, 'sam@example.edu')).allowed).toBe(true);
  });

  it('refuses strangers, two-step accounts, SSO-only domains and floods', async () => {
    expect(await mayGetLink(fakePool({}).pool, 'who@example.edu')).toEqual({
      allowed: false,
      reason: 'no_account',
    });
    expect(
      (
        await mayGetLink(
          fakePool({ user: { two_factor: true } }).pool,
          'a@b.edu'
        )
      ).reason
    ).toBe('two_factor');
    expect(
      (
        await mayGetLink(
          fakePool({ ssoRequired: true, waiting: 1 }).pool,
          'a@state.edu'
        )
      ).reason
    ).toBe('sso_required');
    const flood = fakePool({ waiting: 1, recent: LINKS_PER_WINDOW + 1 });
    expect((await mayGetLink(flood.pool, 'a@b.edu')).reason).toBe('too_many');
    const third = fakePool({ waiting: 1, recent: LINKS_PER_WINDOW });
    expect((await mayGetLink(third.pool, 'a@b.edu')).allowed).toBe(true);
  });
});

describe('sending the link', () => {
  const verify =
    'https://app.example/api/auth/magic-link/verify?token=abc&callbackURL=%2Fdashboard';

  it('mails our button page, not the verify URL a scanner would spend', async () => {
    const sent: unknown[] = [];
    const env = {
      ENVIRONMENT: 'prod',
      EMAIL: { send: async (m: unknown) => void sent.push(m) },
      EMAIL_FROM: 'notices@mail.example',
    } as unknown as Env;
    const result = await sendLink(
      env,
      fakePool({ waiting: 1 }).pool,
      'dean@college.edu',
      verify
    );
    expect(result.sent).toBe(true);
    const mail = sent[0] as { to: string[]; text: string; subject: string };
    expect(mail.to).toEqual(['dean@college.edu']);
    expect(mail.subject).toBe('Your sign-in link for Make PDF Accessible');
    expect(mail.text).toContain(
      'https://app.example/sign-in/link?token=abc&callbackURL=%2Fdashboard'
    );
    expect(mail.text).not.toContain('magic-link/verify');
  });

  it('sends nothing to someone who may not have one', async () => {
    const sent: unknown[] = [];
    const env = {
      ENVIRONMENT: 'prod',
      EMAIL: { send: async (m: unknown) => void sent.push(m) },
      EMAIL_FROM: 'notices@mail.example',
    } as unknown as Env;
    const result = await sendLink(env, fakePool({}).pool, 'x@y.edu', verify);
    expect(result).toMatchObject({ sent: false, reason: 'no_account' });
    expect(sent).toEqual([]);
  });

  it('moves only the path of the link, and labels nonprod mail', () => {
    expect(linkPageUrl(verify)).toBe(
      'https://app.example/sign-in/link?token=abc&callbackURL=%2Fdashboard'
    );
    expect(linkMail('a@b.edu', 'https://x', 'dev').subject).toMatch(/^\[dev\]/);
  });

  it('signs in from a button, never on page load', () => {
    const page = signInLinkPage();
    expect(page).toContain("addEventListener('click'");
    expect(page).toContain("'/api/auth/magic-link/verify?'");
    expect(page).toContain('name="referrer" content="no-referrer"');
  });
});

describe('claiming by e-mail', () => {
  it('makes the person owner of every crawl waiting for the address', async () => {
    const { pool, seen } = fakePool({
      found: [
        { id: 'f1', tenant_id: TENANT, site_id: 's1' },
        { id: 'f2', tenant_id: OTHER, site_id: 's2' },
      ],
      raced: ['f2'],
    });
    const claimed = await claimByEmail(pool, USER, 'Dean@College.edu');
    expect(claimed).toEqual([{ tenantId: TENANT, siteId: 's1' }]);
    const settings = seen
      .filter((s) => s.sql.startsWith('SELECT set_config'))
      .map((s) => s.values);
    expect(settings).toContainEqual(['app.claim_email', 'dean@college.edu']);
    expect(settings).toContainEqual(['app.tenant_id', TENANT]);
    expect(settings).toContainEqual(['app.user_id', USER]);
    const memberships = seen.filter((s) =>
      s.sql.includes('INSERT INTO memberships')
    );
    // Only the crawl this sign-in claimed gives a membership.
    expect(memberships).toHaveLength(1);
    expect(memberships[0]?.sql).toContain("'owner'");
  });

  it('claims nothing for something that is not an address', async () => {
    const { pool, seen } = fakePool({});
    expect(await claimByEmail(pool, USER, 'nobody')).toEqual([]);
    expect(seen).toEqual([]);
  });
});
