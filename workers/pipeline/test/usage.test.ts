import { describe, expect, it } from 'vitest';
import type { JobEvent } from '../src/env.ts';
import { metersFrom, stageOf, windowDays } from '../src/usage.ts';

const event = (e: Partial<JobEvent>): JobEvent => ({
  id: crypto.randomUUID(),
  type: 'step.finished',
  job_id: 'job-1',
  tenant_id: 'tenant-1',
  at: '2026-12-17T00:00:00Z',
  ...e,
});

describe('stageOf', () => {
  it.each([
    ['split', 'split'],
    ['page 12 describe', 'describe'],
    ['page 3 ocr failed', 'ocr'],
    ['export html', 'export_html'],
    ['compare inhouse', 'compare_inhouse'],
    ['', 'other'],
  ])('%s is %s', (step, stage) => {
    expect(stageOf(step)).toBe(stage);
  });
});

describe('metersFrom', () => {
  it('adds up pages, busy time, figures, QA elements and tokens by stage', () => {
    const rows = metersFrom([
      event({ type: 'step.finished', step: 'merge', duration_ms: 1200 }),
      event({ type: 'step.failed', step: 'merge', duration_ms: 300 }),
      event({ type: 'page.tagged', step: 'page 1', duration_ms: 800 }),
      event({ type: 'page.tagged', step: 'page 2', duration_ms: 700 }),
      event({
        type: 'page.described',
        duration_ms: 2000,
        detail: {
          model: 'us.anthropic.claude-opus-5-5',
          usage: { input_tokens: 1500, output_tokens: 90 },
          figures: [{ status: 'described' }, { status: 'kept' }],
        },
      }),
      event({
        type: 'qa.scored',
        detail: {
          model: 'rules',
          elements: 12,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }),
      event({ type: 'job.completed', detail: { billable_pages: 2 } }),
      event({ type: 'step.started', step: 'merge' }),
    ]);
    const get = (stage: string, meter: string, model = '') =>
      rows.find(
        (r) => r.stage === stage && r.meter === meter && r.model === model
      )?.quantity;
    expect(get('merge', 'busy_ms')).toBe(1500);
    expect(get('tag', 'pages')).toBe(2);
    expect(get('tag', 'busy_ms')).toBe(1500);
    expect(get('describe', 'figures')).toBe(1);
    expect(
      get('describe', 'input_tokens', 'us.anthropic.claude-opus-5-5')
    ).toBe(1500);
    expect(
      get('describe', 'output_tokens', 'us.anthropic.claude-opus-5-5')
    ).toBe(90);
    expect(get('qa', 'qa_elements')).toBe(12);
    expect(get('job', 'pages')).toBe(2);
    // Zero quantities are not written.
    expect(rows.some((r) => r.quantity <= 0)).toBe(false);
    expect(
      rows.some((r) => r.stage === 'qa' && r.meter === 'input_tokens')
    ).toBe(false);
  });

  it('keeps jobs apart', () => {
    const rows = metersFrom([
      event({ type: 'page.tagged', job_id: 'a' }),
      event({ type: 'page.tagged', job_id: 'b' }),
    ]);
    expect(rows.map((r) => [r.jobId, r.quantity])).toEqual([
      ['a', 1],
      ['b', 1],
    ]);
  });
});

describe('windowDays', () => {
  it('defaults to 30 and refuses odd values', () => {
    expect(windowDays(new URLSearchParams())).toBe(30);
    expect(windowDays(new URLSearchParams('days=365'))).toBe(365);
    for (const bad of ['0', '401', '1.5', 'x'])
      expect(() => windowDays(new URLSearchParams(`days=${bad}`))).toThrow();
  });
});
