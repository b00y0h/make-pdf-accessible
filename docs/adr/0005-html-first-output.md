# ADR-0005: HTML first for text-heavy web documents; PDF/UA when the document must remain a PDF

- **Status:** Accepted
- **Date:** 2026-09-28 (accepted 2026-10-10; amended 2026-12-10: the Context names what is built, and the Decision defines the layout-heavy rule and the per-site and per-document overrides)
- **Deciders:** Founder (product and engineering)
- **Scope:** Output formats, triage rules, publish-back connectors
- **Related:** `docs/INVENTORY-TRIAGE-PRD.md`, `docs/INTEGRATIONS-PRD.md`, `docs/REMEDIATION-PIPELINE-PRD.md`, `docs/INVENTORY-TRIAGE-SPECS.md`, `docs/REMEDIATION-PIPELINE-SPECS.md`

## Context

Universities are adopting HTML-first policies (Michigan State: PDFs are not to be created for class material; UC Office of the President: publish as much as possible as web pages). HTML is easier to make and keep accessible, responsive, searchable and translatable; PDF/UA is still required for forms, print-fidelity documents and archives. Tagging engines are weakest exactly where HTML is strongest: long text documents with simple structure.

What is built (as of 2026-12-10):

- **Builder.** The semantic HTML builder is `mpa_pipeline.exports.html` (`services/pipeline/src/mpa_pipeline/exports/html.py`, versioned by `HTML_BUILDER_VERSION`), run by the `export html` step of the `remediate` Workflow (`workers/pipeline/src/remediate.ts`). A reviewer's edits rebuild the `html_first` page in the review run.
- **Validation.** `services/pipeline/validator-html/check.mjs` runs axe-core and the Nu HTML validator on every page; the reports go into the evidence pack as `validator/axe.json` and `validator/html-validator.json` (ADR-0004). Tests prove the `html_first` pages have zero axe and Nu findings.
- **Publish-back.** Connectors and publications (`workers/pipeline/src/connectors.ts`, `workers/pipeline/src/webhooks.ts`) record what a CMS published and check it: an `html_page` publication must answer 200 with HTML, and its `redirect_from_url` must answer a permanent redirect (301 or 308) to it. The WordPress plugin (`integrations/wordpress/`) and the Drupal module (`integrations/drupal/mpa_accessible_docs`) publish the page back. Publish settings (`publish`, `redirect`, `profile`) live on each connector.

## Decision

We will make `convert_html` the default triage decision for text-heavy web documents (policies, syllabi, guides, notices, catalog pages under about 30 pages, no forms) and `remediate_pdf` the default for forms, print-fidelity and long or complex documents. HTML output is validated with axe-core and an HTML validator and published back into the CMS as a page with a 301 redirect from the PDF URL and the original kept as a download. Customers can override the decision per document or per site.

- **Layout-heavy documents go to PDF.** Rule `R-LAYOUT-01` sends a layout-heavy document (brochure, poster, flyer, infographic or newsletter) to `remediate_pdf`, because its layout carries meaning that HTML would lose.
- **Per-site override.** Each site has an `output_preference` (`sites.output_preference`): `rules` (the default: the rules decide, exactly as without the setting), `convert_html` or `remediate_pdf`. Rules `R-SITE-PDF-01` and `R-SITE-HTML-01` apply it to items with a text layer, after every exclusion rule (`R-3P-01` through `R-STEM-01`, which include `R-FORM-01`, `R-LAYOUT-01` and `R-SCAN-01`) and ahead of `R-HTML-01`, so the exclusion rules still win: a form, a layout-heavy or scanned document, or one with math is never sent to HTML by the site setting. `convert_html` ignores `R-HTML-01`'s document-type list and 30-page limit, because choosing HTML for a whole site is the customer's call. The setting is changed with `PATCH /v1/sites/:id`, which re-triages the site only when the value really changes.
- **Per-document override.** Staff record a decision with `POST /v1/inventory/items/:id/decisions`, which adds a `triage_decisions` row with `decided_by = 'staff'`. Decisions are append-only, with the history readable through `GET` on the same path, and re-triage, including a per-site change, never overwrites a staff decision.

## Alternatives Considered

- **PDF/UA for everything** — Simpler pipeline, but worse for users, more expensive per page, and against customer policy.
- **HTML for everything** — Forms, legal documents and print materials need fixed layout; some regulators expect the document form.
- **Leave the choice entirely to customers** — Most do not have the capacity to decide per document; a sensible default with overrides is what they ask for.

## Consequences

**Positive**

- Better outcomes for readers; lower cost per page on the HTML path; a clear differentiator from PDF-only vendors.

**Negative / Trade-offs**

- Publish-back and redirects make us responsible for changes on the customer's site; a bad conversion is visible to everyone.
- Layout-heavy documents (brochures, posters) convert poorly and must be caught by triage.

**Neutral / Follow-ups**

- Every `html_first` job records the builder version: the recipe requires `html_builder_version` for the `html_first` profile and forbids it for every other profile (`workers/pipeline/src/recipe.ts`). `HTML_BUILDER_VERSION` is mirrored in `services/pipeline/src/mpa_pipeline/exports/html.py`, `workers/pipeline/wrangler.jsonc` and `infra/alchemy/src/platform/pipeline.ts`, and a test checks the three agree; they change together.
- The HTML output needs its own ACR, which covers the builder's one template; writing it is an owner action for the accessibility QA owner (`docs/ADR-COMPLETION-PLAN.md`).
- MathML support arrives with the STEM slice; until then `R-STEM-01` sends documents with math to review.

## Amendments

- 2026-12-10: The Context now names what is built: the builder `mpa_pipeline.exports.html`, HTML validation with axe-core and the Nu validator, and publish-back through connectors, publications and the WordPress and Drupal integrations. The Decision now defines the layout-heavy rule (`R-LAYOUT-01`), the per-site `output_preference` (applied after the exclusion rules) and the per-document staff override; the Follow-ups name `HTML_BUILDER_VERSION` in the `html_first` recipe. The decision itself is unchanged.
