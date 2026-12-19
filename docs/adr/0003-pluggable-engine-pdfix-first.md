# ADR-0003: Pluggable remediation engine; PDFix with veraPDF first, Adobe Auto-Tag second, no in-house tagger

- **Status:** Accepted
- **Date:** 2026-09-28 (accepted 2026-10-10; amended 2026-12-06: engine runs in Cloudflare Containers)
- **Deciders:** Founder (product and engineering)
- **Scope:** PDF tagging and validation
- **Related:** `docs/REMEDIATION-PIPELINE-PRD.md`, `docs/research/ithaka-pipeline-analysis.md`, ADR-0002, ADR-0004, ADR-0013

## Context

Nothing in the repository writes a PDF structure tree; `services/functions/tag_pdf/main.py` returns a fixed `tags_applied = 25`. Writing a correct PDF/UA tagger (structure tree, role map, artifacts, reading order, table semantics, OCR text placement) is years of work that Adobe, PDFix, and others have already done. ITHAKA started with Adobe's Auto-Tag API and swapped to PDFix plus veraPDF without rebuilding the pipeline; they report a 98% check pass rate at $0.026 per page (it is not public whether that includes the PDFix license). Adobe's Auto-Tag consumes 10 document transactions per page and paid pricing is by quote; estimates of about $0.50 per page would alone consume most of our automated price. Engine quality differs by document class, and licensing terms differ for SaaS use.

Constraints: cost of goods under $0.055 per page; the deadline is seven months out; validation must be independent of the engine.

## Decision

We will define an `EngineAdapter` contract (tag a page, merge pages, declare capabilities) and ship PDFix SDK as the first production engine running in a Cloudflare Container (ADR-0013), with veraPDF as the validator of record. We will implement Adobe Auto-Tag as the second adapter for evaluation, fallback and customers who require it. We will not build a tagging engine. Engine name and version are part of the artifact cache key and the evidence pack.

## Alternatives Considered

- **Build our own tagger on pikepdf/PyMuPDF** — The market research and the code audit show this is the hard, valuable part that would take the team past the deadline; quality would trail engines with a decade of work.
- **Adobe Auto-Tag only** — Best-known brand, but per-page cost is too high for our price list and the API is whole-document (no page-level fan-out).
- **Open-source only (pdf-lib, OCRmyPDF, Docling to HTML)** — Fine for HTML-first output, insufficient for PDF/UA structure trees on complex layouts.
- **Rely on the engine's own validator** — Not independent; buyers need a report from a tool they can cite (veraPDF is the PDF Association's reference implementation).

## Consequences

**Positive**

- Engine independence proven by two adapters; licensing risk hedged.
- Independent validation output ships in every evidence pack.

**Negative / Trade-offs**

- Engine license cost and terms for SaaS are an open question; margins depend on them.
- Two engines mean two sets of quirks in merge and metadata handling.
- veraPDF checks PDF/UA syntax, not meaning; semantic QA and human review remain necessary.

**Neutral / Follow-ups**

- Ask PDFix how activation works in short-lived containers that start and stop per job (Cloudflare Containers sleep when idle), and whether a concurrency-capped licence fits.
- Negotiate PDFix SaaS terms before slice P1; keep Adobe credentials in Cloudflare Secrets Store. Auto-tagging needs SDK Enterprise, public volume pricing (withdrawn in 2026) ranged from $0.014 to $0.079 per page by monthly volume, and the standard terms need a written multi-tenant SaaS addendum. Questions, contacts and a draft email are in `docs/research/pdfix-licensing-2026-10.md`.
- Publish measured accuracy per engine and document class from the eval set.

## Amendments

- 2026-12-06 (ADR-0013): The PDFix engine and veraPDF run in Cloudflare Containers instead of Fargate, and engine credentials live in Cloudflare Secrets Store instead of Secrets Manager. The licensing questions now include activation in containers that sleep when idle.

## Procurement status

- 2026-12-07: PDFix outreach sent to sales@pdfix-us.com (cc support@pdfix.net) from bob@makepdfaccessible.com, as Reversetype, LLC. It asks for SDK Enterprise terms for multi-tenant SaaS on Cloudflare Containers (concurrency-capped or custom volume tier, metered overage), a written SaaS addendum, quotes at 30k, 100k, 300k and 1M pages a month, and a 60 to 90 day watermark-free evaluation licence, with the licensing questions from `docs/research/pdfix-licensing-2026-10.md` attached. No target price was disclosed. Awaiting reply.
- 2026-12-07: Adobe PDF Services quote requested through the Acrobat Services Contact Sales form (per-transaction price at 100k, 500k and 1M transactions a month; FERPA DPA, retention, page limits). A free-tier PDF Services project and credentials exist for evaluation (500 transactions a month, about 50 Auto-Tag pages); the credentials are not yet in Secrets Store. Awaiting sales follow-up.
- 2026-12-10: Call with PDFix (contact: David). PDFix licenses by parallel processes, not by page. Two options were quoted verbally: an SDK licence capped at 360,000 pages a year for $5,995 (about $0.017 a page if fully used), and a flat licence for 4 parallel processes with unlimited pages for $10,500 a year, with no per-page or per-run vendor fees (hosting is ours). PDFix suggested starting on the capped SDK while there are no clients and moving to the flat licence when university or enterprise customers land; enterprise bundles are negotiable by process count and volume. Capabilities confirmed on the call: a built-in PDF library (no Adobe licence needed), local AI models that run in Docker containers on Cloudflare or AWS (a marketplace lists which components run locally), multi-pass table tagging (scope, header rows, column headers, cells), a built-in font fixer that embeds missing fonts, and veraPDF-based scoring weighted by checkpoint. A desktop editor ($599 per user, with a screen-reader view of the tag tree) suits the human-review tier; a browser version is in development, enterprise price to be set. Next steps: David starts a 30-day enterprise trial on 2026-12-27 after confirming readiness; Bob requests the written pricing sheet (both options) before committing to the flat tier. Still open: PDFix's position on licence section 4(e) ("competitive works") given our in-house engine, in writing. Both were requested by email to David on 2026-12-10; awaiting reply.
- 2026-12-19: Bedrock access granted in the dev account (AWS case 179665658000929; details in ADR-0011). Alt text and semantic QA run on Claude in dev and staging; the engine choice here is unaffected.
- Consequence for the pipeline: under a process-based licence the PDFix step's concurrency must be capped at the licensed process count (4 on the flat licence), separately from page-parallel concurrency in other steps. This fits PDFix as the engine for routed hard documents, not every page.
