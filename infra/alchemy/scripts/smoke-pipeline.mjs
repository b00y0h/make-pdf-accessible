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
// 5. Claude on Bedrock answers for every model the AI steps use (GET /v1/diag/bedrock)
// 1d. the dashboard (outside production): signed out, /dashboard redirects to sign-in on this
//    origin, and its static assets load
// 1c. two-step sign-in can be turned on: a throwaway account (ci-smoke-<time>@example.com)
//    signs up, enables TOTP and confirms a code, through the deployed database connection
import { createHmac } from "node:crypto";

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

/** A TOTP code (RFC 6238: SHA-1, 6 digits, 30 s) for a base32 secret. */
const totp = (secret) => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secret.replace(/=+$/, "").toUpperCase())
    bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = mac[mac.length - 1] & 0xf;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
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

// 1d. the customer dashboard on this origin (workers/pipeline/src/dashboard.ts): signed out, its
//    pages send people to this origin's sign-in, and its static assets load
{
  const page = await fetch(`${base}/dashboard`, { redirect: "manual" }).catch(() => undefined);
  // Next sends a same-origin redirect as a relative Location.
  const location = new URL(page?.headers.get("location") ?? "", `${base}/`).href;
  check(
    page?.status === 307 && location.startsWith(`${base}/sign-in?redirect=`),
    "GET /dashboard signed out goes to sign-in here",
    `HTTP ${page?.status} ${location.slice(0, 120)}`,
  );
  // The dashboard's own not-found page is public and loads its scripts.
  const missing = await fetch(`${base}/smoke-no-such-page`).catch(() => undefined);
  const html = missing ? await missing.text() : "";
  const asset = html.match(/\/_next\/static\/[^"']+\.js/)?.[0];
  const script = asset ? await fetch(`${base}${asset}`).catch(() => undefined) : undefined;
  check(script?.status === 200, "a dashboard script loads", asset ?? "no /_next script on its 404 page");
}

// 1c. two-step sign-in (TOTP) enrols. A row read just before it is written must not come back
// stale (a Hyperdrive query cache once made the confirm step answer "TOTP not enabled").
{
  const jar = new Map();
  const post = async (path, body) => {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        origin: base,
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
      },
      body: JSON.stringify(body),
    }).catch(() => undefined);
    for (const line of res?.headers.getSetCookie?.() ?? []) {
      const pair = line.split(";")[0];
      const at = pair.indexOf("=");
      jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const text = res ? await res.text() : "";
    let json = {};
    try { json = JSON.parse(text); } catch {}
    return { status: res?.status, json };
  };
  const email = `ci-smoke-${Date.now()}@example.com`;
  const password = `smoke-${crypto.randomUUID()}`;
  const signup = await post("/api/auth/sign-up/email", { email, password, name: "CI smoke" });
  const enable = signup.status === 200
    ? await post("/api/auth/two-factor/enable", { password })
    : { status: undefined, json: {} };
  let verify = { status: undefined, json: {} };
  if (enable.status === 200 && enable.json.totpURI) {
    const secret = new URL(enable.json.totpURI).searchParams.get("secret") ?? "";
    verify = await post("/api/auth/two-factor/verify-totp", { code: totp(secret) });
  }
  check(
    verify.status === 200,
    "two-step sign-in turns on (sign up, enable, confirm a code)",
    `sign-up ${signup.status}, enable ${enable.status}, confirm ${verify.status} ${verify.json.code ?? ""}`
  );
}

// 2. crawl
{
  let { status, json } = await call("POST", `/v1/sites/${siteId}/crawls`);
  if (status === 409 && json.crawl) {
    // A crawl from an earlier smoke test is still running; follow it.
    status = 202;
  }
  if (
    check(
      status === 202,
      "POST /v1/sites/:id/crawls",
      status === 202 ? `HTTP ${status}` : `HTTP ${status} ${JSON.stringify(json).slice(0, 300)}`,
    )
  ) {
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
  let detail = `HTTP ${status}`;
  if (status !== 202 && status !== 200) {
    // A job whose Workflow did not start keeps the cause in its error; the newest job is it.
    const recent = await call("GET", "/v1/jobs");
    const newest = (recent.json.jobs ?? recent.json.items ?? [])[0];
    detail += ` ${JSON.stringify(json).slice(0, 200)} newest job error: ${JSON.stringify(newest?.error ?? null).slice(0, 600)}`;
  }
  if (check(status === 202 || status === 200, "POST /v1/jobs", detail)) {
    const job = await waitFor(
      `/v1/jobs/${json.id ?? json.job?.id}`,
      (body) => body,
      (j) => ["completed", "partial", "failed", "cancelled"].includes(j.status),
      20,
    );
    check(job?.status === "completed", "remediation job completed", `status ${job?.status}`);
    // Dev and staging sign a pack with KMS and lock it in S3 (pipelineEvidenceVars).
    check(
      typeof job?.evidence?.manifest_sha256 === "string",
      "evidence pack signed and stored",
      job?.evidence?.evidence_prefix ?? "no evidence",
    );
    // SSE-C (objectkeys.ts): R2 must refuse the original without its key and return it with.
    const sealed = await call("GET", `/v1/diag/sealed?job=${job?.id}`);
    if (sealed.status === 200 && sealed.json.sealed_writes) {
      check(
        sealed.json.key_stored &&
          sealed.json.plain_read === "refused" &&
          sealed.json.sealed_read === "ok",
        "original sealed with its tenant data key",
        JSON.stringify(sealed.json),
      );
    } else if (sealed.status === 200) {
      console.log("skip sealed check (writes not sealed here)");
    } else {
      check(
        false,
        "original sealed with its tenant data key",
        `HTTP ${sealed.status} ${sealed.json?.error_code ?? ""} ${sealed.json?.message ?? ""}`,
      );
    }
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

// 5. Claude on Bedrock: every model a step set to "bedrock" uses answers a one-line prompt
//    (GET /v1/diag/bedrock; the other models are reported, not required)
{
  const { status, json } = await call("GET", "/v1/diag/bedrock");
  if (status === 200 && json.configured === false) {
    console.log("skip GET /v1/diag/bedrock (no Roles Anywhere profile in this environment)");
  } else {
    for (const m of json.models ?? []) {
      const detail = m.ok
        ? `answered in ${m.ms} ms (${m.input_tokens}+${m.output_tokens} tokens)`
        : `${m.error ?? "error"} ${m.status ?? ""} ${m.message ?? ""}`;
      console.log(`  bedrock ${m.model}: ${detail}`);
    }
    check(
      status === 200 && json.required_ok === true,
      `GET /v1/diag/bedrock: the models the AI steps use answer (${(json.required ?? []).join(", ") || "none required"})`,
      status === 200 ? "" : `HTTP ${status} ${json.error_code ?? ""} ${json.message ?? ""}`,
    );
  }
}

if (failures) {
  console.error(`${failures} smoke check(s) failed`);
  process.exit(1);
}
console.log("pipeline smoke test passed");
