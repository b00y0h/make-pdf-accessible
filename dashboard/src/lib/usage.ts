/** Usage meters (workers/pipeline/src/usage.ts), through the /api/pipeline proxy. */
import { call } from '@/lib/inventory';

export type Meter =
  | 'pages'
  | 'figures'
  | 'qa_elements'
  | 'busy_ms'
  | 'input_tokens'
  | 'output_tokens';

export interface UsageTotal {
  stage: string;
  meter: Meter;
  model: string;
  quantity: number;
}

export interface Usage {
  from: string;
  to: string;
  days: number;
  jobs: number;
  totals: UsageTotal[];
  by_day: { day: string; pages: number }[];
}

export const usageApi = {
  get: (days: number) => call<Usage>(`/v1/usage?days=${days}`),
};

/** Stages in pipeline order, in words a customer uses. */
export const STAGES: Record<string, string> = {
  job: 'Pages delivered',
  start: 'Start',
  split: 'Split into pages',
  ocr: 'Text recognition (OCR)',
  tag: 'Tagging',
  describe: 'Alt text',
  compare: 'Engine comparison',
  merge: 'Merge',
  qa: 'Structure check',
  export_html: 'HTML page',
  validate: 'Validation',
  evidence: 'Evidence pack',
  finish: 'Finish',
};

export function stageLabel(stage: string): string {
  if (STAGES[stage]) return STAGES[stage];
  if (stage.startsWith('compare_')) return STAGES.compare;
  return stage.replace(/_/g, ' ');
}

/** Milliseconds as "2 h 5 min", "4 min 10 s" or "12 s". */
export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export interface StageRow {
  stage: string;
  label: string;
  pages: number;
  items: number;
  busyMs: number;
}

/** One row per stage, in pipeline order (unknown stages last). */
export function stageRows(totals: readonly UsageTotal[]): StageRow[] {
  const rows = new Map<string, StageRow>();
  for (const t of totals) {
    if (t.meter === 'input_tokens' || t.meter === 'output_tokens') continue;
    const row = rows.get(t.stage) ?? {
      stage: t.stage,
      label: stageLabel(t.stage),
      pages: 0,
      items: 0,
      busyMs: 0,
    };
    if (t.meter === 'pages') row.pages += t.quantity;
    else if (t.meter === 'busy_ms') row.busyMs += t.quantity;
    else row.items += t.quantity;
    rows.set(t.stage, row);
  }
  const order = Object.keys(STAGES);
  const rank = (s: string) => {
    const i = order.indexOf(s.startsWith('compare_') ? 'compare' : s);
    return i === -1 ? order.length : i;
  };
  return [...rows.values()].sort(
    (a, b) => rank(a.stage) - rank(b.stage) || a.stage.localeCompare(b.stage)
  );
}

export interface ModelRow {
  model: string;
  stage: string;
  input: number;
  output: number;
}

export function modelRows(totals: readonly UsageTotal[]): ModelRow[] {
  const rows = new Map<string, ModelRow>();
  for (const t of totals) {
    if (t.meter !== 'input_tokens' && t.meter !== 'output_tokens') continue;
    const key = `${t.stage}|${t.model}`;
    const row = rows.get(key) ?? {
      model: t.model,
      stage: t.stage,
      input: 0,
      output: 0,
    };
    if (t.meter === 'input_tokens') row.input += t.quantity;
    else row.output += t.quantity;
    rows.set(key, row);
  }
  return [...rows.values()];
}
