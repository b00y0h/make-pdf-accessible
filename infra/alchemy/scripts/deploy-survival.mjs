// Proves the standing rule that a deploy never breaks running work: a long remediation job
// started before `alchemy deploy` must carry on through it and finish, with no page failed
// and nothing started over (docs/LOCAL-PIPELINE.md, "Deploys never fail running work").
//
//   SMOKE_API_KEY=... node scripts/deploy-survival.mjs start  <pipeline-url>  # before deploy
//   SMOKE_API_KEY=... node scripts/deploy-survival.mjs finish <pipeline-url>  # after deploy
//   SMOKE_API_KEY=... node scripts/deploy-survival.mjs report <pipeline-url> <job-id>
//
// `start` uploads a PAGES-page PDF as the CI smoke tenant, waits until its pages are being
// worked on and writes SURVIVAL_JOB to $GITHUB_ENV. `finish` notes whether the job was still
// running when the deploy ended (if not, the check proves nothing and says so), then waits
// for it and fails unless it completed with every page done once.
import { appendFileSync } from 'node:fs';

const PAGES = Number(process.env.SURVIVAL_PAGES ?? 1500);
const TERMINAL = ['completed', 'partial', 'failed', 'cancelled'];

/** A PAGES-page PDF with one line of real text per page (so no page goes to OCR). */
export const longPdf = (pages) => {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    null, // the page tree, filled in below
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const kids = [];
  for (let n = 1; n <= pages; n++) {
    const text = `BT /F1 18 Tf 72 720 Td (Deploy survival check, page ${n} of ${pages}) Tj ET`;
    objects.push(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
    const contents = objects.length;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contents} 0 R >>`
    );
    kids.push(`${objects.length} 0 R`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`;
  let body = '%PDF-1.7\n';
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets)
    body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return body;
};

/** What went wrong with a job's pages: counts by stage and status, and the errors grouped. */
export const summarisePages = (pages) => {
  const byState = {};
  const errors = {};
  for (const p of pages) {
    const state = `${p.stage}/${p.status}`;
    byState[state] = (byState[state] ?? 0) + 1;
    if (p.error_code || p.error_message) {
      const key = `${p.error_code ?? '?'}: ${String(p.error_message ?? '').slice(0, 200)}`;
      const entry = (errors[key] ??= {
        count: 0,
        pages: [],
        attempts: {},
        first: null,
        last: null,
      });
      entry.count += 1;
      if (entry.pages.length < 10) entry.pages.push(p.page_number);
      entry.attempts[p.attempts] = (entry.attempts[p.attempts] ?? 0) + 1;
      const at = p.completed_at ?? p.started_at;
      if (at && (!entry.first || at < entry.first)) entry.first = at;
      if (at && (!entry.last || at > entry.last)) entry.last = at;
    }
  }
  return { byState, errors };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const [mode, baseUrl] = process.argv.slice(2);
  const key = process.env.SMOKE_API_KEY;
  if (!['start', 'finish', 'report'].includes(mode) || !baseUrl || !key) {
    console.error(
      'usage: SMOKE_API_KEY=... node scripts/deploy-survival.mjs start|finish <url> | report <url> <job>'
    );
    process.exit(2);
  }
  const base = baseUrl.replace(/\/$/, '');
  const call = async (method, path, body, headers = {}) => {
    // A deploy can answer a moment with an error; ask again rather than fail the check.
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(`${base}${path}`, {
          method,
          headers: { authorization: `Bearer ${key}`, ...headers },
          body,
        });
        const text = await response.text();
        if (response.status >= 500 && attempt < 5)
          throw new Error(`HTTP ${response.status}`);
        return { status: response.status, json: text ? JSON.parse(text) : {} };
      } catch (error) {
        if (attempt >= 5) throw error;
        await sleep(5000);
      }
    }
  };
  const job = async (id) => (await call('GET', `/v1/jobs/${id}`)).json;
  const report = async (id) => {
    const current = await job(id);
    const { pages = [] } = (await call('GET', `/v1/jobs/${id}/pages`)).json;
    const { byState, errors } = summarisePages(pages);
    console.log(
      `job ${id}: ${current.status}, started ${current.started_at}, ` +
        `error ${JSON.stringify(current.error)}`
    );
    console.log(`pages by stage/status: ${JSON.stringify(byState)}`);
    const sorted = Object.entries(errors).sort(
      (a, b) => b[1].count - a[1].count
    );
    for (const [error, entry] of sorted) {
      console.log(`  ${entry.count} x ${error}`);
      console.log(
        `     pages ${entry.pages.join(',')}, attempts ${JSON.stringify(entry.attempts)}, ` +
          `${entry.first} .. ${entry.last}`
      );
    }
  };

  if (mode === 'report') {
    const id = process.argv[4];
    if (!id) {
      console.error('report needs a job id');
      process.exit(2);
    }
    await report(id);
    return;
  }

  if (mode === 'start') {
    // A comment after %%EOF makes each run's PDF new: the same bytes would be a cache hit,
    // answered at once as completed, and nothing would run across the deploy.
    const pdf = `${longPdf(PAGES)}% deploy survival ${Date.now()}\n`;
    const { status, json } = await call('POST', '/v1/jobs', pdf, {
      'content-type': 'application/pdf',
      'x-filename': `deploy-survival-${Date.now()}.pdf`,
    });
    if (status !== 202) {
      console.error(
        `could not start the survival job: HTTP ${status} ${JSON.stringify(json)}`
      );
      process.exit(1);
    }
    const id = json.id;
    // Let it get into its pages, so the deploy lands mid-job.
    let current = json;
    for (
      let i = 0;
      i < 60 && !['processing_pages', ...TERMINAL].includes(current.status);
      i++
    ) {
      await sleep(5000);
      current = await job(id);
    }
    console.log(`survival job ${id}: ${current.status}, ${PAGES} pages`);
    if (process.env.GITHUB_ENV)
      appendFileSync(process.env.GITHUB_ENV, `SURVIVAL_JOB=${id}\n`);
    return;
  }

  const id = process.env.SURVIVAL_JOB;
  if (!id) {
    console.error('SURVIVAL_JOB is not set: run `start` before the deploy');
    process.exit(1);
  }
  const atCutover = await job(id);
  const inFlight = !TERMINAL.includes(atCutover.status);
  const pagesAt = atCutover.pages
    ? `${atCutover.pages.succeeded} of ${atCutover.page_count} pages done`
    : '';
  console.log(
    `when the deploy ended the job was ${atCutover.status} ${pagesAt}`
  );
  let last = atCutover;
  const deadline = Date.now() + 45 * 60_000;
  while (!TERMINAL.includes(last.status) && Date.now() < deadline) {
    await sleep(10_000);
    last = await job(id);
  }
  const pages = last.pages ?? {};
  console.log(
    `job ${last.status}: ${pages.succeeded ?? '?'} succeeded, ${pages.failed ?? '?'} failed, ` +
      `failed_pages ${JSON.stringify(last.failed_pages ?? [])}`
  );
  const ok =
    last.status === 'completed' &&
    (last.failed_pages ?? []).length === 0 &&
    pages.succeeded === last.page_count;
  if (!ok) {
    await report(id);
    console.error(
      '::error::the job running across the deploy did not finish cleanly'
    );
    process.exit(1);
  }
  if (!inFlight) {
    console.log(
      '::warning::the job finished before the deploy did, so this run proves nothing; ' +
        'raise SURVIVAL_PAGES'
    );
    return;
  }
  console.log(
    'ok   a job running across the deploy finished with every page done'
  );
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
