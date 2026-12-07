import { describe, expect, it } from 'vitest';
import {
  type TimelineEvent,
  AI_ALT_TEXT_NOTICE,
  engineSummaries,
  maxPagesInFlight,
  pageAltText,
  pageInspections,
  pageOcr,
  pageRuns,
  reviewInspection,
  stepTimings,
  validationInspection,
} from '../src/inspection.ts';

let seq = 0;
const t0 = Date.parse('2026-12-06T12:00:00.000Z');
function ev(
  type: string,
  atMs: number,
  fields: Partial<TimelineEvent> = {}
): TimelineEvent {
  seq += 1;
  return {
    id: `e${seq}`,
    type,
    step: null,
    page_number: null,
    attempt: null,
    engine: null,
    duration_ms: null,
    error_code: null,
    detail: {},
    at: new Date(t0 + atMs).toISOString(),
    ...fields,
  };
}
const page = (
  type: string,
  atMs: number,
  n: number,
  attempt: number,
  more: Partial<TimelineEvent> = {}
) =>
  ev(type, atMs, {
    step: `page ${n}`,
    page_number: n,
    attempt,
    engine: 'fake',
    ...more,
  });

const run: TimelineEvent[] = [
  ev('step.started', 0, { step: 'split', attempt: 1 }),
  ev('step.finished', 200, { step: 'split', attempt: 1, duration_ms: 200 }),
  page('page.attempt', 210, 1, 1),
  page('page.attempt', 210, 2, 1),
  page('page.tagged', 300, 1, 1, {
    duration_ms: 90,
    detail: { engine_version: '0.1.0', struct_elements: 4 },
  }),
  page('page.attempt_failed', 320, 2, 1, {
    duration_ms: 110,
    error_code: 'FAULT_INJECTED',
    detail: { message: 'boom' },
  }),
  page('page.attempt', 2400, 2, 2),
  page('page.attempt_failed', 2450, 2, 2, { error_code: 'FAULT_INJECTED' }),
  page('page.failed', 2460, 2, 2, { error_code: 'FAULT_INJECTED' }),
  ev('step.started', 2500, { step: 'merge', attempt: 1 }),
  ev('step.failed', 2600, {
    step: 'merge',
    attempt: 1,
    error_code: 'MERGE_FAILED',
    detail: { message: 'bad page' },
  }),
  ev('step.started', 4600, { step: 'merge', attempt: 2 }),
  ev('step.finished', 4700, { step: 'merge', attempt: 2 }),
  ev('step.started', 4710, { step: 'validate', attempt: 1 }),
  ev('step.finished', 5710, {
    step: 'validate',
    attempt: 1,
    detail: { status: 'run' },
  }),
  ev('step.started', 5720, { step: 'evidence', attempt: 1 }),
  ev('step.finished', 5730, {
    step: 'evidence',
    attempt: 1,
    detail: { status: 'not_run' },
  }),
];

describe('stepTimings', () => {
  const steps = stepTimings(run, true);
  const byName = Object.fromEntries(steps.map((s) => [s.step, s]));

  it('keeps pipeline order', () => {
    expect(steps.map((s) => s.step)).toEqual([
      'split',
      'pages',
      'merge',
      'validate',
      'evidence',
      'finish',
    ]);
  });

  it('times a step across its retries', () => {
    expect(byName.split).toMatchObject({
      status: 'done',
      duration_ms: 200,
      attempts: 1,
    });
    expect(byName.merge).toMatchObject({
      status: 'done',
      attempts: 2,
      duration_ms: 2200,
    });
  });

  it('summarises the page fan-out', () => {
    expect(byName.pages).toMatchObject({
      status: 'done',
      duration_ms: 2460 - 210,
      attempts: 3,
      detail: { pages: 2, done: 2, failed: 1 },
    });
  });

  it('carries not_run and marks steps never reached', () => {
    expect(byName.validate!.detail).toEqual({ status: 'run' });
    expect(byName.evidence!.status).toBe('not_run');
    expect(byName.finish!.status).toBe('pending');
  });

  it('shows a failed attempt as running while the job is not done', () => {
    const partial = run.slice(0, 11);
    expect(stepTimings(partial, false)[2]).toMatchObject({
      step: 'merge',
      status: 'running',
      error_code: 'MERGE_FAILED',
    });
    expect(stepTimings(partial, true)[2]!.status).toBe('failed');
  });
});

describe('pages', () => {
  it('lists attempts per engine with their outcomes', () => {
    const [fake] = pageRuns(run, 2);
    expect(fake).toMatchObject({
      engine: 'fake',
      status: 'failed',
      error_code: 'FAULT_INJECTED',
    });
    expect(fake!.attempts.map((a) => a.outcome)).toEqual(['failed', 'failed']);
    expect(fake!.attempts[0]!.error_message).toBe('boom');
  });

  it('keeps one run per engine for side-by-side comparison', () => {
    const both = [
      ...run,
      page('page.attempt', 300, 1, 1, { engine: 'other' }),
      page('page.tagged', 500, 1, 1, { engine: 'other', duration_ms: 200 }),
    ];
    const runs = pageRuns(both, 1);
    expect(runs.map((r) => [r.engine, r.status, r.duration_ms])).toEqual([
      ['fake', 'succeeded', 90],
      ['other', 'succeeded', 200],
    ]);
    expect(runs[0]!.struct_elements).toBe(4);
  });

  it('joins page_tasks rows with their runs and links', () => {
    const pages = pageInspections(
      [
        {
          page_number: 1,
          status: 'succeeded',
          attempts: 1,
          engine_ms: 90,
          error_code: null,
          error_message: null,
          started_at: null,
          completed_at: null,
        },
        {
          page_number: 2,
          status: 'failed',
          attempts: 2,
          engine_ms: null,
          error_code: 'FAULT_INJECTED',
          error_message: 'boom',
          started_at: null,
          completed_at: null,
        },
      ],
      run,
      (n, tagged) => ({ source: `s${n}`, tagged: tagged ? `t${n}` : null })
    );
    expect(pages.map((p) => [p.page, p.retried, p.links.tagged])).toEqual([
      [1, false, 't1'],
      [2, true, null],
    ]);
  });

  it('counts pages in flight', () => {
    expect(maxPagesInFlight(run)).toBe(2);
  });
});

describe('validationInspection', () => {
  it('sorts rule failures and drops nothing it needs', () => {
    const v = validationInspection(
      { status: 'run', compliant: false, failed_rules: 2 },
      {
        validator: { name: 'veraPDF', version: '1.28' },
        flavour: 'ua1',
        compliant: false,
        passed_rules: 10,
        failed_rules: 2,
        passed_checks: 100,
        failed_checks: 7,
        failures: [
          {
            specification: 'ISO 14289-1:2014',
            clause: '7.1',
            test_number: 3,
            description: 'a',
            failed_checks: 1,
          },
          {
            specification: 'ISO 14289-1:2014',
            clause: '7.18.1',
            test_number: 2,
            description: 'b',
            failed_checks: 6,
          },
        ],
      }
    );
    expect(v.compliant).toBe(false);
    expect(v.failures.map((f) => f.clause)).toEqual(['7.18.1', '7.1']);
    expect(v.validator?.name).toBe('veraPDF');
  });

  it('reports not_run with its reason', () => {
    expect(
      validationInspection({ status: 'not_run', reason: 'no validator' }, null)
    ).toMatchObject({
      status: 'not_run',
      reason: 'no validator',
      failures: [],
    });
  });
});

describe('OCR and alt text', () => {
  const scanned: TimelineEvent[] = [
    ev('page.ocr', 100, {
      step: 'page 3 ocr',
      page_number: 3,
      attempt: 1,
      duration_ms: 2400,
      detail: {
        confidence: 0.62,
        words: 41,
        engine: 'ocrmypdf',
        engine_version: '17.15.1+tesseract-5.3.4',
        lang: 'eng',
        needs_review: true,
      },
    }),
    page('page.attempt', 2600, 3, 1),
    page('page.tagged', 2700, 3, 1, {
      detail: { engine_version: '0.1.0', struct_elements: 2 },
    }),
    ev('page.described', 2900, {
      step: 'page 3 describe',
      page_number: 3,
      attempt: 1,
      duration_ms: 150,
      detail: {
        mode: 'stub',
        model: 'stub',
        prompt_version: 'alt_text.v1',
        needs_review: 1,
        figures: [
          {
            element_ref: 'page:3/figure:1',
            status: 'described',
            alt: 'Placeholder alt text',
            decorative: false,
            long_description: null,
            confidence: 0,
            needs_review: true,
            source: 'stub',
            model: 'stub',
            crop: 'image',
            note: null,
          },
        ],
      },
    }),
    ev('page.ocr_skipped', 50, {
      page_number: 4,
      detail: { reason: 'tesseract is not installed' },
    }),
    ev('page.describe_failed', 60, {
      page_number: 4,
      error_code: 'DESCRIBER_MISMATCH',
      detail: { message: 'expected stub' },
    }),
  ];

  it('reads the OCR result of a page', () => {
    expect(pageOcr(scanned, 3)).toEqual({
      status: 'done',
      confidence: 0.62,
      words: 41,
      engine_version: '17.15.1+tesseract-5.3.4',
      lang: 'eng',
      needs_review: true,
      duration_ms: 2400,
      reason: null,
    });
    expect(pageOcr(scanned, 4)).toMatchObject({
      status: 'skipped',
      reason: 'tesseract is not installed',
    });
    expect(pageOcr(scanned, 5)).toBeNull();
  });

  it('reads the figures the describe step wrote', () => {
    const alt = pageAltText(scanned, 3);
    expect(alt?.status).toBe('done');
    expect(alt?.mode).toBe('stub');
    expect(alt?.figures).toHaveLength(1);
    expect(alt?.figures[0]).toMatchObject({
      element_ref: 'page:3/figure:1',
      needs_review: true,
      confidence: 0,
    });
    expect(pageAltText(scanned, 4)).toMatchObject({
      status: 'failed',
      error_code: 'DESCRIBER_MISMATCH',
      figures: [],
    });
  });

  it('keeps OCR and describe events out of the engine runs', () => {
    const runs = pageRuns(scanned, 3);
    expect(runs.map((r) => r.engine)).toEqual(['fake']);
    expect(runs[0]?.attempts).toHaveLength(1);
  });

  it('counts open review items and flags machine alt text', () => {
    const review = reviewInspection([
      {
        id: 'a',
        kind: 'alt_text',
        element_ref: 'page:3/figure:1',
        status: 'open',
        confidence: '0.0000',
        proposed: { source: 'stub', alt: 'x' },
      },
      {
        id: 'b',
        kind: 'ocr_page',
        element_ref: 'page:3',
        status: 'open',
        confidence: '0.6200',
        proposed: {},
      },
      {
        id: 'c',
        kind: 'alt_text',
        element_ref: 'page:9/figure:1',
        status: 'approved',
        confidence: null,
        proposed: { source: 'bedrock' },
      },
    ]);
    expect(review.open).toBe(2);
    expect(review.by_kind).toEqual({ alt_text: 1, ocr_page: 1 });
    expect(review.items[1]?.confidence).toBe(0.62);
    expect(review.notice).toBe(AI_ALT_TEXT_NOTICE);
    expect(reviewInspection([]).notice).toBeNull();
  });
});

describe('engine comparison', () => {
  const cmp = { compare: true };
  const compared: TimelineEvent[] = [
    page('page.attempt', 0, 1, 1),
    page('page.tagged', 100, 1, 1, {
      duration_ms: 100,
      detail: { engine_version: '0.1.0', struct_elements: 4 },
    }),
    page('page.attempt', 110, 1, 1, {
      engine: 'inhouse',
      step: 'page 1 compare inhouse',
      detail: cmp,
    }),
    page('page.attempt_failed', 150, 1, 1, {
      engine: 'inhouse',
      error_code: 'X',
      detail: { ...cmp, message: 'flaky' },
    }),
    page('page.attempt', 160, 1, 2, { engine: 'inhouse', detail: cmp }),
    page('page.tagged', 400, 1, 2, {
      engine: 'inhouse',
      duration_ms: 240,
      detail: {
        ...cmp,
        engine_version: '0.1.0+heuristic',
        struct_elements: 31,
      },
    }),
    ev('engine.compared', 900, {
      step: 'compare inhouse',
      engine: 'inhouse',
      detail: {
        pages: 1,
        failed_pages: [],
        validation: {
          status: 'run',
          compliant: false,
          failed_rules: 1,
          failed_checks: 2,
          failures: [
            {
              clause: '7.3',
              test_number: 1,
              description: 'alt',
              failed_checks: 2,
            },
          ],
        },
      },
    }),
  ];
  const row = {
    page_number: 1,
    status: 'succeeded',
    attempts: 1,
    engine_ms: 100,
    error_code: null,
    error_message: null,
    started_at: null,
    completed_at: null,
  };

  it('keeps comparison runs out of the job timings and retries', () => {
    const [p] = pageInspections([row], compared, (n) => ({
      source: `s${n}`,
      tagged: null,
    }));
    expect(p!.runs.map((r) => [r.engine, r.compare, r.status])).toEqual([
      ['fake', false, 'succeeded'],
      ['inhouse', true, 'succeeded'],
    ]);
    expect(p!.retried).toBe(false);
    expect(maxPagesInFlight(compared)).toBe(1);
    expect(stepTimings(compared, true)[1]!.attempts).toBe(1);
  });

  it('sums each engine up beside the main one', () => {
    const pages = pageInspections([row], compared, (n) => ({
      source: `s${n}`,
      tagged: null,
    }));
    const validation = validationInspection(
      { status: 'run', compliant: false, failed_rules: 3 },
      null
    );
    const engines = engineSummaries(
      pages,
      compared,
      { engine: 'fake', version: '0.1.0', validation },
      (e) => ({ output: `o-${e}`, validation: null })
    );
    expect(
      engines.map((e) => [e.engine, e.role, e.status, e.struct_elements])
    ).toEqual([
      ['fake', 'main', 'done', 4],
      ['inhouse', 'compare', 'done', 31],
    ]);
    expect(engines[1]!.engine_version).toBe('0.1.0+heuristic');
    expect(engines[1]!.validation).toMatchObject({
      compliant: false,
      failed_rules: 1,
    });
    expect(engines[1]!.validation!.failures[0]!.clause).toBe('7.3');
    expect(engines[0]!.validation!.failed_rules).toBe(3);
  });

  it('reports a comparison that could not merge', () => {
    const failed = [
      ...compared.slice(0, 6),
      ev('engine.compare_failed', 900, {
        engine: 'inhouse',
        error_code: 'MERGE_FAILED',
        detail: { message: 'bad tree' },
      }),
    ];
    const pages = pageInspections([row], failed, (n) => ({
      source: `s${n}`,
      tagged: null,
    }));
    const [, inhouse] = engineSummaries(
      pages,
      failed,
      {
        engine: 'fake',
        version: null,
        validation: validationInspection(null, null),
      },
      (e) => ({ output: e, validation: null })
    );
    expect(inhouse).toMatchObject({
      status: 'failed',
      error_code: 'MERGE_FAILED',
      error_message: 'bad tree',
      links: { output: null },
    });
  });
});
