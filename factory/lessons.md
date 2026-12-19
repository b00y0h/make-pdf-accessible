# Factory lessons

What the factory has learned about this repo, one line each. **Every factory agent reads this
file before it works**, alongside `project.md`. The librarian proposes lessons after a job
that needed more than one try, and only lessons you accept with `/factory lessons accept`
land here. Edit or delete any line freely, and commit the file so every session and teammate
shares it.

## all

## spec-writer

- Infrastructure is Alchemy (`infra/alchemy/`, ADR-0012), not Terraform; the `s3.tf` storage buckets (including `pdf_temp`) were not ported, so a spec that needs a bucket, CORS or CSP origin must check `origin/main` first and make those steps a gate before the feature is enabled, not an `infra/` edit. (job 0009-u2-pdf-check)
- Before locking a size budget for `apps/marketing` (PRD says 120 KB script on `/`), measure the real `out/` first: the Next/React runtime alone is 133,751 gzipped bytes on Turbopack (135,741 on webpack) and every route ships 147-152 KB, so a budget below about 150 KiB can't be met without an architecture change. (job 0009-u5-lighthouse-mobile)
- When a spec adds or tightens a gate in `apps/marketing/lighthouserc.json` (for example SEO at `error`), list every other in-flight unit that changes what the audit sees (U4's noindex and Disallow-all `robots.txt` on non-prod builds fail `is-crawlable`), and say how `deploy` in `marketing-site.yml` behaves for dev and staging dispatches. (job 0009-u5-lighthouse-mobile)
- For a copy-claim AC in `apps/marketing` (a status such as "planned" or "available"), write the proof as a positive pin of the exact sentence (`grep -c "<full sentence>"` prints `1`) plus a negative regex; select files with `grep -rli`, not `-rl`, because a capitalised sentence start is skipped by a case-sensitive file filter and negative-only greps pass on the base. (job 0009-u9-fix-2)
- For an AC of the form "X wins whatever the preference is" in `services/triage`, require the test to also assert the preference feature was read (`result.features["site_output_preference"] == preference`); otherwise the matrix passes on the base and is not a red test for the change. (job 0005-u1-site-override)
- A new triage rule id (for example `R-SITE-PDF-01`) also needs the id pattern in `services/triage/src/mpa_triage/rules.py` and the id set in `test_every_rule_has_a_test` listed in the spec's file table, or they show up as unplanned drift. (job 0005-u1-site-override)
- When a pipeline Worker route adds columns to what `inventory:read` returns (ids, URLs from another table), put in the spec an AC or Open question on a committed real-Postgres proof of tenant isolation and any needed index (`publications.document_id`); the fake-DB unit tests can't prove either. (job 0005-u2-inventory-status)

## builder

- A public (`security: []`) route in `services/api/app/routes/public.py` that reads and parses an uploaded object must claim the run before reading it, with a conditional `put_object(..., IfNoneMatch="*")` marker, and return the stored body on a 412 or 409; otherwise repeated POSTs bypass the presign rate limit. (job 0009-u2-pdf-check)
- Any new setting that forms an S3 key prefix (such as `PUBLIC_PDF_CHECK_PREFIX`) needs a validator that requires a non-empty folder name ending in `/` and not starting with `/`, because an empty prefix lets a public route read or write at the shared bucket root. (job 0009-u2-pdf-check)
- In `apps/marketing/tests/unit/`, a stub-server test that asserts on a redirect `location` must build the expected URL from the same running server's own origin; never start a server, close it, and check against a second one, because the port differs. (job 0009-u3-env-build-values)
- Any `test:unit` script added to a workspace is run by the root `pnpm run test:unit` in `ci.yml` (blocking) and by the pre-commit hook, so it must pass on the CI Node version and with no network or built output. (job 0009-u3-env-build-values)
- In `marketing-site.yml`, pass `inputs.*` and `vars.*` into `run:` scripts through `env:` rather than `${{ }}` interpolation, set `persist-credentials: false` on every `actions/checkout`, and reject values that aren't `https://` URLs. (job 0009-u3-env-build-values)
- Any change to `apps/marketing/lighthouserc.json` must be run through the lighthouse gate with `NEXT_PUBLIC_SITE_ENV` unset and with `=dev` (and `=staging`), not only prod, because non-prod builds are `noindex` and score differently. (job 0009-u5-lighthouse-mobile)
- On `apps/marketing` pages, put `[overflow-wrap:anywhere]` on every `mailto:` link and other long unbreakable string (for example `security@makepdfaccessible.com`), because at 320px its min-content width widens the single grid column and pushes the form past the viewport (SC 1.4.10). (job 0009-u6-lead-forms)
- Before handing off a new marketing page or form, check at a 320px viewport that `main`'s right edge is at most 320; `pnpm test:a11y` runs only at Desktop Chrome width and the `SiteHeader.tsx` overflow hides page-level `scrollWidth`, so measure `main` instead. (job 0009-u6-lead-forms)
- In `apps/marketing/tests/forms.spec.ts`, every outcome test of a form (202, 429, 503 and network error, `/pilot/` and `/contact/`) must assert both the visible text and where focus lands (`toBeFocused()` on the alert or status heading); the network-error path (`status: 0` in `src/lib/api.ts`) is the one that gets skipped. (job 0009-u7-forms-tests)
- Playwright tests in `apps/marketing/tests/` that expect no request (empty submit, honeypot) still need a `page.route('**/v1/public/**', ...)` fallback, because PR builds are exported against the prod `NEXT_PUBLIC_API_BASE_URL` and a validation regression would POST to the live API before the assertion fails. (job 0009-u7-forms-tests)
- When you prove a `required-checks.yml` step by extracting it into a harness, assert that `GITHUB_OUTPUT` holds exactly one `run=` line and that the early-exit rows (merge_group, missing `HEAD^1`) print no summary line; with `any`, deleting an `exit 0` from a fail-closed branch survives. (job 0009-u8-required-checks)
- In `apps/marketing/tests/unit/procurement-claims.test.mjs`, a present-tense guard (`CLAIMS_TODAY`) must match the document name followed by `available`/`provided`/`in progress` anywhere in the same sentence (for example `/addendum[^.]*\bavailable\b/i`), not only fixed phrasings; a pinned fragment protects only the text before the clause that is mutated. (job 0009-u9-fix-2)
- In `dashboard/src/components/inventory/SitePicker.tsx`, the crawl row and any form added to it must be `flex-wrap` with `min-w-0`/`max-w-full` on selects; at 320px a new select plus button pushed the row's right edge from 402 to 715 (SC 1.4.10), so measure `main`'s right edge at 320px before handoff. (job 0005-u1-site-override)
- A React form test in `dashboard/` must prove `preventDefault` is called on submit (`fireEvent.submit(form)` returns `false`, or a listener asserts `event.defaultPrevented`), because jsdom doesn't navigate and deleting the line leaves every test green. (job 0005-u1-site-override)
- In `workers/pipeline/test/inventory.test.ts` the fake `withTenant` returns `itemRows` as written, whatever columns the SQL selects; when you add or change a SELECT or lateral column alias (`p.target_url AS pub_url`), also assert the full `expr AS alias` mapping in the SQL-text test for both the list and the item route. (job 0005-u2-inventory-status)

## review-security

## review-ux

## review-ui

## review-code

## review-tests

- For `services/api` tests built on the in-memory `FakeS3`, run boundary mutants (`> 0` to `> 1`, dropped validator clauses) and check that the fake can return the real S3 error codes (412, 409, `AccessDenied`, `InternalError`) on conditional writes, because a fake that only models the happy path leaves those branches unpinned. (job 0009-u2-pdf-check)
- For `apps/marketing/scripts/smoke-test.mjs` and the `marketing-site.yml` resolve step, run a hand-made mutant (for example `startsWith` in place of `===` on the redirect location) and confirm the test fails, because a green run on real code does not show the test can fail. (job 0009-u3-env-build-values)
- The `apps/marketing/scripts/*.test.mjs` suites (config gate tests) are not run by any CI job or by `ci.yml`'s path filters, so a green CI says nothing about them: require the builder's local `pnpm --filter mpa-marketing test` output and a mutant table. (job 0009-u5-lighthouse-mobile)
- For a test that imports a new module, "fails with `ERR_MODULE_NOT_FOUND`" is not red evidence; stub the export on the base and confirm the assertions fail, or kill a mutant of the behavior. (job 0009-u7-forms-tests)
- For a CI workflow job with no committed test, mutate the gated `run:` commands and install filters (for example drop `--filter mpa-marketing...`) as well as the fail-closed branches; a harness that only checks job wiring leaves those mutants alive. (job 0009-u8-required-checks)
- For marketing copy guards, mutate each clause of a lede one at a time (the text before, inside and after the pinned fragment) and confirm the committed test fails; a mutant that only changes the first clause leaves later-clause edits unproven. (job 0009-u9-fix-2)
- CI runs the dashboard `test:unit` with a pattern (`tests/unit`) that misses `dashboard/**/__tests__/*.test.tsx`, so a green CI proves nothing about them: demand the builder's local `pnpm --filter accesspdf-dashboard test` output and a mutant table, and list the gap in the decision for the PR reviewer. (jobs 0005-u1-site-override, 0005-u2-inventory-status)

## review-a11y

- Judge 1.4.10 reflow on `/pilot/`, `/contact/` and other new pages by `main`'s maximum right edge at 320px, not `document.scrollWidth`, which is 365 on every route from the known `SiteHeader.tsx` overflow. (job 0009-u6-lead-forms)

## approver

## shepherd

## triager
