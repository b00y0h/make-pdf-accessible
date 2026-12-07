import { describe, expect, it } from 'vitest';
import {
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
  summarise,
} from '../src/inventory.ts';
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
