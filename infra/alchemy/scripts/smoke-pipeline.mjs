// Post-deploy smoke test for the pipeline stack (stacks/pipeline.ts), with the CI smoke tenant's
// API key (`mpa-db smoke-env`, never logged):
//
//   SMOKE_API_KEY=... SMOKE_SITE_ID=... node scripts/smoke-pipeline.mjs <pipeline-url>
//
// 1. /healthz answers
// 2. a crawl of the smoke site runs through the `crawl` Workflow and the crawler Container
// 3. a one-page PDF goes through the `remediate` Workflow and the pipeline Container
// 4. the pipeline Container gets AWS credentials through IAM Roles Anywhere (GET /v1/diag/aws:
//    sts:GetCallerIdentity answers with the environment's pipeline workload role), where the
//    environment has a Roles Anywhere profile
/** A minimal valid one-page PDF (as in smoke-api.mjs, which runs on import). */
const onePagePdf = () => {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>",
  ];
  let body = "%PDF-1.7\n";
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return body;
};

const [baseUrl] = process.argv.slice(2);
const key = process.env.SMOKE_API_KEY;
const siteId = process.env.SMOKE_SITE_ID;
if (!baseUrl || !key || !siteId) {
  console.error("usage: SMOKE_API_KEY=... SMOKE_SITE_ID=... node scripts/smoke-pipeline.mjs <url>");
  process.exit(2);
}
const base = baseUrl.replace(/\/$/, "");
const auth = { authorization: `Bearer ${key}` };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures += 1;
  return ok;
};

const call = async (method, path, body, headers = {}) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...auth, ...headers },
    body,
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return { status: response.status, json };
};

const waitFor = async (path, pick, done, minutes) => {
  const deadline = Date.now() + minutes * 60_000;
  let last;
  while (Date.now() < deadline) {
    const { status, json } = await call("GET", path);
    last = status === 200 ? pick(json) : { status, ...json };
    if (status === 200 && done(last)) return last;
    await sleep(5000);
  }
  return last;
};

// 1. health
{
  let ok = false;
  for (let attempt = 0; attempt < 12 && !ok; attempt++) {
    const response = await fetch(`${base}/healthz`).catch(() => undefined);
    ok = response?.status === 200;
    if (!ok) await sleep(5000);
  }
  check(ok, "GET /healthz");
}

// 1b. sign-in on this origin (the auth Worker behind workers/pipeline/src/authproxy.ts)
{
  const page = await fetch(`${base}/sign-in`).catch(() => undefined);
  const html = page ? await page.text() : "";
  check(page?.status === 200 && /<form/i.test(html), "GET /sign-in", `HTTP ${page?.status}`);
  const session = await fetch(`${base}/v1/session`).catch(() => undefined);
  check(session?.status === 401, "GET /v1/session without a cookie", `HTTP ${session?.status}`);
}

// 2. crawl
{
  let { status, json } = await call("POST", `/v1/sites/${siteId}/crawls`);
  if (status === 409 && json.crawl) {
    // A crawl from an earlier smoke test is still running; follow it.
    status = 202;
  }
  if (check(status === 202, "POST /v1/sites/:id/crawls", `HTTP ${status}`)) {
    const crawl = await waitFor(
      `/v1/crawls/${json.crawl.id}`,
      (body) => body.crawl,
      (c) => ["completed", "cancelled", "failed"].includes(c.status),
      15,
    );
    check(
      crawl?.status === "completed" && crawl.pages_fetched > 0 && crawl.pdfs_found >= 2,
      "crawl completed",
      JSON.stringify({
        status: crawl?.status,
        pages: crawl?.pages_fetched,
        pdfs: crawl?.pdfs_found,
        errors: crawl?.errors,
      }),
    );
  }
}

// 3. remediation of a one-page PDF
{
  const pdf = new TextEncoder().encode(`${onePagePdf()}% smoke ${Date.now()}\n`);
  const { status, json } = await call("POST", "/v1/jobs", pdf, {
    "content-type": "application/pdf",
    "x-filename": "smoke.pdf",
  });
  if (check(status === 202 || status === 200, "POST /v1/jobs", `HTTP ${status}`)) {
    const job = await waitFor(
      `/v1/jobs/${json.id ?? json.job?.id}`,
      (body) => body,
      (j) => ["completed", "partial", "failed", "cancelled"].includes(j.status),
      20,
    );
    check(job?.status === "completed", "remediation job completed", `status ${job?.status}`);
  }
}

// 4. AWS credentials through Roles Anywhere (after step 3, so the Container is warm)
{
  const { status, json } = await call("GET", "/v1/diag/aws");
  if (status === 200 && json.configured === false) {
    console.log("skip GET /v1/diag/aws (no Roles Anywhere profile in this environment)");
  } else {
    // arn:aws:iam::<account>:role/<name> -> arn:aws:sts::<account>:assumed-role/<name>/<session>
    const role = String(json.expected_role_arn ?? "").split(":role/")[1];
    check(
      status === 200 && Boolean(role) && String(json.arn).includes(`:assumed-role/${role}/`),
      "GET /v1/diag/aws: the pipeline Container is its workload role in AWS",
      status === 200 ? json.arn : `HTTP ${status} ${json.error_code ?? ""} ${json.message ?? ""}`,
    );
  }
}

if (failures) {
  console.error(`${failures} smoke check(s) failed`);
  process.exit(1);
}
console.log("pipeline smoke test passed");
