// The job inspection: everything about one job that a person debugging it needs, in one JSON
// shape (`GET /v1/jobs/:id/inspect`). The local console renders it today; the dashboard's job
// page is meant to read the same shape, so this file has no Worker imports and the builder
// is a pure function of rows and events.
//
// Pages carry `runs`, one per engine: the main engine's, then any comparison engine's
// (COMPARE_ENGINES), side by side. `engines` sums each engine up for the whole document.

export type StepName =
  | 'split'
  | 'pages'
  | 'merge'
  | 'validate'
  | 'evidence'
  | 'finish';

export const STEP_ORDER: readonly StepName[] = [
  'split',
  'pages',
  'merge',
  'validate',
  'evidence',
  'finish',
];

export interface TimelineEvent {
  id: string;
  type: string;
  step: string | null;
  page_number: number | null;
  attempt: number | null;
  engine: string | null;
  duration_ms: number | null;
  error_code: string | null;
  detail: Record<string, unknown>;
  at: string;
}

export interface StepTiming {
  step: StepName;
  status: 'pending' | 'running' | 'done' | 'failed' | 'not_run';
  started_at: string | null;
  finished_at: string | null;
  /** Wall time from the first attempt's start to the end. */
  duration_ms: number | null;
  attempts: number;
  error_code: string | null;
  error_message: string | null;
  /** validate/evidence: their own status (run, not_run, error); pages: counts. */
  detail: Record<string, unknown>;
}

export interface PageAttempt {
  attempt: number;
  started_at: string;
  outcome: 'running' | 'tagged' | 'failed';
  duration_ms: number | null;
  error_code: string | null;
  error_message: string | null;
}

/** One engine's run of one page. */
export interface PageRun {
  engine: string;
  /** A comparison engine's run (COMPARE_ENGINES): shown beside the main one, never merged. */
  compare: boolean;
  engine_version: string | null;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  attempts: PageAttempt[];
  /** Time of the attempt that succeeded, else the last one. */
  duration_ms: number | null;
  struct_elements: number | null;
  ocr_required: boolean | null;
  error_code: string | null;
  error_message: string | null;
}

export interface PageTaskRow {
  page_number: number;
  status: string;
  attempts: number;
  engine_ms: number | null;
  error_code: string | null;
  error_message: string | null;
  started_at: string | Date | null;
  completed_at: string | Date | null;
}

/** The OCR step of a page with no text layer. */
export interface PageOcr {
  status: 'running' | 'done' | 'skipped' | 'failed';
  confidence: number | null;
  words: number | null;
  engine_version: string | null;
  lang: string | null;
  needs_review: boolean;
  duration_ms: number | null;
  reason: string | null;
}

/** One figure's alt text, as the describe step reported it. */
export interface FigureInspection {
  element_ref: string;
  status: string;
  alt: string | null;
  decorative: boolean;
  long_description: string | null;
  confidence: number | null;
  needs_review: boolean;
  source: string;
  model: string | null;
  crop: string | null;
  note: string | null;
}

/** The describe step of a page. */
export interface PageAltText {
  status: 'done' | 'failed';
  mode: string | null;
  model: string | null;
  prompt_version: string | null;
  figures: FigureInspection[];
  duration_ms: number | null;
  error_code: string | null;
  error_message: string | null;
}

export interface PageInspection {
  page: number;
  status: string;
  attempts: number;
  retried: boolean;
  engine_ms: number | null;
  error_code: string | null;
  error_message: string | null;
  runs: PageRun[];
  ocr: PageOcr | null;
  alt_text: PageAltText | null;
  links: {
    source: string;
    tagged: string | null;
    ocr?: string | null;
    described?: string | null;
  };
}

/** A row of review_items: machine output waiting for a person (alt text, weak OCR). */
export interface ReviewItem {
  id: string;
  kind: string;
  element_ref: string;
  status: string;
  confidence: number | null;
  proposed: Record<string, unknown>;
}

/**
 * What the job's machine-written content needs from a person. Machine alt text is never
 * final until someone approves it (legal review register L10).
 */
export interface ReviewInspection {
  open: number;
  by_kind: Record<string, number>;
  items: ReviewItem[];
  notice: string | null;
}

export interface RuleFailure {
  specification: string;
  clause: string;
  test_number: number;
  description: string;
  failed_checks: number;
}

export interface ValidationInspection {
  status: string;
  reason: string | null;
  compliant: boolean | null;
  validator: { name: string; version: string } | null;
  flavour: string | null;
  passed_rules: number | null;
  failed_rules: number | null;
  passed_checks: number | null;
  failed_checks: number | null;
  failures: RuleFailure[];
}

export interface EvidenceCheck {
  /** False when the pipeline service could not be asked. */
  checked: boolean;
  ok: boolean | null;
  signature_valid: boolean | null;
  signature_alg: string | null;
  signing_key: string | null;
  files_checked: string[];
  files_mismatched: string[];
  files_missing: string[];
  /** Entries under artifacts/: compared with the objects in R2 by the Worker. */
  artifacts: {
    path: string;
    sha256: string;
    bytes: number;
    matches: boolean | null;
  }[];
  manifest: Record<string, unknown> | null;
  error: string | null;
}

export interface EvidenceInspection {
  status: 'run' | 'not_run';
  evidence_prefix: string | null;
  manifest_sha256: string | null;
  retain_until: string | null;
  check: EvidenceCheck | null;
}

export interface JobInspection {
  schema_version: 'job-inspection.v1';
  job: Record<string, unknown>;
  document: Record<string, unknown> | null;
  steps: StepTiming[];
  pages: PageInspection[];
  page_summary: {
    total: number;
    succeeded: number;
    failed: number;
    retried: number;
    max_in_flight: number;
  };
  events: TimelineEvent[];
  validation: ValidationInspection;
  evidence: EvidenceInspection;
  review: ReviewInspection;
  /** The main engine first, then each comparison engine, for the whole document. */
  engines: EngineSummary[];
  links: Record<string, string>;
}

/** One engine's result over the whole document. */
export interface EngineSummary {
  engine: string;
  engine_version: string | null;
  role: 'main' | 'compare';
  status: 'pending' | 'done' | 'failed';
  pages_tagged: number;
  pages_failed: number;
  struct_elements: number;
  /** Sum of the successful page runs' times. */
  tag_ms: number;
  validation: {
    status: string;
    reason: string | null;
    compliant: boolean | null;
    failed_rules: number | null;
    failed_checks: number | null;
    failures: {
      clause: string;
      test_number: number;
      description: string;
      failed_checks: number;
    }[];
  } | null;
  /** Fonts the merge embedded a same-width substitute for, and fonts it left for review. */
  fonts: EngineFonts | null;
  error_code: string | null;
  error_message: string | null;
  links: { output: string | null; validation: string | null };
}

export interface EngineFonts {
  substituted: { original: string; substitute: string }[];
  /** Width-fitted stand-ins: same layout, different letter shapes; for review. */
  fitted: { original: string; substitute: string }[];
  unembedded: string[];
}

function engineFonts(value: unknown): EngineFonts | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<EngineFonts>;
  return {
    substituted: Array.isArray(v.substituted) ? v.substituted : [],
    fitted: Array.isArray(v.fitted) ? v.fitted : [],
    unembedded: Array.isArray(v.unembedded) ? v.unembedded : [],
  };
}

export const AI_ALT_TEXT_NOTICE =
  'Alt text on this job was written by a machine. Every description needs a person to approve, edit or reject it before the document is final.';

const ms = (a: string, b: string): number =>
  Math.max(0, Date.parse(b) - Date.parse(a));

const str = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

/** Step timings from step.* and page.* events, in pipeline order. */
export function stepTimings(
  events: readonly TimelineEvent[],
  jobDone: boolean
): StepTiming[] {
  return STEP_ORDER.map((name): StepTiming => {
    if (name === 'pages') return pagesPhase(events);
    const mine = events.filter(
      (e) => e.step === name && e.type.startsWith('step.')
    );
    const started = mine.filter((e) => e.type === 'step.started');
    const last = mine.at(-1);
    const first = started[0];
    const base: StepTiming = {
      step: name,
      status: 'pending',
      started_at: first?.at ?? null,
      finished_at: null,
      duration_ms: null,
      attempts: started.length,
      error_code: null,
      error_message: null,
      detail: {},
    };
    if (!last) return base;
    if (last.type === 'step.finished') {
      const status = str(last.detail['status']);
      return {
        ...base,
        status: status === 'not_run' ? 'not_run' : 'done',
        finished_at: last.at,
        duration_ms: first ? ms(first.at, last.at) : last.duration_ms,
        detail: status ? { status } : {},
      };
    }
    if (last.type === 'step.failed') {
      return {
        ...base,
        // A failed attempt that the Workflow will retry still reads as running until the job ends.
        status: jobDone ? 'failed' : 'running',
        finished_at: jobDone ? last.at : null,
        duration_ms: first ? ms(first.at, last.at) : last.duration_ms,
        error_code: last.error_code,
        error_message: str(last.detail['message']),
      };
    }
    return { ...base, status: jobDone ? 'failed' : 'running' };
  });
}

/** An event of a comparison engine's run, which the job's own timings leave out. */
export const isCompare = (e: TimelineEvent): boolean =>
  e.detail['compare'] === true;

function pagesPhase(events: readonly TimelineEvent[]): StepTiming {
  const page = events.filter(
    (e) => e.type.startsWith('page.') && !isCompare(e)
  );
  const ends = page.filter(
    (e) => e.type === 'page.tagged' || e.type === 'page.failed'
  );
  const pages = new Set(page.map((e) => e.page_number));
  const done = new Set(ends.map((e) => e.page_number));
  const failed = new Set(
    page.filter((e) => e.type === 'page.failed').map((e) => e.page_number)
  );
  const first = page[0];
  const last = ends.at(-1);
  const finished = pages.size > 0 && done.size === pages.size;
  return {
    step: 'pages',
    status: !first ? 'pending' : finished ? 'done' : 'running',
    started_at: first?.at ?? null,
    finished_at: finished && last ? last.at : null,
    duration_ms: first && last ? ms(first.at, last.at) : null,
    attempts: page.filter((e) => e.type === 'page.attempt').length,
    error_code: null,
    error_message: null,
    detail: { pages: pages.size, done: done.size, failed: failed.size },
  };
}

/** Most page attempts running at once, from page.attempt and their outcomes. */
export function maxPagesInFlight(events: readonly TimelineEvent[]): number {
  const edges: [number, number][] = [];
  for (const e of events) {
    if (isCompare(e)) continue;
    if (e.type === 'page.attempt') edges.push([Date.parse(e.at), 1]);
    if (e.type === 'page.tagged' || e.type === 'page.attempt_failed')
      edges.push([Date.parse(e.at), -1]);
  }
  // Ends before starts at the same instant, so back-to-back attempts do not overlap.
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let now = 0;
  let max = 0;
  for (const [, delta] of edges) {
    now += delta;
    max = Math.max(max, now);
  }
  return max;
}

/** Events of the tag step; OCR and describe events have their own fields on the page. */
const TAG_EVENTS = new Set([
  'page.attempt',
  'page.tagged',
  'page.attempt_failed',
  'page.failed',
]);

/** One run per engine for a page, each with its attempts. */
export function pageRuns(
  events: readonly TimelineEvent[],
  page: number
): PageRun[] {
  const mine = events.filter(
    (e) => e.page_number === page && TAG_EVENTS.has(e.type)
  );
  const engines = [...new Set(mine.map((e) => e.engine ?? 'unknown'))];
  const compare = new Set(mine.filter(isCompare).map((e) => e.engine));
  engines.sort((a, b) => Number(compare.has(a)) - Number(compare.has(b)));
  return engines.map((engine): PageRun => {
    const own = mine.filter((e) => (e.engine ?? 'unknown') === engine);
    const attempts = own
      .filter((e) => e.type === 'page.attempt')
      .map((start): PageAttempt => {
        const end = own.find(
          (e) =>
            e.attempt === start.attempt &&
            (e.type === 'page.tagged' || e.type === 'page.attempt_failed')
        );
        return {
          attempt: start.attempt ?? 1,
          started_at: start.at,
          outcome: !end
            ? 'running'
            : end.type === 'page.tagged'
              ? 'tagged'
              : 'failed',
          duration_ms: end?.duration_ms ?? null,
          error_code: end?.error_code ?? null,
          error_message: end ? str(end.detail['message']) : null,
        };
      });
    const tagged = own.find((e) => e.type === 'page.tagged');
    const gaveUp = own.find((e) => e.type === 'page.failed');
    const lastAttempt = attempts.at(-1);
    return {
      engine,
      compare: compare.has(engine),
      engine_version: tagged ? str(tagged.detail['engine_version']) : null,
      status: tagged
        ? 'succeeded'
        : gaveUp
          ? 'failed'
          : attempts.length
            ? 'running'
            : 'pending',
      attempts,
      duration_ms: tagged?.duration_ms ?? lastAttempt?.duration_ms ?? null,
      struct_elements:
        typeof tagged?.detail['struct_elements'] === 'number'
          ? (tagged.detail['struct_elements'] as number)
          : null,
      ocr_required:
        typeof tagged?.detail['ocr_required'] === 'boolean'
          ? (tagged.detail['ocr_required'] as boolean)
          : null,
      error_code: gaveUp?.error_code ?? lastAttempt?.error_code ?? null,
      error_message: gaveUp
        ? str(gaveUp.detail['message'])
        : (lastAttempt?.error_message ?? null),
    };
  });
}

const num = (value: unknown): number | null =>
  typeof value === 'number' ? value : null;

/** The page's OCR step from page.ocr* events, or null when OCR did not run. */
export function pageOcr(
  events: readonly TimelineEvent[],
  page: number
): PageOcr | null {
  const mine = events.filter(
    (e) => e.page_number === page && e.type.startsWith('page.ocr')
  );
  const last = mine.at(-1);
  if (!last) return null;
  const d = last.detail;
  const status =
    last.type === 'page.ocr'
      ? 'done'
      : last.type === 'page.ocr_skipped'
        ? 'skipped'
        : 'failed';
  return {
    status,
    confidence: num(d['confidence']),
    words: num(d['words']),
    engine_version: str(d['engine_version']),
    lang: str(d['lang']),
    needs_review: d['needs_review'] === true,
    duration_ms: last.duration_ms,
    reason:
      status === 'done'
        ? null
        : (str(d['reason']) ?? str(d['message']) ?? last.error_code),
  };
}

/** The page's describe step from page.described / page.describe_failed events. */
export function pageAltText(
  events: readonly TimelineEvent[],
  page: number
): PageAltText | null {
  const last = events
    .filter(
      (e) =>
        e.page_number === page &&
        (e.type === 'page.described' || e.type === 'page.describe_failed')
    )
    .at(-1);
  if (!last) return null;
  const d = last.detail;
  const figures = Array.isArray(d['figures'])
    ? (d['figures'] as Record<string, unknown>[]).map(
        (f): FigureInspection => ({
          element_ref: String(f['element_ref']),
          status: String(f['status']),
          alt: str(f['alt']),
          decorative: f['decorative'] === true,
          long_description: str(f['long_description']),
          confidence: num(f['confidence']),
          needs_review: f['needs_review'] === true,
          source: String(f['source'] ?? ''),
          model: str(f['model']),
          crop: str(f['crop']),
          note: str(f['note']),
        })
      )
    : [];
  return {
    status: last.type === 'page.described' ? 'done' : 'failed',
    mode: str(d['mode']),
    model: str(d['model']),
    prompt_version: str(d['prompt_version']),
    figures,
    duration_ms: last.duration_ms,
    error_code: last.error_code,
    error_message: str(d['message']),
  };
}

export function reviewInspection(
  rows: readonly Record<string, unknown>[]
): ReviewInspection {
  const items = rows.map(
    (r): ReviewItem => ({
      id: String(r['id']),
      kind: String(r['kind']),
      element_ref: String(r['element_ref']),
      status: String(r['status']),
      // numeric columns come back from pg as strings.
      confidence:
        r['confidence'] === null || r['confidence'] === undefined
          ? null
          : Number(r['confidence']),
      proposed: (r['proposed'] as Record<string, unknown> | null) ?? {},
    })
  );
  const open = items.filter((i) => i.status === 'open');
  const byKind: Record<string, number> = {};
  for (const item of open) byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
  const machineAlt = items.some(
    (i) =>
      i.kind === 'alt_text' &&
      ['stub', 'bedrock'].includes(String(i.proposed['source']))
  );
  return {
    open: open.length,
    by_kind: byKind,
    items,
    notice: machineAlt ? AI_ALT_TEXT_NOTICE : null,
  };
}

export function pageInspections(
  rows: readonly PageTaskRow[],
  events: readonly TimelineEvent[],
  links: (page: number, tagged: boolean) => PageInspection['links']
): PageInspection[] {
  return rows.map((row) => {
    const runs = pageRuns(events, row.page_number);
    const tries = Math.max(
      row.attempts,
      ...runs.filter((r) => !r.compare).map((r) => r.attempts.length)
    );
    return {
      page: row.page_number,
      status: row.status,
      attempts: tries,
      retried: tries > 1,
      engine_ms: row.engine_ms,
      error_code: row.error_code,
      error_message: row.error_message,
      runs,
      ocr: pageOcr(events, row.page_number),
      alt_text: pageAltText(events, row.page_number),
      links: links(row.page_number, row.status === 'succeeded'),
    };
  });
}

/** The validator's stored result (validation.v1) without its raw report. */
export function validationInspection(
  summary: Record<string, unknown> | null,
  report: Record<string, unknown> | null
): ValidationInspection {
  const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);
  const failures = Array.isArray(report?.['failures'])
    ? (report['failures'] as RuleFailure[])
    : [];
  const validator = (report?.['validator'] ?? summary?.['validator']) as
    | { name: string; version: string }
    | undefined;
  return {
    status: str(summary?.['status']) ?? 'not_run',
    reason: str(summary?.['reason']),
    compliant:
      typeof report?.['compliant'] === 'boolean'
        ? (report['compliant'] as boolean)
        : typeof summary?.['compliant'] === 'boolean'
          ? (summary['compliant'] as boolean)
          : null,
    validator: validator ?? null,
    flavour: str(report?.['flavour']),
    passed_rules: num(report?.['passed_rules']),
    failed_rules: num(report?.['failed_rules'] ?? summary?.['failed_rules']),
    passed_checks: num(report?.['passed_checks']),
    failed_checks: num(report?.['failed_checks']),
    failures: [...failures].sort((a, b) => b.failed_checks - a.failed_checks),
  };
}

/**
 * Each engine's document-level result: the main engine from its page runs and the job's
 * validation, each comparison engine from its runs and its `engine.compared` event.
 */
export function engineSummaries(
  pages: readonly PageInspection[],
  events: readonly TimelineEvent[],
  main: {
    engine: string;
    version: string | null;
    validation: ValidationInspection;
    fonts?: unknown;
  },
  links: (engine: string, validated: boolean) => EngineSummary['links']
): EngineSummary[] {
  const runs = pages.flatMap((p) => p.runs);
  const names = [
    main.engine,
    ...new Set(runs.filter((r) => r.compare).map((r) => r.engine)),
  ];
  return names.map((engine, i): EngineSummary => {
    const own = runs.filter((r) => r.engine === engine);
    const ok = own.filter((r) => r.status === 'succeeded');
    const base = {
      engine,
      engine_version:
        ok.find((r) => r.engine_version)?.engine_version ??
        (i === 0 ? main.version : null),
      pages_tagged: ok.length,
      pages_failed: own.filter((r) => r.status === 'failed').length,
      struct_elements: ok.reduce((n, r) => n + (r.struct_elements ?? 0), 0),
      tag_ms: ok.reduce((n, r) => n + (r.duration_ms ?? 0), 0),
    };
    if (i === 0) {
      const v = main.validation;
      return {
        ...base,
        role: 'main',
        status: v.status === 'not_run' && !v.reason ? 'pending' : 'done',
        validation: {
          status: v.status,
          reason: v.reason,
          compliant: v.compliant,
          failed_rules: v.failed_rules,
          failed_checks: v.failed_checks,
          failures: v.failures.slice(0, 20).map((f) => ({
            clause: f.clause,
            test_number: f.test_number,
            description: f.description,
            failed_checks: f.failed_checks,
          })),
        },
        fonts: engineFonts(main.fonts),
        error_code: null,
        error_message: null,
        links: links(engine, false),
      };
    }
    const end = events
      .filter(
        (e) =>
          e.engine === engine &&
          (e.type === 'engine.compared' || e.type === 'engine.compare_failed')
      )
      .at(-1);
    const d = end?.detail ?? {};
    const v = (d['validation'] ?? null) as Record<string, unknown> | null;
    return {
      ...base,
      role: 'compare',
      status: !end
        ? 'pending'
        : end.type === 'engine.compared'
          ? 'done'
          : 'failed',
      validation: v
        ? {
            status: str(v['status']) ?? 'not_run',
            reason: str(v['reason']),
            compliant:
              typeof v['compliant'] === 'boolean' ? v['compliant'] : null,
            failed_rules: num(v['failed_rules']),
            failed_checks: num(v['failed_checks']),
            failures: Array.isArray(v['failures'])
              ? (v['failures'] as NonNullable<
                  EngineSummary['validation']
                >['failures'])
              : [],
          }
        : null,
      fonts: engineFonts(d['fonts']),
      error_code: end?.error_code ?? null,
      error_message: str(d['message']),
      links:
        end?.type === 'engine.compared'
          ? links(engine, v?.['status'] === 'run')
          : { output: null, validation: null },
    };
  });
}
