import { beforeEach, describe, expect, it, vi } from 'vitest';

// The site routes run through handleInventory with the database, the session check and the
// crawler replaced by small fakes (as in review-run.test.ts). requirePermission stays real.
const fake = vi.hoisted(() => ({
  events: [] as string[],
  queries: [] as { sql: string; params: unknown[] }[],
  preference: 'rules' as string | null,
  permissions: ['inventory:read', 'inventory:write'] as string[],
  crawler: [] as { path: string; body: Record<string, unknown> }[],
  crawlerAnswers: [] as Response[],
  applied: { matched: 0, added: 0 },
  // rows an inventory item query answers, with the joined document and publication columns
  itemRows: [] as Record<string, unknown>[],
}));

vi.mock('../src/db.ts', async (original) => ({
  ...(await original<typeof import('../src/db.ts')>()),
  withTenant: async (
    _env: unknown,
    _tenant: string,
    fn: (tx: unknown) => unknown
  ) => {
    fake.events.push('tx:begin');
    const tx = {
      async query(sql: string, params: unknown[] = []) {
        fake.queries.push({ sql, params });
        if (fake.preference === null) return [];
        const set = /output_preference = \$(\d+)/.exec(sql);
        if (sql.startsWith('UPDATE sites') && set)
          fake.preference = params[Number(set[1]) - 1] as string;
        if (/FROM sites|UPDATE sites/.test(sql))
          return [{ id: params[0], output_preference: fake.preference }];
        if (/FROM inventory_items/.test(sql)) return fake.itemRows;
        return [];
      },
    };
    const result = await fn(tx);
    fake.events.push('tx:end');
    return result;
  },
}));
vi.mock('../src/auth.ts', async (original) => ({
  ...(await original<typeof import('../src/auth.ts')>()),
  authenticate: async () => ({
    kind: 'session',
    tenantId: '22222222-2222-4222-8222-222222222222',
    userId: '44444444-4444-4444-8444-444444444444',
    permissions: fake.permissions,
  }),
}));
vi.mock('../src/imports.ts', async (original) => ({
  ...(await original<typeof import('../src/imports.ts')>()),
  applyImport: async () => ({
    import_id: '66666666-6666-4666-8666-666666666666',
    urls: fake.applied.matched + fake.applied.added,
    ...fake.applied,
  }),
}));
vi.mock('../src/crawl.ts', async (original) => ({
  ...(await original<typeof import('../src/crawl.ts')>()),
  callCrawler: async (_env: unknown, path: string, init: RequestInit) => {
    fake.events.push('crawler');
    fake.crawler.push({
      path,
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    });
    return (
      fake.crawlerAnswers.shift() ??
      Response.json({ items: 3, decided: 2, next_after: null })
    );
  },
}));

import {
  OUTPUT_PREFERENCES,
  REMEDIATION_FILTERS,
  csvField,
  decodeCursor,
  encodeCursor,
  isInventoryPath,
  itemsQuery,
  matchInventoryRoute,
  normaliseBaseUrl,
  parseHosts,
  planCsvLine,
  planPdfBody,
  handleInventory,
  remediationOf,
  summarise,
} from '../src/inventory.ts';
import type { Env } from '../src/env.ts';
import { HttpError } from '../src/api.ts';
import { isCrawlPath } from '../src/crawls.ts';

const SITE = '5b0e2c1a-8d4f-4a77-9c1e-2f3b4c5d6e7f';
const ITEM = '0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';

describe('inventory routes', () => {
  it('matches each route', () => {
    expect(matchInventoryRoute('GET', '/v1/sites')).toEqual({
      kind: 'sites',
      method: 'GET',
    });
    expect(matchInventoryRoute('POST', '/v1/sites')).toEqual({
      kind: 'sites',
      method: 'POST',
    });
    expect(matchInventoryRoute('GET', `/v1/sites/${SITE}`)).toEqual({
      kind: 'site',
      siteId: SITE,
    });
    expect(matchInventoryRoute('GET', `/v1/sites/${SITE}/inventory`)).toEqual({
      kind: 'items',
      siteId: SITE,
    });
    expect(matchInventoryRoute('GET', `/v1/sites/${SITE}/triage`)?.kind).toBe(
      'triage'
    );
    expect(matchInventoryRoute('GET', `/v1/sites/${SITE}/plan.csv`)?.kind).toBe(
      'plan'
    );
    expect(matchInventoryRoute('GET', `/v1/sites/${SITE}/plan.pdf`)?.kind).toBe(
      'plan_pdf'
    );
    expect(matchInventoryRoute('GET', `/v1/inventory/items/${ITEM}`)).toEqual({
      kind: 'item',
      itemId: ITEM,
    });
    expect(
      matchInventoryRoute('POST', `/v1/inventory/items/${ITEM}/decisions`)
    ).toEqual({ kind: 'decisions', itemId: ITEM, method: 'POST' });
    expect(matchInventoryRoute('DELETE', `/v1/sites/${SITE}`)).toBeNull();
    expect(matchInventoryRoute('POST', `/v1/sites/${SITE}/triage`)).toBeNull();
  });

  it('leaves the crawl and jobs routes alone', () => {
    expect(isInventoryPath('/v1/sites')).toBe(true);
    expect(isInventoryPath(`/v1/sites/${SITE}/plan.csv`)).toBe(true);
    expect(isInventoryPath(`/v1/sites/${SITE}/plan.pdf`)).toBe(true);
    expect(isInventoryPath(`/v1/sites/${SITE}/crawls`)).toBe(false);
    expect(isCrawlPath(`/v1/sites/${SITE}/crawls`)).toBe(true);
    expect(isInventoryPath('/v1/jobs')).toBe(false);
  });
});

describe('site URLs', () => {
  it('normalises like the API service', () => {
    expect(normaliseBaseUrl(' HTTPS://WWW.Example.EDU/docs/ ')).toBe(
      'https://www.example.edu/docs'
    );
    expect(normaliseBaseUrl('http://example.edu:8080')).toBe(
      'http://example.edu:8080'
    );
    expect(() => normaliseBaseUrl('ftp://example.edu')).toThrow();
    expect(() => normaliseBaseUrl('https://u:p@example.edu')).toThrow();
    expect(() => normaliseBaseUrl('not a url')).toThrow();
  });
});

describe('cursor', () => {
  it('round-trips, with nulls ordered last', () => {
    const c = encodeCursor({ priority: null, page_count: null, id: ITEM });
    expect(decodeCursor(c)).toEqual([6, -1, ITEM]);
    expect(
      decodeCursor(encodeCursor({ priority: 1, page_count: 40, id: ITEM }))
    ).toEqual([1, 40, ITEM]);
  });

  it('decodes the API service encoding', () => {
    // base64.urlsafe_b64encode(json.dumps([2, 12, ITEM]).encode()).rstrip("=")
    const python = Buffer.from(
      JSON.stringify([2, 12, ITEM]).replace(/,/g, ', ')
    ).toString('base64url');
    expect(decodeCursor(python)).toEqual([2, 12, ITEM]);
  });

  it('refuses junk', () => {
    expect(() => decodeCursor('!!')).toThrow(/cursor/);
    expect(() =>
      decodeCursor(Buffer.from('[1,2,"x"]').toString('base64url'))
    ).toThrow();
  });
});

describe('itemsQuery', () => {
  it('filters, searches and pages with bound values only', () => {
    const cursor = encodeCursor({ priority: 2, page_count: 5, id: ITEM });
    const q = itemsQuery({
      siteId: SITE,
      decision: 'remediate_pdf',
      q: "50%_off'",
      cursor,
      limit: 10,
    });
    expect(q.values).toEqual([
      SITE,
      'remediate_pdf',
      "%50\\%\\_off'%",
      2,
      5,
      ITEM,
      11,
    ]);
    expect(q.text).not.toContain("'");
    expect(q.text).toContain('decision = $2');
    expect(q.text).toContain('LIMIT $7');
  });

  it('filters undecided items and refuses unknown decisions', () => {
    expect(
      itemsQuery({ siteId: SITE, decision: 'none', limit: 5 }).text
    ).toContain('decision IS NULL');
    expect(() =>
      itemsQuery({ siteId: SITE, decision: 'nope', limit: 5 })
    ).toThrow();
  });
});

describe('summarise', () => {
  it('totals by decision and prices on the plan', () => {
    const s = summarise(
      [
        {
          decision: 'remediate_pdf',
          proposal: null,
          items: 3,
          pages: 30,
          unknown_pages: 0,
        },
        {
          decision: 'review',
          proposal: 'convert_html',
          items: 1,
          pages: 10,
          unknown_pages: 0,
        },
        {
          decision: 'review',
          proposal: null,
          items: 2,
          pages: 4,
          unknown_pages: 1,
        },
        {
          decision: 'delete',
          proposal: null,
          items: 5,
          pages: 50,
          unknown_pages: 0,
        },
        {
          decision: null,
          proposal: null,
          items: 2,
          pages: 0,
          unknown_pages: 2,
        },
      ],
      'campus'
    );
    expect(s.items).toBe(13);
    expect(s.pages).toBe(94);
    expect(s.by_decision.remediate_pdf!.estimated_cost_cents).toBe(1650);
    expect(s.by_decision.review).toMatchObject({
      items: 3,
      pages: 14,
      estimated_cost_cents: 550,
    });
    expect(s.by_decision.delete!.estimated_cost_cents).toBe(0);
    expect(s.by_decision.none!.unknown_pages).toBe(2);
    expect(s.estimated_cost_cents).toBe(2200);
    expect(s.estimated_manual_cost_cents).toBe(40 * 500);
  });
});

describe('plan CSV', () => {
  it('quotes and defuses spreadsheet formulas', () => {
    expect(csvField('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField(null)).toBe('');
    expect(csvField(new Date('2026-12-07T00:00:00Z'))).toBe(
      '2026-12-07T00:00:00.000Z'
    );
  });

  it('writes one priced line per item', () => {
    const line = planCsvLine(
      {
        id: ITEM,
        url: 'https://example.edu/a.pdf',
        title: 'Catalog, 2026',
        page_count: 12,
        decision: 'convert_html',
        proposal: null,
        priority: 1,
        rule_id: 'R-HTML-01',
        rationale: 'Long text',
        decided_by: 'rules',
        owner: null,
        views_90d: 40,
        last_seen_at: null,
      },
      'team'
    );
    expect(line).toBe(
      'https://example.edu/a.pdf,"Catalog, 2026",12,convert_html,,1,R-HTML-01,Long text,rules,10.80,,40,'
    );
  });
});

describe('planPdfBody', () => {
  it('sends the totals, the site and each row priced on the plan', () => {
    const summary = summarise(
      [
        {
          decision: 'remediate_pdf',
          proposal: null,
          items: 2,
          pages: 10,
          unknown_pages: 0,
        },
      ],
      'team'
    );
    const body = planPdfBody(
      { base_url: 'https://example.edu', name: null, id: SITE },
      'team',
      '2027-04-26',
      summary,
      [
        {
          id: ITEM,
          url: 'https://example.edu/a.pdf',
          title: 'A',
          page_count: 4,
          decision: 'remediate_pdf',
          proposal: null,
          priority: 1,
          rule_id: 'R-1',
          rationale: 'why',
          decided_by: 'rules',
          owner: 'Registrar',
          views_90d: 3,
          last_seen_at: null,
        },
      ],
      new Date('2026-12-07T00:00:00Z')
    );
    expect(body).toMatchObject({
      site: { base_url: 'https://example.edu', name: null },
      plan: 'team',
      generated_at: '2026-12-07T00:00:00.000Z',
      compliance_date: '2027-04-26',
      totals: { items: 2, pages: 10 },
      by_decision: { remediate_pdf: { items: 2, pages: 10 } },
    });
    const rows = body['rows'] as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({
      url: 'https://example.edu/a.pdf',
      pages: 4,
      owner: 'Registrar',
    });
    expect(rows[0]!['estimated_cost_cents']).toBe(
      (summary.estimated_cost_cents / 10) * 4
    );
    expect(body['totals']).not.toHaveProperty('by_decision');
  });
});

describe('owned and excluded hosts', () => {
  it('takes host names, or URLs reduced to their host', () => {
    expect(
      parseHosts(
        [
          ' WCQuakers-my.SharePoint.com ',
          'https://app.box.com/s/x',
          'app.box.com',
        ],
        'owned_hosts'
      )
    ).toEqual(['wcquakers-my.sharepoint.com', 'app.box.com']);
    expect(parseHosts([], 'excluded_hosts')).toEqual([]);
  });

  it('refuses anything that is not a list of host names', () => {
    expect(() => parseHosts('box.com', 'owned_hosts')).toThrow(/list/);
    expect(() => parseHosts(['not a host'], 'owned_hosts')).toThrow(
      /not a host name/
    );
    expect(() => parseHosts([42], 'owned_hosts')).toThrow(/not a host name/);
    expect(() =>
      parseHosts(
        Array.from({ length: 51 }, (_, i) => `h${i}.example.com`),
        'owned_hosts'
      )
    ).toThrow(/at most 50/);
  });
});

describe("a site's output preference (ADR-0005 per-site override)", () => {
  const TENANT = '22222222-2222-4222-8222-222222222222';
  const env = { CRAWLER_URL: 'http://crawler.test' } as unknown as Env;

  beforeEach(() => {
    fake.events = [];
    fake.queries = [];
    fake.preference = 'rules';
    fake.permissions = ['inventory:read', 'inventory:write'];
    fake.crawler = [];
    fake.crawlerAnswers = [];
  });

  const patch = (body: unknown, on: Env = env) =>
    handleInventory(
      new Request(`https://api.test/v1/sites/${SITE}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      on
    );
  const updates = () =>
    fake.queries.filter((q) => q.sql.startsWith('UPDATE sites'));
  const refused = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(HttpError);
    return error as HttpError;
  };

  it('lists the three values', () => {
    expect(OUTPUT_PREFERENCES).toEqual([
      'rules',
      'convert_html',
      'remediate_pdf',
    ]);
  });

  it.each(['convert_html', 'remediate_pdf', 'rules'])(
    'PATCH stores %s',
    async (value) => {
      fake.preference = value === 'rules' ? 'convert_html' : 'rules';
      const response = await patch({ output_preference: value });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        site: { output_preference: string };
      };
      expect(body.site.output_preference).toBe(value);
      const [update] = updates();
      expect(update?.sql).toMatch(/SET output_preference = \$2 WHERE id = \$1/);
      expect(update?.params).toEqual([SITE, value]);
      expect(update?.sql).toMatch(/RETURNING[\s\S]*output_preference/);
    }
  );

  it.each([['html'], ['RULES'], [''], [null], [5], [true], [['rules']]])(
    'PATCH answers 400 for %j',
    async (value) => {
      const error = await refused(patch({ output_preference: value }));
      expect([error.status, error.errorCode]).toEqual([
        400,
        'INVALID_OUTPUT_PREFERENCE',
      ]);
      expect(fake.queries).toEqual([]);
      expect(fake.crawler).toEqual([]);
    }
  );

  it('PATCH needs inventory:write', async () => {
    fake.permissions = ['inventory:read'];
    const error = await refused(patch({ output_preference: 'convert_html' }));
    expect([error.status, error.errorCode]).toEqual([403, 'FORBIDDEN']);
    expect(error.message).toContain('inventory:write');
    expect(fake.queries).toEqual([]);
    expect(fake.crawler).toEqual([]);
  });

  it('names output_preference when there is nothing to change', async () => {
    const error = await refused(patch({}));
    expect([error.status, error.errorCode]).toEqual([400, 'NOTHING_TO_CHANGE']);
    expect(error.message).toContain('output_preference');
  });

  it('GET /v1/sites/:id and /v1/sites return the value', async () => {
    fake.preference = 'remediate_pdf';
    const one = await handleInventory(
      new Request(`https://api.test/v1/sites/${SITE}`),
      env
    );
    expect(
      ((await one.json()) as { site: { output_preference: string } }).site
        .output_preference
    ).toBe('remediate_pdf');
    const all = await handleInventory(
      new Request('https://api.test/v1/sites'),
      env
    );
    expect(all.status).toBe(200);
    const selects = fake.queries.filter((q) => /FROM sites/.test(q.sql));
    expect(selects).toHaveLength(2);
    for (const q of selects)
      expect(q.sql).toMatch(
        /^SELECT[\s\S]*\boutput_preference\b[\s\S]*FROM sites/
      );
  });

  it('a change re-triages the site through /triage-batch after the update commits', async () => {
    const response = await patch({ output_preference: 'convert_html' });
    expect(response.status).toBe(200);
    // the old value is read, under a row lock, in the same transaction as the update
    const [read] = fake.queries;
    expect(read?.sql).toMatch(
      /SELECT output_preference FROM sites WHERE id = \$1 FOR UPDATE/
    );
    expect(fake.crawler).toEqual([
      {
        path: '/triage-batch',
        body: { tenant_id: TENANT, site_id: SITE, limit: 1000 },
      },
    ]);
    expect(fake.events).toEqual(['tx:begin', 'tx:end', 'crawler']);
    expect(await response.json()).toMatchObject({
      site: { output_preference: 'convert_html' },
      triage: { items: 3, decided: 2, complete: true },
    });
  });

  it('pages through the site with next_after', async () => {
    fake.crawlerAnswers = [
      Response.json({ items: 1000, decided: 10, next_after: ITEM }),
      Response.json({ items: 5, decided: 1, next_after: null }),
    ];
    const response = await patch({ output_preference: 'remediate_pdf' });
    expect(fake.crawler.map((c) => c.body.after)).toEqual([undefined, ITEM]);
    expect(await response.json()).toMatchObject({
      triage: { items: 1005, decided: 11, complete: true },
    });
  });

  it('sends at most IMPORT_TRIAGE_PAGES pages', async () => {
    fake.crawlerAnswers = Array.from({ length: 30 }, () =>
      Response.json({ items: 1000, decided: 0, next_after: ITEM })
    );
    const response = await patch({ output_preference: 'remediate_pdf' });
    expect(fake.crawler).toHaveLength(25);
    expect(await response.json()).toMatchObject({
      triage: { items: 25_000, complete: false },
    });
  });

  it.each([
    ['the same value', { output_preference: 'rules' }],
    ['other fields only', { name: 'Main site', status: 'paused' }],
  ])('%s does not re-triage', async (_label, body) => {
    const response = await patch(body);
    expect(response.status).toBe(200);
    expect(fake.crawler).toEqual([]);
    expect(((await response.json()) as { triage: unknown }).triage).toBeNull();
    expect(updates()).toHaveLength(1);
  });

  it('does not re-triage without a crawler', async () => {
    const response = await patch(
      { output_preference: 'convert_html' },
      {} as unknown as Env
    );
    expect(response.status).toBe(200);
    expect(fake.crawler).toEqual([]);
    expect(fake.preference).toBe('convert_html');
  });

  it('a crawler failure still answers 200 with the stored site', async () => {
    fake.crawlerAnswers = [new Response('boom', { status: 500 })];
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await patch({ output_preference: 'convert_html' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      site: { output_preference: 'convert_html' },
      triage: { items: 0, decided: 0, complete: false },
    });
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('counts nothing from a crawler error, even one with a JSON body', async () => {
    fake.crawlerAnswers = [
      Response.json(
        { items: 5, decided: 5, next_after: null },
        { status: 500 }
      ),
    ];
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await patch({ output_preference: 'convert_html' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      triage: { items: 0, decided: 0, complete: false },
    });
    expect(error).toHaveBeenCalledWith(
      'triage after a preference change failed',
      expect.any(Error)
    );
    error.mockRestore();
  });

  it('a missing site is 404 and nothing is re-triaged', async () => {
    fake.preference = null;
    const error = await refused(patch({ output_preference: 'convert_html' }));
    expect(error.status).toBe(404);
    expect(fake.crawler).toEqual([]);
  });
});

describe('an import re-triages the site through the shared helper', () => {
  const env = { CRAWLER_URL: 'http://crawler.test' } as unknown as Env;

  beforeEach(() => {
    fake.events = [];
    fake.queries = [];
    fake.preference = 'rules';
    fake.permissions = ['inventory:read', 'inventory:write'];
    fake.crawler = [];
    fake.crawlerAnswers = [];
  });

  const post = () =>
    handleInventory(
      new Request(`https://api.test/v1/sites/${SITE}/imports?kind=csv`, {
        method: 'POST',
        body: 'url,views\nhttps://www.example.edu/a.pdf,4\n',
      }),
      env
    );

  it.each([[{ matched: 1, added: 0 }], [{ matched: 0, added: 1 }]])(
    're-triages after an import that touched documents (%j)',
    async (applied) => {
      fake.applied = applied;
      const response = await post();
      expect(response.status).toBe(201);
      expect(fake.crawler).toEqual([
        {
          path: '/triage-batch',
          body: {
            tenant_id: '22222222-2222-4222-8222-222222222222',
            site_id: SITE,
            limit: 1000,
          },
        },
      ]);
      expect(fake.events).toEqual(['tx:begin', 'tx:end', 'crawler']);
      expect(await response.json()).toMatchObject({
        import: {
          ...applied,
          triage: { items: 3, decided: 2, complete: true },
        },
      });
    }
  );

  it('does not re-triage when the import matched nothing', async () => {
    fake.applied = { matched: 0, added: 0 };
    const response = await post();
    expect(response.status).toBe(201);
    expect(fake.crawler).toEqual([]);
    expect(
      ((await response.json()) as { import: { triage: unknown } }).import.triage
    ).toBeNull();
  });
});

describe('remediation status after publish-back (ADR-0005 U2)', () => {
  const DOC = '77777777-7777-4777-8777-777777777777';
  const JOB = '88888888-8888-4888-8888-888888888888';
  const PUB_JOB = '99999999-9999-4999-8999-999999999999';
  const PAGE_URL = 'https://www.example.edu/catalog/';
  const VERIFIED = '2026-12-09T10:00:00.000Z';
  const env = {} as unknown as Env;

  /** The joined columns for an item whose document has `status`, published or not. */
  const joined = (status: string | null, published = false) => ({
    doc_id: status === null ? null : DOC,
    doc_status: status,
    doc_job_id: status === null ? null : JOB,
    pub_job_id: published ? PUB_JOB : null,
    pub_url: published ? PAGE_URL : null,
    pub_verified_at: published ? VERIFIED : null,
  });
  const itemRow = (
    status: string | null,
    published = false,
    id = ITEM,
    priority = 1
  ) => ({
    id,
    site_id: SITE,
    url: 'https://www.example.edu/a.pdf',
    sha256: 'a'.repeat(64),
    title: 'Catalog',
    page_count: 12,
    decision: 'remediate_pdf',
    priority,
    document_id: null,
    ...joined(status, published),
  });

  const remediated = {
    status: 'remediated',
    document_id: DOC,
    job_id: JOB,
    publication_url: null,
    verified_at: null,
  };
  const published = {
    status: 'published',
    document_id: DOC,
    job_id: PUB_JOB,
    publication_url: PAGE_URL,
    verified_at: VERIFIED,
  };

  beforeEach(() => {
    fake.events = [];
    fake.queries = [];
    fake.preference = 'rules';
    fake.permissions = ['inventory:read'];
    fake.itemRows = [];
  });

  const list = async (qs = '') => {
    const response = await handleInventory(
      new Request(`https://api.test/v1/sites/${SITE}/inventory${qs}`),
      env
    );
    return {
      response,
      body: (await response.json()) as {
        items: Record<string, unknown>[];
        next_cursor: string | null;
      },
    };
  };
  const one = async () => {
    const response = await handleInventory(
      new Request(`https://api.test/v1/inventory/items/${ITEM}`),
      env
    );
    return {
      response,
      body: (await response.json()) as { item: Record<string, unknown> },
    };
  };
  const itemSql = () =>
    fake.queries.filter((q) => /FROM inventory_items/.test(q.sql));
  /** The SQL on one line, so the checks don't depend on its layout. */
  const flat = (sql: string) => sql.replace(/\s+/g, ' ').trim();

  it.each([
    ['inventoried', null],
    ['queued', 'in_progress'],
    ['processing', 'in_progress'],
    ['remediated', 'remediated'],
    ['verified', 'remediated'],
    ['partial', null],
    ['failed', null],
    ['exempt', null],
  ])('a %s document without a verified publication is %s', (status, want) => {
    const r = remediationOf(joined(status));
    if (want === null) expect(r).toBeNull();
    else
      expect(r).toEqual({
        status: want,
        document_id: DOC,
        job_id: JOB,
        publication_url: null,
        verified_at: null,
      });
  });

  it.each([
    'inventoried',
    'queued',
    'processing',
    'remediated',
    'verified',
    'partial',
    'failed',
    'exempt',
  ])('a %s document with a verified publication is published', (status) => {
    expect(remediationOf(joined(status, true))).toEqual(published);
  });

  it('an item with no matching document has no remediation', () => {
    expect(remediationOf(joined(null))).toBeNull();
  });

  it('AC-1: the list answers remediated for a remediated document', async () => {
    fake.itemRows = [itemRow('remediated')];
    const { response, body } = await list();
    expect(response.status).toBe(200);
    expect(body.items[0]!.remediation).toEqual(remediated);
    // the raw joined columns stay inside the Worker
    for (const key of Object.keys(joined('remediated', true)))
      expect(body.items[0]).not.toHaveProperty(key);
    expect(body.items[0]).toMatchObject({
      id: ITEM,
      decision: 'remediate_pdf',
    });
  });

  it('AC-1: one item answers remediated for a remediated document', async () => {
    fake.itemRows = [itemRow('remediated')];
    const { response, body } = await one();
    expect(response.status).toBe(200);
    expect(body.item.remediation).toEqual(remediated);
    expect(body.item).not.toHaveProperty('doc_status');
    const [sent] = itemSql();
    expect(sent?.params).toEqual([ITEM]);
    expect(sent?.sql).toMatch(/WHERE inventory_items\.id = \$1/);
  });

  it('AC-2: a verified publication makes the item published, on both routes', async () => {
    fake.itemRows = [itemRow('remediated', true)];
    expect((await list()).body.items[0]!.remediation).toEqual(published);
    expect((await one()).body.item.remediation).toEqual(published);
  });

  it('AC-3: no matching document answers remediation null, on both routes', async () => {
    fake.itemRows = [itemRow(null)];
    const listed = (await list()).body.items[0]!;
    expect(listed).toHaveProperty('remediation', null);
    const single = (await one()).body.item;
    expect(single).toHaveProperty('remediation', null);
  });

  it("AC-3: the joins keep to the item's own tenant, on both routes", async () => {
    fake.itemRows = [itemRow(null)];
    await list();
    await one();
    const sent = itemSql();
    expect(sent).toHaveLength(2);
    for (const { sql } of sent.map((q) => ({ sql: flat(q.sql) }))) {
      // the document: this tenant's, by document_id, else by sha256
      expect(sql).toContain('FROM documents d');
      expect(sql).toContain('d.tenant_id = inventory_items.tenant_id');
      expect(sql).toContain(
        'd.id = inventory_items.document_id OR (inventory_items.document_id IS NULL AND d.sha256 = inventory_items.sha256)'
      );
      // its newest verified publication, of the same tenant
      expect(sql).toContain('FROM publications p');
      expect(sql).toContain('p.tenant_id = d.tenant_id');
      expect(sql).toContain('p.document_id = d.id');
      expect(sql).toContain('p.verified_at IS NOT NULL');
      expect(sql).toContain('ORDER BY p.verified_at DESC, p.id DESC LIMIT 1');
      expect(sql).not.toContain("'");
    }
  });

  it('AC-1/AC-2: the joined columns come from the right document and publication columns, on both routes', async () => {
    fake.itemRows = [itemRow(null)];
    await list();
    await one();
    const sent = itemSql();
    expect(sent).toHaveLength(2);
    for (const { sql } of sent.map((q) => ({ sql: flat(q.sql) }))) {
      // the status and job come from the document; the page and job from the publication
      for (const column of [
        'd.id AS doc_id',
        'd.status AS doc_status',
        'd.current_job_id AS doc_job_id',
        'p.job_id AS pub_job_id',
        'p.target_url AS pub_url',
        'p.verified_at AS pub_verified_at',
      ])
        expect(sql).toContain(column);
      expect(sql).toContain(
        'SELECT p.job_id, p.target_url, p.verified_at FROM publications p'
      );
      // and reach the outer row, beside the item columns
      for (const column of [
        'r.doc_id',
        'r.doc_status',
        'r.doc_job_id',
        'r.pub_job_id',
        'r.pub_url',
        'r.pub_verified_at',
      ])
        expect(sql).toMatch(
          new RegExp(`^SELECT [^()]*\\b${column.replace('.', '\\.')}\\b`)
        );
    }
  });

  it('pages on the item columns, with the joined columns dropped', async () => {
    const SECOND = '1c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
    fake.itemRows = [
      itemRow('remediated', false, ITEM, 1),
      itemRow('queued', false, SECOND, 2),
    ];
    const { body } = await list('?limit=1');
    expect(body.items).toHaveLength(1);
    expect(body.next_cursor).toBe(
      encodeCursor({ priority: 1, page_count: 12, id: ITEM })
    );
  });

  it('lists the four filter values', () => {
    expect(REMEDIATION_FILTERS).toEqual([
      'published',
      'remediated',
      'in_progress',
      'none',
    ]);
  });

  it('AC-4: ?remediation=published selects verified publications only', () => {
    const q = itemsQuery({ siteId: SITE, remediation: 'published', limit: 5 });
    expect(q.text).toMatch(/AND r\.pub_verified_at IS NOT NULL\s/);
    expect(q.values).toEqual([SITE, 6]);
  });

  it.each([
    ['remediated', ['remediated', 'verified']],
    ['in_progress', ['queued', 'processing']],
  ])('AC-4: ?remediation=%s binds the document statuses', (value, states) => {
    const q = itemsQuery({ siteId: SITE, remediation: value, limit: 5 });
    expect(q.text).toContain(
      'r.pub_verified_at IS NULL AND r.doc_status = ANY($2)'
    );
    expect(q.values).toEqual([SITE, states, 6]);
    expect(q.text).not.toContain("'");
  });

  it('AC-4: ?remediation=none keeps items with no document or another status', () => {
    const q = itemsQuery({ siteId: SITE, remediation: 'none', limit: 5 });
    expect(q.text).toContain(
      'r.pub_verified_at IS NULL AND (r.doc_status IS NULL OR NOT (r.doc_status = ANY($2)))'
    );
    expect(q.values).toEqual([
      SITE,
      ['remediated', 'verified', 'queued', 'processing'],
      6,
    ]);
  });

  it('AC-4: the filter sits with the others and before the cursor', () => {
    const cursor = encodeCursor({ priority: 2, page_count: 5, id: ITEM });
    const q = itemsQuery({
      siteId: SITE,
      decision: 'convert_html',
      remediation: 'in_progress',
      cursor,
      limit: 3,
    });
    expect(q.values).toEqual([
      SITE,
      'convert_html',
      ['queued', 'processing'],
      2,
      5,
      ITEM,
      4,
    ]);
    expect(q.text).toContain('r.doc_status = ANY($3)');
    expect(q.text).toContain('LIMIT $7');
  });

  it('AC-4: no filter adds no condition', () => {
    const q = itemsQuery({ siteId: SITE, limit: 5 });
    const outer = q.text.slice(q.text.indexOf(') r ON true'));
    expect(outer).toMatch(
      /WHERE site_id = \$1 AND removed_at IS NULL\s+ORDER BY/
    );
    expect(q.values).toEqual([SITE, 6]);
  });

  it.each(['bogus', 'PUBLISHED', 'verified'])(
    'AC-4: ?remediation=%s answers 400',
    async (value) => {
      expect(() =>
        itemsQuery({ siteId: SITE, remediation: value, limit: 5 })
      ).toThrow(HttpError);
      const error = await list(`?remediation=${value}`).then(
        () => null,
        (e: unknown) => e as HttpError
      );
      expect([error?.status, error?.errorCode]).toEqual([
        400,
        'INVALID_REMEDIATION',
      ]);
      expect(itemSql()).toEqual([]);
    }
  );

  it('AC-4: the route passes ?remediation= to the query', async () => {
    fake.itemRows = [itemRow('remediated', true)];
    const { body } = await list('?remediation=published');
    expect(body.items.map((i) => i.remediation)).toEqual([published]);
    const [sent] = itemSql();
    expect(sent?.sql).toMatch(/AND r\.pub_verified_at IS NOT NULL\s/);
    expect(sent?.params).toEqual([SITE, 51]);
  });
});
