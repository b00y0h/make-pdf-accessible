import { describe, expect, it } from '@jest/globals';
import { duration, modelRows, stageLabel, stageRows } from '@/lib/usage';

describe('usage helpers', () => {
  it('orders stages as the pipeline runs them', () => {
    const rows = stageRows([
      { stage: 'merge', meter: 'busy_ms', model: '', quantity: 1000 },
      { stage: 'tag', meter: 'pages', model: '', quantity: 4 },
      { stage: 'tag', meter: 'busy_ms', model: '', quantity: 9000 },
      { stage: 'job', meter: 'pages', model: '', quantity: 4 },
      { stage: 'describe', meter: 'figures', model: '', quantity: 2 },
      { stage: 'describe', meter: 'input_tokens', model: 'm', quantity: 50 },
    ]);
    expect(rows.map((r) => r.stage)).toEqual([
      'job',
      'tag',
      'describe',
      'merge',
    ]);
    expect(rows[1]).toMatchObject({ pages: 4, busyMs: 9000 });
    expect(rows[2]).toMatchObject({ items: 2, label: 'Alt text' });
  });

  it('groups tokens by stage and model', () => {
    expect(
      modelRows([
        { stage: 'qa', meter: 'input_tokens', model: 'm', quantity: 10 },
        { stage: 'qa', meter: 'output_tokens', model: 'm', quantity: 3 },
      ])
    ).toEqual([{ stage: 'qa', model: 'm', input: 10, output: 3 }]);
  });

  it('formats durations and labels', () => {
    expect(duration(12_400)).toBe('12 s');
    expect(duration(250_000)).toBe('4 min 10 s');
    expect(duration(7_500_000)).toBe('2 h 5 min');
    expect(stageLabel('compare_inhouse')).toBe('Engine comparison');
    expect(stageLabel('export_html')).toBe('HTML page');
  });
});
