// A small test console served at / when ENVIRONMENT is local: upload a PDF, watch the job and
// download the output. It calls the same /v1/jobs API as any client.
export const consolePage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Make PDF Accessible: local pipeline</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; line-height: 1.5; }
  body { max-width: 60rem; margin: 2rem auto; padding: 0 1rem; }
  fieldset { border: 1px solid #8888; border-radius: .5rem; padding: 1rem; }
  label { display: block; margin: .5rem 0 .25rem; font-weight: 600; }
  input, select, button { font: inherit; }
  button { margin-top: 1rem; padding: .4rem 1rem; }
  table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
  th, td { text-align: left; padding: .35rem .5rem; border-bottom: 1px solid #8884; }
  .hint { font-size: .9em; opacity: .8; }
  :focus-visible { outline: 3px solid #4a90e2; outline-offset: 2px; }
</style>
</head>
<body>
<main>
<h1>Local remediation pipeline</h1>
<p class="hint">Uploads go to <code>POST /v1/jobs</code>. The engine is the fake engine, so output is tagged but not PDF/UA compliant.</p>
<form id="upload">
  <fieldset>
    <legend>New job</legend>
    <label for="file">PDF file</label>
    <input id="file" name="file" type="file" accept="application/pdf" required>
    <label for="profile">Profile</label>
    <select id="profile" name="profile">
      <option value="pdf_ua1_standard">PDF/UA-1 standard</option>
      <option value="pdf_ua2_math">PDF/UA-2 math</option>
      <option value="forms">Forms</option>
    </select>
    <label for="tier">Tier (sets page concurrency)</label>
    <select id="tier" name="tier">
      <option value="free">free</option>
      <option value="team" selected>team</option>
      <option value="campus">campus</option>
      <option value="system">system</option>
    </select>
    <label for="debug_fail_pages">Pages to fail on purpose (optional)</label>
    <input id="debug_fail_pages" name="debug_fail_pages" inputmode="numeric" placeholder="e.g. 7 or 3,9" aria-describedby="fail-hint">
    <div id="fail-hint" class="hint">Those pages fail on every retry, so the job ends as partial.</div>
    <button type="submit">Upload and remediate</button>
  </fieldset>
</form>
<p id="status" role="status" aria-live="polite"></p>
<h2>Jobs</h2>
<table>
  <caption class="hint">Refreshes every two seconds while a job is running.</caption>
  <thead><tr><th scope="col">Created</th><th scope="col">Status</th><th scope="col">Pages</th><th scope="col">Cache hit</th><th scope="col">Output</th></tr></thead>
  <tbody id="jobs"></tbody>
</table>
</main>
<script>
const statusEl = document.getElementById("status");
const tbody = document.getElementById("jobs");
const done = new Set(["completed", "partial", "failed", "cancelled"]);
let timer;

function cell(row, content) {
  const td = document.createElement("td");
  if (content instanceof Node) td.append(content); else td.textContent = content;
  row.append(td);
}

async function refresh() {
  const res = await fetch("/v1/jobs");
  const { jobs } = await res.json();
  tbody.replaceChildren();
  for (const job of jobs) {
    const tr = document.createElement("tr");
    cell(tr, new Date(job.created_at).toLocaleTimeString());
    cell(tr, job.status + (job.error ? " (" + job.error.code + ")" : ""));
    const failed = job.failed_pages.length ? ", failed: " + job.failed_pages.join(", ") : "";
    cell(tr, (job.page_count ?? "?") + failed);
    cell(tr, job.cache_hit ? "yes" : "no");
    if (job.links.output) {
      const a = document.createElement("a");
      a.href = job.links.output;
      a.textContent = "Download PDF";
      cell(tr, a);
    } else {
      cell(tr, "");
    }
    tbody.append(tr);
  }
  clearTimeout(timer);
  if (jobs.some((j) => !done.has(j.status))) timer = setTimeout(refresh, 2000);
}

document.getElementById("upload").addEventListener("submit", async (event) => {
  event.preventDefault();
  statusEl.textContent = "Uploading…";
  const res = await fetch("/v1/jobs", { method: "POST", body: new FormData(event.target) });
  const body = await res.json();
  statusEl.textContent = res.ok
    ? (body.cache_hit ? "Served from the cache: job " : "Job started: ") + body.id
    : "Upload failed: " + body.error_code + ", " + body.message;
  refresh();
});

refresh();
</script>
</body>
</html>
`;
