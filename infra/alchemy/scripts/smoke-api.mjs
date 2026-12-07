// Post-deploy smoke test for the api stack (stacks/api.ts): exercises what the marketing site
// does, from the marketing origin, against the deployed edge Worker and Container.
//
//   node scripts/smoke-api.mjs <api-url> <marketing-origin>
//
// 1. /health answers (waits out a cold Container start) with all three public routes on
// 2. CORS lets the marketing origin call the API and PUT to the presigned upload URL
// 3. a contact lead is accepted (stored in the public bucket; its name says it is a smoke test)
// 4. the free PDF check: presign, upload a one-page PDF, run the check, read the result
const [apiUrl, origin] = process.argv.slice(2);
if (!apiUrl || !origin) {
  console.error("usage: node scripts/smoke-api.mjs <api-url> <marketing-origin>");
  process.exit(2);
}
const api = apiUrl.replace(/\/$/, "");

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures += 1;
  return ok;
};

/** A minimal valid one-page PDF, with a correct cross-reference table. */
export const onePagePdf = () => {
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
  return new TextEncoder().encode(body);
};

const json = async (path, init = {}) => {
  const response = await fetch(`${api}${path}`, {
    ...init,
    headers: { "content-type": "application/json", origin, ...(init.headers ?? {}) },
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { response, body };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  // 1. Health, allowing up to two minutes for the first Container start.
  let health;
  for (let attempt = 0; attempt < 24; attempt += 1) {
    try {
      health = await json("/health", { method: "GET" });
      if (health.response.ok) break;
    } catch {
      // The Container may still be starting.
    }
    await sleep(5000);
  }
  if (!check(health?.response.ok === true, "GET /health", JSON.stringify(health?.body))) return;
  const routes = health.body.public ?? {};
  check(routes.leads && routes.site_report && routes.pdf_check, "all public routes enabled");

  // 2. CORS preflight from the marketing origin.
  const preflight = await fetch(`${api}/v1/public/leads`, {
    method: "OPTIONS",
    headers: {
      origin,
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
  check(
    preflight.headers.get("access-control-allow-origin") === origin,
    "CORS preflight allows the marketing origin",
    `status ${preflight.status}`,
  );

  // 3. A lead.
  const lead = await json("/v1/public/leads", {
    method: "POST",
    body: JSON.stringify({
      name: "Deploy smoke test",
      email: "smoke-test@example.com",
      institution: "Deploy smoke test",
      message: "Automated post-deploy check. Ignore this request.",
      source: "contact",
      consent: true,
    }),
  });
  check(
    lead.response.status === 202 && typeof lead.body.lead_id === "string",
    "POST /v1/public/leads",
    `${lead.response.status} ${JSON.stringify(lead.body)}`,
  );
  check(
    lead.response.headers.get("access-control-allow-origin") === origin,
    "lead response carries CORS for the marketing origin",
  );

  // 4. The free PDF check.
  const pdf = onePagePdf();
  const presign = await json("/v1/public/pdf-check/presign", {
    method: "POST",
    body: JSON.stringify({ filename: "smoke-test.pdf", byte_size: pdf.byteLength }),
  });
  if (
    !check(
      presign.response.ok && presign.body.upload_url && presign.body.check_id,
      "POST /v1/public/pdf-check/presign",
      `${presign.response.status} ${presign.response.ok ? "" : JSON.stringify(presign.body)}`,
    )
  ) {
    return;
  }
  const { upload_url: uploadUrl, check_id: checkId } = presign.body;

  const uploadPreflight = await fetch(uploadUrl, {
    method: "OPTIONS",
    headers: {
      origin,
      "access-control-request-method": "PUT",
      "access-control-request-headers": "content-type",
    },
  });
  check(
    uploadPreflight.headers.get("access-control-allow-origin") === origin,
    "upload CORS preflight allows the marketing origin",
    `status ${uploadPreflight.status}`,
  );

  const upload = await fetch(uploadUrl, {
    method: "PUT",
    headers: { "content-type": "application/pdf", origin },
    body: pdf,
  });
  if (!check(upload.ok, "PUT the PDF to the presigned URL", `${upload.status} ${upload.ok ? "" : await upload.text()}`)) {
    return;
  }

  const run = await json("/v1/public/pdf-check", {
    method: "POST",
    body: JSON.stringify({ check_id: checkId }),
  });
  check(
    run.response.ok && run.body.status === "completed" && run.body.summary?.page_count === 1,
    "POST /v1/public/pdf-check",
    `${run.response.status} ${JSON.stringify(run.body)}`,
  );

  const result = await json(`/v1/public/pdf-check/${checkId}`, { method: "GET" });
  check(
    result.response.ok && result.body.status === "completed",
    "GET /v1/public/pdf-check/{id}",
    `${result.response.status}`,
  );
}

main()
  .catch((error) => check(false, "smoke test crashed", String(error)))
  .finally(() => {
    console.log(failures === 0 ? "API smoke test passed" : `API smoke test: ${failures} failed`);
    process.exit(failures === 0 ? 0 : 1);
  });
