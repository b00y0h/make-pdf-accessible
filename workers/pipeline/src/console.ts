// The local test console, served at / when ENVIRONMENT is local: upload a PDF, list jobs and
// inspect one (step timings, pages with retries and OCR, machine alt text waiting for review,
// veraPDF rule failures, the evidence check and downloads). A developer tool, not the product:
// no styling beyond legible. It signs in through the auth Worker like any app (session cookie);
// the tenant picker sends X-Tenant-Id when the person belongs to several.
// It reads only the public API: GET /v1/jobs and GET /v1/jobs/:id/inspect, whose shape is
// JobInspection in inspection.ts, so the dashboard can render the same data.
//
// The page script lives in this template string: it must not contain backticks, "${" or
// backslash escapes.
export const consolePage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="mpa-auth-url" content="http://localhost:8788">
<title>Make PDF Accessible: local pipeline</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; line-height: 1.45; }
  body { max-width: 80rem; margin: 1.5rem auto; padding: 0 1rem; }
  fieldset { border: 1px solid #8888; border-radius: .5rem; padding: .75rem 1rem; }
  label { display: block; margin: .5rem 0 .25rem; font-weight: 600; }
  input, select, button { font: inherit; }
  button { margin-top: .75rem; padding: .3rem .9rem; }
  table { width: 100%; border-collapse: collapse; margin: .5rem 0 1rem; font-size: .95em; }
  th, td { text-align: left; padding: .3rem .5rem; border-bottom: 1px solid #8884; vertical-align: top; }
  code, pre, .mono { font-family: ui-monospace, monospace; font-size: .9em; overflow-wrap: anywhere; }
  pre { overflow: auto; max-height: 30rem; padding: .5rem; border: 1px solid #8884; }
  .hint { font-size: .9em; opacity: .8; }
  .bad { color: #c0392b; font-weight: 600; }
  .good { color: #1e8449; font-weight: 600; }
  .warn { color: #b9770e; font-weight: 600; }
  .bar { position: relative; height: 1rem; min-width: 12rem; background: #8882; }
  .bar span { position: absolute; top: 0; bottom: 0; background: #4a90e2; min-width: 2px; }
  .bar span.failed { background: #c0392b; }
  nav a { margin-right: 1rem; }
  section { margin-top: 1.5rem; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: .2rem 1rem; }
  dt { font-weight: 600; }
  dd { margin: 0; }
  :focus-visible { outline: 3px solid #4a90e2; outline-offset: 2px; }
</style>
</head>
<body>
<header>
<h1>Local remediation pipeline</h1>
<nav aria-label="Console"><a href="#/">Jobs</a><a href="#/new">New job</a></nav>
<p id="who" class="hint"></p>
</header>
<main id="main"></main>
<p id="status" role="status" aria-live="polite" class="hint"></p>
<template id="new-job">
<h2>New job</h2>
<p class="hint">Uploads go to <code>POST /v1/jobs</code>. <code>make local ENGINE=…</code> picks the tagging engine and <code>COMPARE=…</code> runs others beside it; the fake engine's output is tagged but not PDF/UA compliant.</p>
<form id="upload">
  <fieldset>
    <legend>Upload a PDF</legend>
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
      <option value="starter">starter</option>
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
</template>
<script>
const main = document.getElementById("main");
const statusEl = document.getElementById("status");
const TERMINAL = new Set(["completed", "partial", "failed", "cancelled"]);
let timer;

// h("tag", {attr: value}, child, ...): children are nodes, strings or arrays of them.
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "style") el.setAttribute("style", v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}
const link = (href, text) => href ? h("a", { href }, text) : "";
const fmtMs = (ms) => ms === null || ms === undefined ? "" : ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(2) + " s";
const fmtTime = (t) => t ? new Date(t).toLocaleTimeString() : "";
const yes = (v, good, bad) => v === true ? h("span", { class: "good" }, good || "yes") : v === false ? h("span", { class: "bad" }, bad || "no") : "n/a";
const statusTag = (s) => h("span", { class: ["failed", "error"].includes(s) ? "bad" : ["partial", "running", "not_run"].includes(s) ? "warn" : ["done", "completed", "succeeded", "run"].includes(s) ? "good" : "" }, s);
function table(caption, head, rows) {
  return h("table", {},
    caption ? h("caption", { class: "hint" }, caption) : "",
    h("thead", {}, h("tr", {}, head.map((c) => h("th", { scope: "col" }, c)))),
    h("tbody", {}, rows.map((r) => h("tr", {}, r.map((c) => h("td", {}, c))))));
}
function schedule(fn, again) {
  clearTimeout(timer);
  if (again) timer = setTimeout(fn, 2000);
}

// ---- sign-in ----
const AUTH_URL = document.querySelector('meta[name="mpa-auth-url"]').content;
function tenantHeaders() {
  const t = localStorage.getItem("mpa-tenant");
  return t ? { "x-tenant-id": t } : {};
}
function signInLink() {
  return link(AUTH_URL + "/sign-in?redirect=" + encodeURIComponent(location.href), "Sign in");
}
async function showWho() {
  const who = document.getElementById("who");
  try {
    const res = await fetch(AUTH_URL + "/v1/session", { credentials: "include", headers: tenantHeaders() });
    if (res.status === 403) { localStorage.removeItem("mpa-tenant"); return showWho(); }
    if (!res.ok) { who.replaceChildren("Not signed in. ", signInLink()); return; }
    const s = await res.json();
    const pick = h("select", { id: "tenant", "aria-label": "Organization" },
      s.memberships.map((m) => {
        const o = h("option", { value: m.tenantId }, m.name + " (" + m.role + ")");
        if (s.active && m.tenantId === s.active.tenantId) o.selected = true;
        return o;
      }));
    pick.addEventListener("change", () => { localStorage.setItem("mpa-tenant", pick.value); route(); showWho(); });
    who.replaceChildren("Signed in as " + s.user.email + " · ", pick, " · ", link(AUTH_URL + "/account", "Account"));
  } catch (error) {
    who.replaceChildren("Sign-in service not reachable (" + AUTH_URL + "). API keys still work.");
  }
}

async function getJson(url) {
  const res = await fetch(url, { headers: tenantHeaders() });
  const body = await res.json();
  if (res.status === 401) throw Object.assign(new Error("sign in to see jobs"), { signIn: true });
  if (!res.ok) throw new Error((body.error_code || res.status) + ": " + (body.message || ""));
  return body;
}

// ---- job list ----
async function showJobs() {
  const { jobs } = await getJson("/v1/jobs");
  const rows = jobs.map((job) => {
    const took = job.started_at && job.completed_at ? Date.parse(job.completed_at) - Date.parse(job.started_at) : null;
    const v = job.validation || {};
    return [
      link("#/jobs/" + job.id, job.id.slice(0, 8)),
      fmtTime(job.created_at),
      [statusTag(job.status), job.error ? " " + job.error.code : ""],
      (job.page_count ?? "?") + (job.failed_pages.length ? " (failed: " + job.failed_pages.join(", ") + ")" : ""),
      job.cache_hit ? "yes" : "no",
      fmtMs(took),
      v.status === "run" ? yes(v.compliant, "compliant", "not compliant") : (v.status || ""),
      link(job.links.output, "Output PDF"),
    ];
  });
  main.replaceChildren(
    h("h2", {}, "Jobs"),
    jobs.length ? table("Newest first. Refreshes every two seconds while a job is running.",
      ["Job", "Created", "Status", "Pages", "Cache hit", "Took", "veraPDF", "Download"], rows)
      : h("p", {}, "No jobs yet. ", link("#/new", "Upload a PDF"), "."));
  schedule(route, jobs.some((j) => !TERMINAL.has(j.status)));
}

// ---- one job ----
function stepsSection(x) {
  const start = x.steps.find((s) => s.started_at);
  const t0 = start ? Date.parse(start.started_at) : 0;
  const ends = x.steps.map((s) => s.finished_at ? Date.parse(s.finished_at) : Date.now());
  const span = Math.max(1, Math.max(...ends) - t0);
  const rows = x.steps.map((s) => {
    const from = s.started_at ? Date.parse(s.started_at) - t0 : null;
    const to = s.finished_at ? Date.parse(s.finished_at) - t0 : from !== null ? Date.now() - t0 : null;
    const bar = from === null ? "" : h("div", { class: "bar", "aria-hidden": "true" },
      h("span", { class: s.status === "failed" ? "failed" : "", style: "left:" + (100 * from / span) + "%;width:" + (100 * (to - from) / span) + "%" }));
    const extra = Object.entries(s.detail || {}).map(([k, v]) => k + " " + v).join(", ");
    return [s.step, statusTag(s.status), s.attempts > 1 ? h("span", { class: "warn" }, s.attempts) : s.attempts,
      from === null ? "" : "+" + fmtMs(from), fmtMs(s.duration_ms), bar,
      [s.error_code ? h("span", { class: "bad" }, s.error_code) : "", s.error_message ? " " + s.error_message : "", extra]];
  });
  return h("section", { "aria-labelledby": "h-steps" }, h("h3", { id: "h-steps" }, "Steps"),
    table("Times are from the first step's start. A step with more than one attempt was retried.",
      ["Step", "Status", "Attempts", "Started", "Took", "Timeline", "Detail"], rows));
}

// Fonts the merge embedded a same-width substitute or a width-fitted stand-in for, and missing fonts left for review.
function fontsCell(f) {
  if (!f) return "";
  const parts = [];
  if (f.substituted.length) parts.push(h("div", {}, "embedded: " + f.substituted.map((s) => s.original + " as " + s.substitute).join(", ")));
  if ((f.fitted || []).length) parts.push(h("div", { class: "warn" }, "review, stand-in fitted to the original widths: " + f.fitted.map((s) => s.original + " as " + s.substitute).join(", ")));
  if (f.unembedded.length) parts.push(h("div", { class: "warn" }, "review, not embedded: " + f.unembedded.join(", ")));
  return parts.length ? parts : "all embedded";
}

function enginesSection(x) {
  const es = x.engines || [];
  if (es.length < 2) return "";
  const rows = es.map((e) => {
    const v = e.validation;
    const top = v && v.failures && v.failures.length
      ? h("details", {}, h("summary", {}, "show"),
          h("ul", {}, v.failures.map((f) => h("li", {}, f.clause + "-" + f.test_number + " (" + f.failed_checks + "): " + f.description))))
      : "";
    return [e.engine + (e.role === "compare" ? " (compare)" : ""), e.engine_version || "", statusTag(e.status),
      e.pages_tagged + (e.pages_failed ? " (" + e.pages_failed + " failed)" : ""), e.struct_elements, fmtMs(e.tag_ms),
      v ? (v.status === "run" ? yes(v.compliant) : statusTag(v.status)) : "",
      v && v.failed_rules !== null ? v.failed_rules + (v.failed_rules === 1 ? " rule, " : " rules, ") + v.failed_checks + (v.failed_checks === 1 ? " check" : " checks") : "", top,
      fontsCell(e.fonts),
      [e.error_code ? h("span", { class: "bad" }, e.error_code + " ") : "", e.error_message || ""],
      [link(e.links.output, "output"), e.links.validation ? " " : "", link(e.links.validation, "veraPDF")]];
  });
  return h("section", { "aria-labelledby": "h-eng" }, h("h3", { id: "h-eng" }, "Engines"),
    table("Each engine tagged every page. Only the main engine's output is the job's output; the others are for comparison.",
      ["Engine", "Version", "Status", "Pages", "Elements", "Tag time", "PDF/UA", "Failed", "Rules", "Fonts", "Error", "Files"], rows));
}

function pagesSection(x) {
  const engines = [...new Set(x.pages.flatMap((p) => p.runs.map((r) => r.engine)))];
  const compare = new Set(x.pages.flatMap((p) => p.runs.filter((r) => r.compare).map((r) => r.engine)));
  const ps = x.page_summary;
  const head = ["Page", "Status", "Attempts"];
  for (const e of engines) {
    const label = compare.has(e) ? e + " (compare)" : e;
    head.push(label + ": result", label + ": took", label + ": elements");
  }
  head.push("OCR", "Figures", "Error", "Files");
  const rows = x.pages.map((p) => {
    const row = [p.page, statusTag(p.status), p.retried ? h("span", { class: "warn" }, p.attempts + " (retried)") : p.attempts];
    for (const e of engines) {
      const r = p.runs.find((run) => run.engine === e);
      if (!r) { row.push("", "", ""); continue; }
      const tries = r.attempts.length > 1 || r.status === "failed"
        ? h("details", {}, h("summary", {}, statusTag(r.status)),
            h("ol", {}, r.attempts.map((a) => h("li", {}, a.outcome + " after " + fmtMs(a.duration_ms) + (a.error_code ? ": " + a.error_code : "") + (a.error_message ? " " + a.error_message : "")))))
        : statusTag(r.status);
      const file = r.compare && r.status === "succeeded" && p.links.source
        ? [" ", link(p.links.source.slice(0, -6) + "tagged?engine=" + encodeURIComponent(e), "pdf")]
        : "";
      row.push([tries, file], fmtMs(r.duration_ms), r.struct_elements ?? "");
    }
    row.push(ocrCell(p.ocr), figuresCell(p.alt_text));
    row.push(p.error_code ? [h("span", { class: "bad" }, p.error_code), " ", p.error_message || ""] : "",
      [link(p.links.source, "source"), p.links.ocr ? " " : "", link(p.links.ocr, "ocr"), p.links.tagged ? " " : "", link(p.links.tagged, "tagged"), p.links.described ? " " : "", link(p.links.described, "described")]);
    return row;
  });
  return h("section", { "aria-labelledby": "h-pages" }, h("h3", { id: "h-pages" }, "Pages"),
    h("p", {}, ps.total + " pages: " + ps.succeeded + " tagged, ", ps.failed ? h("span", { class: "bad" }, ps.failed + " failed") : "0 failed",
      ", " + ps.retried + " retried. At most " + ps.max_in_flight + " in flight at once."),
    x.pages.length ? table("One column group per engine, so engines can be compared page by page.", head, rows) : h("p", { class: "hint" }, "No pages yet."));
}

const pct = (v) => v === null || v === undefined ? "?" : Math.round(v * 100) + "%";
function ocrCell(o) {
  if (!o) return "";
  if (o.status === "done") return [o.needs_review ? h("span", { class: "warn" }, pct(o.confidence) + " (review)") : h("span", { class: "good" }, pct(o.confidence)), " " + (o.words ?? 0) + " words"];
  return [statusTag(o.status === "skipped" ? "not_run" : "failed"), o.reason ? " " + o.reason : ""];
}
function figuresCell(a) {
  if (!a) return "";
  if (a.status === "failed") return [h("span", { class: "bad" }, a.error_code || "failed"), a.error_message ? " " + a.error_message : ""];
  const review = a.figures.filter((f) => f.needs_review).length;
  if (!a.figures.length) return "none";
  return [a.figures.length + " (" + a.mode + ")", review ? h("span", { class: "warn" }, ", " + review + " to review") : ""];
}

function altTextSection(x) {
  const figures = x.pages.flatMap((p) => (p.alt_text ? p.alt_text.figures : []));
  const r = x.review;
  const body = [];
  if (r.notice) body.push(h("p", { class: "warn", role: "note" }, r.notice));
  body.push(h("p", {}, r.open ? r.open + " items waiting for review: " + Object.entries(r.by_kind).map(([k, n]) => n + " " + k.replace("_", " ")).join(", ") + "." : "Nothing waiting for review."));
  if (figures.length) {
    body.push(table("Alt text per figure. Confidence is the describer's own estimate; the stub always reports 0%.",
      ["Figure", "Status", "Alt text", "Long description", "Confidence", "Written by", "Crop", "Review"],
      figures.map((f) => [f.element_ref, statusTag(f.status === "described" ? "done" : f.status === "kept" ? "succeeded" : f.status === "refused" ? "failed" : f.status),
        f.decorative ? h("em", {}, "decorative") : (f.alt || ""), f.long_description || "", pct(f.confidence),
        f.source + (f.model && f.model !== f.source ? " " + f.model : ""), f.crop || "",
        f.needs_review ? h("span", { class: "warn" }, "needs review") : "no"])));
  }
  const ocr = r.items.filter((i) => i.kind === "ocr_page");
  if (ocr.length) {
    body.push(table("Scanned pages whose OCR needs a check.", ["Page", "Confidence", "Words", "Reason", "Status"],
      ocr.map((i) => [i.element_ref, pct(i.confidence), i.proposed.words ?? "", i.proposed.reason || "", i.status])));
  }
  return h("section", { "aria-labelledby": "h-alt" }, h("h3", { id: "h-alt" }, "Alt text and review"), body);
}

function validationSection(x) {
  const v = x.validation;
  const body = [h("dl", {},
    h("dt", {}, "Status"), h("dd", {}, statusTag(v.status), v.reason ? " " + v.reason : ""),
    h("dt", {}, "Compliant"), h("dd", {}, yes(v.compliant)),
    h("dt", {}, "Validator"), h("dd", {}, v.validator ? v.validator.name + " " + v.validator.version + (v.flavour ? ", profile " + v.flavour : "") : "none"),
    h("dt", {}, "Rules"), h("dd", {}, v.failed_rules === null ? "" : (v.passed_rules ?? "?") + " passed, " + v.failed_rules + " failed"),
    h("dt", {}, "Checks"), h("dd", {}, v.failed_checks === null ? "" : (v.passed_checks ?? "?") + " passed, " + v.failed_checks + " failed"),
    h("dt", {}, "Report"), h("dd", {}, link(x.links.validation, "veraPDF report (JSON)") || "none"))];
  if (v.failures.length) {
    body.push(table("Failed rules, most failed checks first.", ["Clause", "Test", "Failed checks", "Description", "Specification"],
      v.failures.map((f) => [f.clause, f.test_number, f.failed_checks, f.description, f.specification])));
  }
  return h("section", { "aria-labelledby": "h-val" }, h("h3", { id: "h-val" }, "Validation"), body);
}

function evidenceSection(x) {
  const e = x.evidence;
  if (e.status !== "run") return h("section", { "aria-labelledby": "h-ev" }, h("h3", { id: "h-ev" }, "Evidence pack"), h("p", {}, "Not written for this job."));
  const c = e.check || {};
  const body = [h("dl", {},
    h("dt", {}, "Prefix"), h("dd", { class: "mono" }, e.evidence_prefix),
    h("dt", {}, "Manifest SHA-256"), h("dd", { class: "mono" }, e.manifest_sha256),
    h("dt", {}, "Retained until"), h("dd", {}, e.retain_until ? new Date(e.retain_until).toLocaleDateString() : ""),
    h("dt", {}, "Signature"), h("dd", {}, c.checked ? [yes(c.signature_valid, "valid", "INVALID"), " (" + c.signature_alg + ", key " + c.signing_key + ")"] : h("span", { class: "bad" }, "not checked: " + (c.error || "unknown"))),
    h("dt", {}, "Pack files"), h("dd", {}, c.checked ? [c.files_checked.length + " match", c.files_mismatched.length ? h("span", { class: "bad" }, ", mismatched: " + c.files_mismatched.join(", ")) : "", c.files_missing.length ? h("span", { class: "bad" }, ", missing: " + c.files_missing.join(", ")) : ""] : ""),
    h("dt", {}, "Overall"), h("dd", {}, c.checked ? yes(c.ok, "verified", "FAILED") : ""))];
  if (c.artifacts && c.artifacts.length) {
    body.push(table("Artifacts the manifest lists, compared with the copies in R2.", ["Path", "Bytes", "SHA-256", "Matches R2"],
      c.artifacts.map((a) => [h("span", { class: "mono" }, a.path), a.bytes, h("span", { class: "mono" }, a.sha256.slice(0, 16) + "…"), yes(a.matches)])));
  }
  if (c.manifest) body.push(h("details", {}, h("summary", {}, "Manifest"), h("pre", {}, JSON.stringify(c.manifest, null, 2))));
  return h("section", { "aria-labelledby": "h-ev" }, h("h3", { id: "h-ev" }, "Evidence pack"), body);
}

function eventsSection(x) {
  return h("section", { "aria-labelledby": "h-events" }, h("details", {}, h("summary", { id: "h-events" }, "All events (" + x.events.length + ")"),
    table("", ["Time", "Type", "Step", "Attempt", "Engine", "Took", "Error"],
      x.events.map((e) => [fmtTime(e.at) + "." + String(new Date(e.at).getMilliseconds()).padStart(3, "0"), e.type, e.step || "", e.attempt ?? "", e.engine || "", fmtMs(e.duration_ms), e.error_code || ""]))));
}

async function showJob(id) {
  const x = await getJson("/v1/jobs/" + encodeURIComponent(id) + "/inspect");
  const j = x.job;
  const d = x.document || {};
  const took = j.started_at && j.completed_at ? Date.parse(j.completed_at) - Date.parse(j.started_at) : null;
  // Keep open disclosures open across the two-second refresh.
  const open = new Set([...main.querySelectorAll("details[open] > summary")].map((s) => s.textContent));
  main.replaceChildren(
    h("p", {}, link("#/", "All jobs")),
    h("h2", {}, "Job ", h("span", { class: "mono" }, j.id)),
    h("dl", {},
      h("dt", {}, "Status"), h("dd", {}, statusTag(j.status), j.error ? [" ", h("span", { class: "bad" }, j.error.code), " " + (j.error.message || "")] : ""),
      h("dt", {}, "Document"), h("dd", {}, (d.filename || d.title || "untitled") + (d.byte_size ? ", " + Math.round(d.byte_size / 1024) + " KB" : "") + (d.document_class ? ", " + d.document_class : "")),
      h("dt", {}, "Profile"), h("dd", {}, j.profile),
      h("dt", {}, "Engine"), h("dd", {}, j.engine ? j.engine.name + " " + j.engine.version : ""),
      h("dt", {}, "Fonts"), h("dd", {}, fontsCell((j.remediation || {}).fonts)),
      h("dt", {}, "Cache hit"), h("dd", {}, j.cache_hit ? "yes: served from an earlier job's output, nothing ran" : "no"),
      h("dt", {}, "Created"), h("dd", {}, new Date(j.created_at).toLocaleString()),
      h("dt", {}, "Took"), h("dd", {}, fmtMs(took)),
      h("dt", {}, "SHA-256"), h("dd", { class: "mono" }, j.source_sha256),
      h("dt", {}, "Recipe"), h("dd", { class: "mono" }, j.recipe),
      h("dt", {}, "Downloads"), h("dd", {}, [link(x.links.original, "Original PDF"), " ", link(x.links.output, "Output PDF"), " ", link(x.links.validation, "veraPDF report"), " ", link(x.links.self, "This view as JSON")])),
    stepsSection(x), enginesSection(x), pagesSection(x), altTextSection(x), validationSection(x), evidenceSection(x), eventsSection(x));
  for (const s of main.querySelectorAll("details > summary")) if (open.has(s.textContent)) s.parentElement.open = true;
  schedule(route, !TERMINAL.has(j.status));
}

// ---- new job ----
function showNew() {
  main.replaceChildren(document.getElementById("new-job").content.cloneNode(true));
  document.getElementById("upload").addEventListener("submit", async (event) => {
    event.preventDefault();
    statusEl.textContent = "Uploading…";
    const res = await fetch("/v1/jobs", { method: "POST", body: new FormData(event.target), headers: tenantHeaders() });
    const body = await res.json();
    if (!res.ok) { statusEl.textContent = "Upload failed: " + body.error_code + ", " + body.message; return; }
    statusEl.textContent = body.cache_hit ? "Served from the cache." : "Job started.";
    location.hash = "#/jobs/" + body.id;
  });
  schedule(route, false);
}

async function route() {
  const hash = location.hash || "#/";
  try {
    if (hash.startsWith("#/jobs/")) await showJob(hash.slice(7));
    else if (hash === "#/new") showNew();
    else await showJobs();
  } catch (error) {
    if (error.signIn) { main.replaceChildren(h("p", {}, "You are not signed in. ", signInLink())); return; }
    main.replaceChildren(h("p", { class: "bad" }, "Could not load: " + error.message));
    schedule(route, false);
  }
}
window.addEventListener("hashchange", () => { statusEl.textContent = ""; route(); });
showWho();
route();
</script>
</body>
</html>
`;
