import { describe, expect, it } from 'vitest';
import {
  CSV_COLUMNS,
  type ConformanceRow,
  csvLine,
  isReportPath,
  totals,
  validatorResult,
} from '../src/reports.ts';

const row = (over: Partial<ConformanceRow>): ConformanceRow => ({
  document_id: 'd1',
  title: 'Catalog',
  document_status: 'remediated',
  job_id: 'j1',
  job_status: 'completed',
  profile: 'pdf_ua1_standard',
  page_count: 10,
  failed_pages: [],
  validation: { status: 'run', compliant: true, failed_rules: 0 },
  open_review: 0,
  manifest_sha256: 'a'.repeat(64),
  completed_at: '2026-12-10T00:00:00Z',
  ...over,
});

describe('conformance report', () => {
  it("states the validator's own result, never a score", () => {
    expect(validatorResult(row({}))).toBe('Passed');
    expect(
      validatorResult(
        row({
          validation: { status: 'run', compliant: false, failed_rules: 1 },
        })
      )
    ).toBe('Failed 1 rule');
    expect(validatorResult(row({ validation: { status: 'not_run' } }))).toBe(
      'Not run'
    );
    expect(validatorResult(row({ validation: null }))).toBe('Not run');
  });

  it('adds up documents, pages, review and evidence', () => {
    const t = totals([
      row({}),
      row({
        document_status: 'verified',
        validation: { status: 'run', compliant: false, failed_rules: 3 },
        open_review: 2,
        manifest_sha256: null,
        job_status: 'partial',
      }),
      row({ validation: null, page_count: null }),
    ]);
    expect(t).toMatchObject({
      documents: 3,
      pages: 20,
      passed: 1,
      failed_validation: 1,
      not_validated: 1,
      verified: 1,
      open_review: 2,
      partial: 1,
      with_evidence: 2,
    });
  });

  it('writes one safe CSV line per document', () => {
    const line = csvLine(
      row({ title: '=HYPERLINK("x")', failed_pages: [3, 7] })
    );
    expect(line.split(',').length).toBeGreaterThanOrEqual(CSV_COLUMNS.length);
    expect(line).toContain(`"'=HYPERLINK(""x"")"`);
    expect(line).toContain('3 7');
  });

  it('routes only its own paths', () => {
    expect(isReportPath('/v1/reports/conformance.csv')).toBe(true);
    expect(isReportPath('/v1/reportsx')).toBe(false);
  });
});
