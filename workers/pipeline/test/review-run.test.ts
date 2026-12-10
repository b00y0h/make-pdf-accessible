// The review run of the `remediate` Workflow (remediate.ts reviewRun), with the database,
// R2, the pipeline Container and the Workflow step replaced by small fakes.
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
};

const tx = {
  async query(sql: string, params: unknown[] = []) {
    state.queries.push({ sql, params });
    if (sql.includes('FROM review_items WHERE job_id')) return state.items;
    if (sql.includes('evidence_retention_years')) return [{ years: 3 }];
    if (sql.includes('FROM jobs j')) {
      return [
        {
          id: JOB,
          status: 'completed',
          output_key: `${PREFIX}output.pdf`,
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
            json: async () => ({ report: true }),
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
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    state.pipeline.push({ path, body });
    if (path === '/apply-review') {
      const changes = body.changes as { element_ref: string }[];
      return Response.json({
        pdf_b64: Buffer.from('%PDF reviewed').toString('base64'),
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

async function run() {
  const workflow = new RemediateWorkflow({} as never, {} as never);
  (workflow as unknown as { env: unknown }).env = {
    EVIDENCE_ENABLED: '1',
    JOB_EVENTS: { send: async () => {} },
  };
  return workflow.run(
    {
      payload: {
        jobId: JOB,
        tenantId: TENANT,
        documentId: DOC,
        sha256: SHA,
        recipe: RECIPE,
        profile: 'pdf_ua1_standard',
        tier: 'campus',
        title: 'Catalog',
        lang: null,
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
      '%PDF reviewed'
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
