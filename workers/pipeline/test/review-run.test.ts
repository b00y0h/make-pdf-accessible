// The review run of the `remediate` Workflow (remediate.ts reviewRun), with the database,
// R2, the pipeline Container and the Workflow step replaced by small fakes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TENANT = '22222222-2222-4222-8222-222222222222';
const JOB = '11111111-1111-4111-8111-111111111111';
const DOC = '33333333-3333-4333-8333-333333333333';
const USER = '44444444-4444-4444-8444-444444444444';
const SHA = 'a'.repeat(64);
const RECIPE = 'b'.repeat(64);
const PREFIX = `${TENANT}/artifacts/${SHA}/${RECIPE}/`;
const FIRST_MANIFEST = 'c'.repeat(64);

interface Query {
  sql: string;
  params: unknown[];
}
const state = {
  queries: [] as Query[],
  items: [] as Record<string, unknown>[],
  pack: { manifest_sha256: FIRST_MANIFEST, revision: 1 } as Record<
    string,
    unknown
  > | null,
  pipeline: [] as { path: string; body: Record<string, unknown> }[],
  objects: new Map<string, Uint8Array>(),
  // The finished job the review run loads; each test may change it.
  job: { status: 'completed', output_key: `${PREFIX}output.pdf` },
};
const BUILDER = '9.9.9';

const tx = {
  async query(sql: string, params: unknown[] = []) {
    state.queries.push({ sql, params });
    if (sql.includes('FROM review_items WHERE job_id')) return state.items;
    if (sql.includes('evidence_retention_years')) return [{ years: 3 }];
    if (sql.includes('FROM jobs j')) {
      return [
        {
          id: JOB,
          ...state.job,
          page_count: 4,
          failed_pages: [],
          validation: { status: 'run', compliant: true, report_key: 'r' },
        },
      ];
    }
    if (sql.includes('FROM evidence_packs WHERE job_id'))
      return state.pack ? [state.pack] : [];
    return [];
  },
};

vi.mock('../src/db.ts', () => ({
  withTenant: async (_env: unknown, _t: string, fn: (t: unknown) => unknown) =>
    fn(tx),
}));
vi.mock('../src/objectkeys.ts', () => ({
  sealed: () => ({
    async get(key: string) {
      const body = state.objects.get(key);
      return body
        ? {
            arrayBuffer: async () => body.buffer,
            json: async () =>
              JSON.parse(new TextDecoder().decode(body)) as unknown,
          }
        : null;
    },
    async put(key: string, body: Uint8Array) {
      state.objects.set(key, new Uint8Array(body));
    },
  }),
}));
vi.mock('../src/pipeline.ts', async (original) => ({
  ...(await original<typeof import('../src/pipeline.ts')>()),
  callPipeline: async (_env: unknown, path: string, init: RequestInit) => {
    // The page builder receives the PDF's bytes, not JSON, and its title and lang in the query.
    if (path.startsWith('/export-html')) {
      const pdf = new TextDecoder().decode(init.body as ArrayBuffer);
      state.pipeline.push({ path, body: { pdf } });
      return Response.json({
        html: `<!doctype html><html><body>${pdf}</body></html>`,
        builder_version: BUILDER,
        headings: 1,
        tables: 0,
        figures: 2,
        links: 0,
        figures_without_alt: 0,
      });
    }
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    state.pipeline.push({ path, body });
    if (path === '/apply-review') {
      const changes = body.changes as { element_ref: string; alt: string }[];
      // The bytes carry the edits and the file they were applied to.
      const source = Buffer.from(String(body.pdf_b64), 'base64').toString();
      return Response.json({
        pdf_b64: Buffer.from(
          `%PDF reviewed:${changes.map((c) => c.alt).join('|')} from ${source}`
        ).toString('base64'),
        applied: changes
          .map((c) => c.element_ref)
          .filter((r) => r !== 'page:9/figure:1'),
        missing: changes
          .map((c) => c.element_ref)
          .filter((r) => r === 'page:9/figure:1'),
      });
    }
    if (path === '/evidence') {
      return Response.json({
        evidence_prefix: `${TENANT}/evidence/x/revisions/2/`,
        manifest_sha256: 'd'.repeat(64),
        signing_key: 'local:test',
        signature_alg: 'RSASSA_PKCS1_V1_5_SHA_256',
        retain_until: '2029-12-10T00:00:00Z',
      });
    }
    return new Response('{}', { status: 404 });
  },
}));

const { RemediateWorkflow } = await import('../src/remediate.ts');

const step = {
  async do<T>(_name: string, a: unknown, b?: unknown): Promise<T> {
    const fn = (typeof a === 'function' ? a : b) as (ctx: {
      attempt: number;
    }) => Promise<T>;
    return fn({ attempt: 1 });
  },
};

function item(
  ref: string,
  status: string,
  resolution: Record<string, unknown> | null,
  at = '2026-12-10T10:00:00.000Z'
) {
  return {
    element_ref: ref,
    kind: 'alt_text',
    status,
    resolution,
    resolved_by: USER,
    resolved_at: new Date(at),
  };
}

async function run(
  options: {
    profile?: string;
    title?: string | null;
    lang?: string | null;
    env?: Record<string, unknown>;
  } = {}
) {
  const workflow = new RemediateWorkflow({} as never, {} as never);
  (workflow as unknown as { env: unknown }).env = {
    EVIDENCE_ENABLED: '1',
    JOB_EVENTS: { send: async () => {} },
    ...options.env,
  };
  return workflow.run(
    {
      payload: {
        jobId: JOB,
        tenantId: TENANT,
        documentId: DOC,
        sha256: SHA,
        recipe: RECIPE,
        profile: options.profile ?? 'pdf_ua1_standard',
        tier: 'campus',
        title: options.title === undefined ? 'Catalog' : options.title,
        lang: options.lang ?? null,
        review: { revision: 2 },
      },
    } as never,
    step as never
  );
}

describe('review run', () => {
  beforeEach(() => {
    state.queries = [];
    state.pipeline = [];
    state.pack = { manifest_sha256: FIRST_MANIFEST, revision: 1 };
    state.job = { status: 'completed', output_key: `${PREFIX}output.pdf` };
    state.objects = new Map([
      [`${PREFIX}output.pdf`, new TextEncoder().encode('%PDF first')],
    ]);
  });

  it('writes edits into a new file and signs a revision of the pack', async () => {
    state.items = [
      item('page:1/figure:1', 'approved', { action: 'approve' }),
      item(
        'page:2/figure:1',
        'edited',
        { action: 'edit', alt: 'Enrollment chart.', decorative: false },
        '2026-12-10T10:05:00.000Z'
      ),
      item('page:9/figure:1', 'edited', {
        action: 'edit',
        alt: '',
        decorative: true,
      }),
    ];
    const result = await run();
    expect(result).toMatchObject({
      status: 'reviewed',
      revision: 2,
      applied: 1,
      missing: ['page:9/figure:1'],
      evidence: 'run',
    });

    const apply = state.pipeline.find((c) => c.path === '/apply-review')!;
    expect(apply.body.changes).toEqual([
      {
        element_ref: 'page:2/figure:1',
        alt: 'Enrollment chart.',
        decorative: false,
      },
      { element_ref: 'page:9/figure:1', alt: '', decorative: true },
    ]);
    const reviewedKey = `${PREFIX}reviewed/${JOB}/2/output.pdf`;
    expect(new TextDecoder().decode(state.objects.get(reviewedKey))).toBe(
      '%PDF reviewed:Enrollment chart.| from %PDF first'
    );
    // The first file, which the cache shares, is left as it was.
    expect(
      new TextDecoder().decode(state.objects.get(`${PREFIX}output.pdf`))
    ).toBe('%PDF first');

    const evidence = state.pipeline.find((c) => c.path === '/evidence')!.body;
    const review = evidence.review as Record<string, unknown>;
    expect(review).toMatchObject({
      revision: 2,
      supersedes: FIRST_MANIFEST,
      items_total: 3,
      verified_by: USER,
      verified_at: '2026-12-10T10:05:00.000Z',
    });
    const decisions = review.decisions as Record<string, unknown>[];
    expect(decisions.map((d) => [d.element_ref, d.action, d.applied])).toEqual([
      ['page:1/figure:1', 'approve', false],
      ['page:2/figure:1', 'edit', true],
      ['page:9/figure:1', 'edit', false],
    ]);
    expect((evidence.files as { path: string }[])[0]!.path).toBe(
      `reviewed/${JOB}/2/output.pdf`
    );

    const sql = state.queries.map((q) => q.sql).join('\n');
    expect(sql).toContain('INSERT INTO evidence_packs');
    const insert = state.queries.find((q) =>
      q.sql.includes('INSERT INTO evidence_packs')
    )!;
    expect(insert.params.slice(-2)).toEqual([2, FIRST_MANIFEST]);
    const output = state.queries.find((q) => q.sql.includes('SET output_key'))!;
    expect(output.params[1]).toBe(reviewedKey);
    // The job's status is never touched: it stays completed throughout.
    expect(sql).not.toMatch(/SET status/);
  });

  it('signs a revision without a new file when every answer is an approval', async () => {
    state.items = [item('page:1/figure:1', 'approved', { action: 'approve' })];
    const result = await run();
    expect(result).toMatchObject({ status: 'reviewed', applied: 0 });
    expect(state.pipeline.map((c) => c.path)).toEqual(['/evidence']);
    const evidence = state.pipeline[0]!.body;
    expect((evidence.files as { path: string }[])[0]!.path).toBe('output.pdf');
    expect(state.queries.some((q) => q.sql.includes('SET output_key'))).toBe(
      false
    );
  });

  it('stops when an item is open again or the revision exists', async () => {
    state.items = [item('page:1/figure:1', 'open', null)];
    expect(await run()).toMatchObject({ status: 'skipped' });
    state.items = [item('page:1/figure:1', 'approved', { action: 'approve' })];
    state.pack = { manifest_sha256: FIRST_MANIFEST, revision: 2 };
    expect(await run()).toMatchObject({ status: 'skipped' });
    expect(state.pipeline).toEqual([]);
  });
});

describe('review run of an html_first job', () => {
  const PAGE = `${PREFIX}reviewed/${JOB}/2/output.html`;
  const REPORT = `${PREFIX}reviewed/${JOB}/2/validator/html.json`;
  const text = (key: string) =>
    new TextDecoder().decode(state.objects.get(key));
  let validator: { url: string; headers: Headers; body: string }[];

  beforeEach(() => {
    state.queries = [];
    state.pipeline = [];
    state.pack = { manifest_sha256: FIRST_MANIFEST, revision: 1 };
    state.job = { status: 'completed', output_key: `${PREFIX}output.html` };
    const seed = (body: string) => new TextEncoder().encode(body);
    state.objects = new Map([
      [`${PREFIX}output.pdf`, seed('%PDF first')],
      [`${PREFIX}output.html`, seed('<html>first</html>')],
      [`${PREFIX}validator/html.json`, seed('{"first":true}')],
    ]);
    validator = [];
    vi.stubGlobal('fetch', async (url: URL | string, init: RequestInit) => {
      validator.push({
        url: String(url),
        headers: new Headers(init.headers),
        body: new TextDecoder().decode(init.body as ArrayBuffer),
      });
      return Response.json({
        validator: { name: 'axe-core+nu', version: '4.10/24.11' },
        compliant: true,
        failed_rules: 0,
      });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const html = (title?: string | null, lang?: string | null) =>
    run({
      profile: 'html_first',
      title,
      lang,
      env: {
        HTML_BUILDER_VERSION: BUILDER,
        VALIDATOR_URL: 'http://validator.test',
      },
    });
  const edited = () =>
    item(
      'page:2/figure:1',
      'edited',
      { action: 'edit', alt: 'Enrollment chart.', decorative: false },
      '2026-12-10T10:05:00.000Z'
    );

  it('rebuilds the page from the reviewed PDF and points the job at it', async () => {
    state.items = [
      item('page:1/figure:1', 'approved', { action: 'approve' }),
      edited(),
    ];
    const result = await html();
    expect(result).toMatchObject({
      status: 'reviewed',
      revision: 2,
      applied: 1,
      evidence: 'run',
    });

    // The edits go into the tagged PDF beside the page, not into the HTML.
    const apply = state.pipeline.find((c) => c.path === '/apply-review')!;
    expect(Buffer.from(String(apply.body.pdf_b64), 'base64').toString()).toBe(
      '%PDF first'
    );
    const reviewedPdf = '%PDF reviewed:Enrollment chart. from %PDF first';
    expect(text(`${PREFIX}reviewed/${JOB}/2/output.pdf`)).toBe(reviewedPdf);

    // The page is rebuilt from the reviewed PDF (AC-1).
    const exports = state.pipeline.filter((c) =>
      c.path.startsWith('/export-html')
    );
    expect(exports).toHaveLength(1);
    expect(exports[0]!.body.pdf).toBe(reviewedPdf);
    const query = new URLSearchParams(exports[0]!.path.split('?')[1]);
    expect(query.get('title')).toBe('Catalog');
    expect(query.has('lang')).toBe(false);
    expect(text(PAGE)).toContain('Enrollment chart.');
    const outputKey = state.queries.find((q) =>
      q.sql.includes('SET output_key')
    )!;
    expect(outputKey.params[1]).toBe(PAGE);

    // The shared cached artifact is never overwritten (AC-2).
    expect(text(`${PREFIX}output.html`)).toBe('<html>first</html>');
    expect(text(`${PREFIX}output.pdf`)).toBe('%PDF first');
    expect(text(`${PREFIX}validator/html.json`)).toBe('{"first":true}');

    // The page, not the PDF, goes to the HTML validator (AC-3).
    expect(validator).toHaveLength(1);
    expect(validator[0]!.url).toBe(
      'http://validator.test/validate?profile=html_first'
    );
    expect(validator[0]!.headers.get('content-type')).toBe(
      'text/html; charset=utf-8'
    );
    expect(validator[0]!.body).toBe(text(PAGE));
    expect(JSON.parse(text(REPORT))).toMatchObject({
      validator: { name: 'axe-core+nu' },
    });
    const summary = JSON.parse(String(outputKey.params[2])) as Record<
      string,
      unknown
    >;
    expect(summary).toMatchObject({
      status: 'run',
      compliant: true,
      validator: { name: 'axe-core+nu' },
      report_key: REPORT,
    });

    const evidence = state.pipeline.find((c) => c.path === '/evidence')!.body;
    expect(evidence.validation).toMatchObject({
      validator: { name: 'axe-core+nu' },
    });
    expect((evidence.files as { path: string }[]).map((f) => f.path)).toEqual([
      `reviewed/${JOB}/2/output.pdf`,
      `reviewed/${JOB}/2/output.html`,
      `reviewed/${JOB}/2/validator/html.json`,
    ]);
    // The job's status is never touched.
    expect(state.queries.map((q) => q.sql).join('\n')).not.toMatch(
      /SET status/
    );
  });

  it("passes the job's language to the builder when it has one", async () => {
    state.items = [edited()];
    await html('Catalog', 'fr');
    const exports = state.pipeline.filter((c) =>
      c.path.startsWith('/export-html')
    );
    expect(exports).toHaveLength(1);
    const query = new URLSearchParams(exports[0]!.path.split('?')[1]);
    expect(query.get('title')).toBe('Catalog');
    expect(query.get('lang')).toBe('fr');
  });

  it('lets the builder take the PDF title when the document has none', async () => {
    state.items = [edited()];
    await html(null);
    const paths = state.pipeline.map((c) => c.path);
    expect(paths.map((path) => path.split('?')[0])).toEqual([
      '/apply-review',
      '/export-html',
      '/evidence',
    ]);
    // Never the string "null", never a made-up title.
    const query = new URLSearchParams(paths[1]!.split('?')[1]);
    expect(query.has('title')).toBe(false);
    expect(query.has('lang')).toBe(false);
  });

  it('starts from the PDF beside a partial or already reviewed page', async () => {
    state.job = {
      status: 'partial',
      output_key: `${PREFIX}reviewed/${JOB}/1/output.html`,
    };
    state.objects.set(
      `${PREFIX}reviewed/${JOB}/1/output.pdf`,
      new TextEncoder().encode('%PDF earlier review')
    );
    state.items = [edited()];
    await html();
    expect(state.pipeline[0]!.path).toBe('/apply-review');
    expect(
      Buffer.from(String(state.pipeline[0]!.body.pdf_b64), 'base64').toString()
    ).toBe('%PDF earlier review');
    expect(text(PAGE)).toContain('Enrollment chart.');
    expect(text(`${PREFIX}output.html`)).toBe('<html>first</html>');
  });

  it('fails when the PDF beside the page is missing', async () => {
    state.objects.delete(`${PREFIX}output.pdf`);
    state.items = [edited()];
    await expect(html()).rejects.toMatchObject({
      errorCode: 'OUTPUT_MISSING',
    });
    expect(state.pipeline).toEqual([]);
  });

  it('keeps the page and signs a revision when there are no edits', async () => {
    state.items = [item('page:1/figure:1', 'approved', { action: 'approve' })];
    const result = await html();
    expect(result).toMatchObject({ status: 'reviewed', applied: 0 });
    expect(state.pipeline.map((c) => c.path)).toEqual(['/evidence']);
    expect(state.pipeline[0]!.body.files).toEqual([]);
    expect(validator).toEqual([]);
    expect(state.queries.some((q) => q.sql.includes('SET output_key'))).toBe(
      false
    );
    expect(state.objects.has(PAGE)).toBe(false);
    expect(text(`${PREFIX}output.html`)).toBe('<html>first</html>');
  });

  it('keeps the page when no edit reached the PDF', async () => {
    state.items = [
      item('page:9/figure:1', 'edited', {
        action: 'edit',
        alt: '',
        decorative: true,
      }),
    ];
    const result = await html();
    expect(result).toMatchObject({ applied: 0, missing: ['page:9/figure:1'] });
    expect(state.pipeline.map((c) => c.path)).toEqual([
      '/apply-review',
      '/evidence',
    ]);
    expect(validator).toEqual([]);
    expect(state.queries.some((q) => q.sql.includes('SET output_key'))).toBe(
      false
    );
    expect(state.objects.has(PAGE)).toBe(false);
  });
});
