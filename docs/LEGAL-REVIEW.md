# Legal review register

Last updated 2026-12-08. Live, editable copy (with a Status dropdown per item): [Legal review register](https://claude.ai/artifact/V7XXnMCnwV4BFwnTj4CDf8).

Twenty-two items need a lawyer before launch, and seven of them gate the first paid pilots and the first production evidence pack in December 2026. Each item says what to ask counsel, why it matters (with the document it comes from), the milestone it must clear before, and its status.

These are questions for counsel, not legal answers. Where an item names a law or a reading of one, that is what the docs assume and what counsel should confirm. When counsel answers, record it in the item's Status line and tick the item in the tracker.

Milestones come from [`business/BUSINESS-PLAN.md`](business/BUSINESS-PLAN.md): first paid pilots (Dec 2026), real remediation with evidence packs in production (S2, Dec 2026), verified tier (S4, Feb 2027), procurement package with SSO, SOC 2 Type I controls, ACR and HECVAT (S5, Mar 2027), LTI tool (S6, Q2 2027) and multi-region (S7, H2 2027).

## Tracker

Sorted by the milestone each item must clear first.

- [ ] **L2** Subprocessor list and vendor DPAs — before the first paid pilot (Dec 2026)
- [ ] **L3** Customer DPA and FERPA addendum — before the first paid pilot (Dec 2026)
- [ ] **L11** Terms, master agreement, pilot SOW — before the first paid pilot (Dec 2026)
- [ ] **L22** Website terms, privacy policy and subprocessor page drafts — before the WordPress plugin's directory review (Dec 2026)
- [ ] **L1** 3-year compliance-mode evidence retention — before the first production evidence pack (S2, Dec 2026)
- [ ] **L10** AI-generated alt text — before AI alt text reaches customer documents (S2, Dec 2026)
- [ ] **L16** PDFix licence and SaaS addendum — before signing PDFix (S2, Dec 2026)
- [ ] **L18** Open-source licences (veraPDF, PyMuPDF) — before production processing (S2, Dec 2026)
- [ ] **L5** Public-sector terms, cooperative contracts, insurance — before the first co-op application (Q4 2026)
- [ ] **L7** Marketing claims and accuracy report — before public site launch, then every copy change
- [ ] **L12** Privacy policy, email consent, cookies — before the free tools go public
- [ ] **L14** Crawler and free website report — before the free website report goes public
- [ ] **L8** Triage exception recommendations and guides — before triage plans go to pilots (S1) and guides publish
- [ ] **L21** Which linked PDFs are in scope: other organisations' sites and the school's hosted services — before triage plans go to pilots (S1)
- [ ] **L17** Adobe PDF Services terms — before the Adobe adapter touches customer documents
- [ ] **L20** Verified-tier reviewer contracts — before the verified tier (S4, Feb 2027)
- [ ] **L19** SOC 2 auditor and automation platform — before evidence collection starts (E3)
- [ ] **L4** HECVAT answers — before the first HECVAT submission (S5, Mar 2027)
- [ ] **L9** Our ACR/VPAT and accessibility statement — statement at site launch; ACRs by S5 (Mar 2027)
- [ ] **L15** Service level agreement — before the first SLA contract (S5, Mar 2027)
- [ ] **L13** Data residency statement — before the HECVAT residency answer (S5) or any non-US prospect
- [ ] **L6** LTI course content and FERPA — before the LTI tool reaches customers (S6, Q2 2027)

## Evidence retention

### L1. Three-year compliance-mode retention of evidence packs

- **Ask counsel:** Is a 3-year default retention, extendable per tenant to 7 years and never shortened, defensible for public universities? Does it fit complaint and limitation windows under ADA Title II and Section 504, state records-retention schedules and public-records (FOIA) requests? How should the contract handle a customer's demand to delete data we technically cannot delete before retention ends (contract termination, a FERPA destruction clause, a state privacy request, a litigation hold)? Is tombstoning the pack and letting it expire at retention end an acceptable answer? Do packs hold personal data (reviewer ids, text excerpts, alt text describing people) that changes this?
- **Why it matters:** In compliance mode nobody, including us and AWS root, can delete or shorten an object's retention, so a wrong default is permanent for every pack written. [ADR-0004](adr/0004-evidence-pack-as-unit-of-delivery.md) says "Confirm with legal counsel before the first customer pack is written"; [`REMEDIATION-PIPELINE-PRD.md`](REMEDIATION-PIPELINE-PRD.md) open question 2 and [`ADR-COMPLETION-PLAN.md`](ADR-COMPLETION-PLAN.md) section 3 repeat it. Deletion behaviour is in [`ENTERPRISE-READINESS-PRD.md`](ENTERPRISE-READINESS-PRD.md) acceptance 11.
- **Needed before:** the first customer evidence pack is written to the production (compliance-mode) bucket, S2, Dec 2026. Dev and staging use governance mode and are not blocked.
- **Status:** Decided internally (3 years, 1 to 7 range, increase-only). Counsel's written confirmation not yet obtained.

## Subprocessors and data processing terms

### L2. Subprocessor list and each vendor's DPA

- **Ask counsel:** Are each vendor's standard online DPA and terms enough for what we promise customers, or do any need a negotiated addendum? Is Anthropic a subprocessor when we reach Claude only through Amazon Bedrock, or is AWS the only processor? How much notice must customers get before we add or change a subprocessor? Which vendors must appear on the public list versus the DPA schedule?
- **Why it matters:** Higher-ed procurement and the FERPA addendum both rely on this list. [ADR-0013](adr/0013-hybrid-cloudflare-aws-hosting.md) makes Cloudflare, AWS and the database vendor three subprocessors on the HECVAT and DPA; [`ENTERPRISE-READINESS-PRD.md`](ENTERPRISE-READINESS-PRD.md) Feature 6 names Anthropic via Bedrock, Stripe and the CRM; [`research/identity-options-2026-10.md`](research/identity-options-2026-10.md) adds WorkOS if adopted. The trust page (`apps/marketing/src/app/trust/page.tsx`) lists only AWS, a payment processor and an email provider, so it already omits Cloudflare and Neon.
- **Needed before:** the first paid pilot (Dec 2026). Fix the trust page as soon as the list is confirmed.
- **Status:** Draft public list at `/subprocessors/` (PR 219, see L22); trust page now names every vendor and links it. Vendor DPAs not yet reviewed.

| Vendor                  | What it does for us                                         | Customer content?                    | Source                                    | Confirm with counsel                                                  |
| ----------------------- | ----------------------------------------------------------- | ------------------------------------ | ----------------------------------------- | --------------------------------------------------------------------- |
| Cloudflare              | Web apps, API, Workflows, PDF Containers, R2 storage        | Yes, all documents                   | ADR-0013                                  | DPA covers Workers, Containers and R2; where processing happens (L13) |
| AWS                     | Evidence bucket (S3 Object Lock), KMS signing, Bedrock, SES | Yes: evidence, model inputs          | ADR-0004, ADR-0011, ADR-0013              | DPA; Bedrock no-training and no-retention terms                       |
| Neon                    | Managed Postgres (us-east-1)                                | Yes: metadata, users, audit log      | `ENTERPRISE-READINESS-SPECS.md` Spec 1    | DPA and current SOC 2 Type II report, as the spec says to confirm     |
| Anthropic (via Bedrock) | Claude models for alt text, QA, triage                      | Through AWS only                     | ADR-0011                                  | Whether it is a subprocessor at all                                   |
| Stripe                  | Billing and invoices                                        | Billing contacts only                | `ENTERPRISE-READINESS-PRD.md`             | DPA; tax-exempt public buyers                                         |
| CRM (not chosen)        | Leads from free tools                                       | Contact data                         | `ADR-COMPLETION-PLAN.md` section 3        | DPA once chosen                                                       |
| PDFix                   | Tagging engine inside our containers                        | Only if its licence check sends data | `research/pdfix-licensing-2026-10.md` Q13 | See L16                                                               |
| Adobe PDF Services      | Second tagging engine (fallback)                            | Yes, documents leave our cloud       | ADR-0003                                  | See L17                                                               |
| WorkOS (optional)       | SCIM directory sync per deal                                | User directory data                  | `research/identity-options-2026-10.md`    | DPA if adopted                                                        |

### L3. Customer DPA and FERPA addendum

- **Ask counsel:** Draft the customer DPA and FERPA addendum. Can we act as a "school official" with a legitimate educational interest under the institution's direct control? What do we owe on re-disclosure, breach notice timing and destruction at contract end, given L1? Which state student-privacy laws apply to our first markets (the docs name Colorado, Texas, Illinois and California for accessibility; their privacy laws are a separate question), and should we sign a standard agreement such as the Student Data Privacy Consortium's?
- **Why it matters:** [`ENTERPRISE-READINESS-PRD.md`](ENTERPRISE-READINESS-PRD.md) lists a FERPA DPA template among the compliance artifacts, and [`ADR-COMPLETION-PLAN.md`](ADR-COMPLETION-PLAN.md) section 3 says to commission the DPA. The marketing site already says the FERPA addendum is "Available on request" (`apps/marketing/src/content/site.ts`, `/solutions/higher-ed`), but no addendum exists yet.
- **Needed before:** the first paid pilot (Dec 2026). Change the site wording now, or have the document ready.
- **Status:** Not started. Site claims it is available.

## Higher-ed procurement and public-sector contracts

### L4. HECVAT answers

- **Ask counsel:** Review the HECVAT Full answers before the first submission. Which answers become contractual representations when a university attaches the HECVAT to the contract? How should answers about planned controls (SOC 2, pen test, residency) be worded so they are honest and not promises?
- **Why it matters:** [`ENTERPRISE-READINESS-PRD.md`](ENTERPRISE-READINESS-PRD.md) acceptance 10 and Feature 6 require HECVAT Full; ADR-0013 says the residency answer must be stated precisely before it is written; ADR-0010 relies on account isolation for "a clean answer for HECVAT and SOC 2". The site already shows "HECVAT Full: In progress".
- **Needed before:** the first HECVAT submission, at latest S5 (Mar 2027).
- **Status:** Not started (no `docs/compliance/HECVAT.md` yet).

### L5. Public-sector contract terms, cooperative contracts and insurance

- **Ask counsel:** Which of our standard terms public universities usually cannot accept (indemnity, governing law, limitation of liability, auto-renewal), and what fallback positions should we hold? What do cooperative contracts (Washington DES 02024 through a partner, Minnesota master contracts, E&I, Sourcewell, TIPS) require of us, including pricing commitments and the partner agreement? Which of our documents become public under state records laws once submitted? What insurance (cyber, technology errors and omissions) and coverage limits do these contracts require? Sales tax on SaaS for tax-exempt buyers is a question for an accountant.
- **Why it matters:** [`business/BUSINESS-PLAN.md`](business/BUSINESS-PLAN.md) plans cooperative applications from Q4 2026, budgets for "legal, audits, insurance", lists a W-9 among procurement documents and plans pilots under signature thresholds.
- **Needed before:** the first cooperative-contract application (Q4 2026) and the first public-entity order form.
- **Status:** Not started.

### L6. Course content through the LTI tool

- **Ask counsel:** Once the LTI tool reads course files, which of those files are FERPA education records, and does storing course ids and titles (never rosters or grades) keep us within the FERPA addendum from L3? Are LMS vendors' partner terms (Canvas, Blackboard, D2L, Moodle) a concern for our use of their APIs?
- **Why it matters:** [`INTEGRATIONS-PRD.md`](INTEGRATIONS-PRD.md) Feature 3 (LTI 1.3 tool) says "we store course ids and titles, never rosters or grades"; the business plan starts with public-website content specifically because it is "not FERPA-scoped". The LTI tool is where that changes.
- **Needed before:** the LTI tool reaches a customer, S6 (Q2 2027).
- **Status:** Not started.

## Accessibility claims and liability

### L7. Marketing claims, comparisons and the published accuracy report

- **Ask counsel:** Review all marketing copy, pricing pages and sales material for compliance claims. Are "remediated and validated", "verified by a reviewer" and the evidence-pack wording safe, and what disclaimer belongs next to them? What substantiation do we need behind the monthly published accuracy by document class (`/accuracy`)? If sales material compares us with named competitors or quotes institutions (the business plan cites CSU's comment on its own tool), is that fair to use? Is the banned-phrase list in `apps/marketing/src/content/banned-phrases.json` complete?
- **Why it matters:** The FTC fined accessiBe $1M in 2025 over claims that its software made sites compliant; [`business/BUSINESS-PLAN.md`](business/BUSINESS-PLAN.md) rates "quality and claims liability" a High risk and commits to "legal review of all marketing copy". [`PLATFORM-PRD.md`](PLATFORM-PRD.md) principle 7 bans "automatic compliance" language and its non-goals say "Not a guarantee of legal compliance. We produce evidence; counsel decides." [`MARKETING-SITE-PRD.md`](MARKETING-SITE-PRD.md) plans a legal review checklist in the PR template.
- **Needed before:** the marketing site's public launch, then for each copy change and before `/accuracy` publishes its first figures.
- **Status:** Banned-phrase CI exists. No counsel review yet; no legal checklist in the PR template.

### L8. Triage recommendations that cite Title II exceptions, and the resource guides

- **Ask counsel:** The triage engine recommends `delete`, `archive`, `exempt_third_party` and `exempt_archived`, citing 28 CFR 35.201 and the pre-existing and archived content exceptions. Does recommending these expose us to liability if a customer relies on them, or risk looking like legal advice? What disclaimer wording should the dashboard, exports and plan PDFs carry? Review the planned guides (Title II deadline explainer, exceptions and archiving, state-law guides for CO, TX, IL and CA, RFP language, HTML-first policy template) before they publish.
- **Why it matters:** [`INVENTORY-TRIAGE-PRD.md`](INVENTORY-TRIAGE-PRD.md) non-goal: "Not legal advice. Rule ids cite the regulation section; the UI states that counsel makes the final call." The rule table (R-3P-01, R-ARCH-01) already tells customers to verify. The guides are listed in [`MARKETING-SITE-PRD.md`](MARKETING-SITE-PRD.md) under `/resources`.
- **Needed before:** triage plans go to pilot customers (S1) and before the guides are published.
- **Status:** Not started.

### L9. Our own accessibility conformance report (ACR/VPAT) and accessibility statement

- **Ask counsel:** An ACR is a representation buyers rely on in procurement. Who should sign it, how should partial support and known issues be worded, and what is our exposure if an auditor or user later finds it inaccurate? Review the accessibility statement on `/accessibility`.
- **Why it matters:** [`PLATFORM-PRD.md`](PLATFORM-PRD.md) acceptance 11 and [`ENTERPRISE-READINESS-PRD.md`](ENTERPRISE-READINESS-PRD.md) Feature 6 require VPAT 2.5 ACRs for the dashboard, marketing site and evidence PDFs; [ADR-0005](adr/0005-html-first-output.md) adds one for the HTML template. A product that sells accessibility is judged harder on its own.
- **Needed before:** the accessibility statement at site launch; the ACRs before the procurement package, S5 (Mar 2027).
- **Status:** ACR for the dashboard shown as "In progress" on the site. No counsel review.

### L21. Which linked documents are in scope: other organisations' sites and the school's hosted services

- **Ask counsel:** Under the DOJ Title II web rule (28 CFR part 35, subpart H), is a public institution responsible for PDFs that its site links to but that live on another organisation's site (for example a partner college's or a state agency's page)? Our working reading is that those are third-party content: we list them as `external`, leave them out of cost and priority, and the R-3P-01 rule says "verify who publishes it" (28 CFR 35.201(c) and the "content posted by third parties" discussion). Is that right, and does linking to the file, or embedding it, change anything? Separately, we treat PDFs on services the institution itself runs as its own and in scope: its SharePoint or OneDrive tenant (for example `wcquakers-my.sharepoint.com` for Wilmington College), Box, Google Drive, and CDN or site-builder file hosts the site uses (for example `static1.squarespace.com`). Is that right, including files a staff member shares from a personal OneDrive?
- **Why it matters:** The crawler decides from this what to fetch and price (Inventory Spec 2; `mpa_crawler.crawler.HOSTING_SERVICES`, the per-site `owned_hosts` and `excluded_hosts`), and the plan PDF and dashboard tell customers what they must fix. Raised by Bob on 2026-12-07 after a dev crawl of wilmington.edu listed PDFs on walsh.edu, ohio.gov and the college's own SharePoint. Bob agreed with the working reading above, pending counsel.
- **Needed before:** triage plans go to pilot customers (S1), with L8.
- **Status:** Not started.

## AI-generated content

### L10. Alt text, descriptions and QA judgments produced by Claude on Bedrock

- **Ask counsel:** Must we disclose to customers, and to end readers, that alt text and figure descriptions are machine-generated? Who is responsible for an inaccurate or offensive description, and what customer review duty should the terms set (the verified tier is the human check)? Who owns model outputs, and can we assign them to customers under the AWS Bedrock and Anthropic terms? Does Bedrock's no-training and no-retention position support our "customer content is never used to train models" promise as written? What care is needed when images show people, especially minors (descriptions of race, gender or disability)? Do Anthropic's usage policies restrict any of our uses?
- **Why it matters:** [ADR-0011](adr/0011-bedrock-model-strategy.md) uses Claude Opus 5.5 for alt text and semantic QA and records the model in every evidence pack; [`REMEDIATION-PIPELINE-SPECS.md`](REMEDIATION-PIPELINE-SPECS.md) Spec 6 builds the alt-text step and the review workbench; the trust page already says "Customer content is never used to train models". Inaccurate alt text can itself be an accessibility failure, so it ties back to L7.
- **Needed before:** AI alt text reaches customer documents, S2 (Dec 2026).
- **Status:** Not started.

## Terms, privacy and data residency

### L11. Terms of service, master agreement, order form and pilot SOW

- **Ask counsel:** Draft the customer terms and a pilot statement of work. Key points: a warranty disclaimer that we do not guarantee legal compliance; the liability cap and its carve-outs; IP indemnity both ways; the licence customers grant us to process their documents and create derivative files (tagged PDFs, HTML conversions, Accessible Link copies, publish-back into their CMS); who owns those outputs; acceptable use; suspension and termination; data return and deletion consistent with L1. The terms must pass through what PDFix, Adobe and AWS require of our end users (L16, L17).
- **Why it matters:** [`ADR-COMPLETION-PLAN.md`](ADR-COMPLETION-PLAN.md) section 3 says to "commission the privacy policy, terms, SLA and DPA"; [`MARKETING-SITE-PRD.md`](MARKETING-SITE-PRD.md) plans `/legal/terms`; the business plan targets five signed pilot SOWs in Dec 2026. [`INTEGRATIONS-PRD.md`](INTEGRATIONS-PRD.md) publishes converted HTML back into customer sites.
- **Needed before:** the first paid pilot (Dec 2026).
- **Status:** Website terms drafted at `/terms/` (PR 219, see L22). Master agreement, order form and pilot SOW not started.

### L12. Privacy policy, email consent and the cookieless-analytics claim

- **Ask counsel:** Draft the privacy policy and confirm which US state privacy laws apply at our size. Is the free-report form's consent checkbox wording enough to email the report and follow up with sales (CAN-SPAM)? Can the site truly run without a cookie banner with cookieless analytics and Turnstile? What goes in the retention schedule and deletion certificate?
- **Why it matters:** [`MARKETING-SITE-PRD.md`](MARKETING-SITE-PRD.md) collects work email with consent and sends leads to the CRM, and principle 8 says "no cookie banner needed for the default configuration"; [`ENTERPRISE-READINESS-PRD.md`](ENTERPRISE-READINESS-PRD.md) Feature 6 calls for a retention schedule, deletion procedure and certificate, and a cookie policy.
- **Needed before:** the free website report and free PDF check go public.
- **Status:** Privacy policy drafted at `/privacy/` (PR 219, see L22). Consent wording and cookie questions still open.

### L22. Website terms, privacy policy and subprocessor page (drafts in PR 219)

- **Ask counsel:** Review and rewrite the three draft pages: `/terms/` (`apps/marketing/src/app/terms/page.tsx`), `/privacy/` and `/subprocessors/`. They follow common practice of comparable vendors (Siteimprove's master subscription agreement, Instructure's and Anthology's privacy notices) and each is marked "Draft pending legal review". Decisions the drafts make that counsel should confirm or change:
  1. **Legal entity, state and address.** The pages say "Make PDF Accessible" and "the laws of the state where Make PDF Accessible is organized"; name the entity, its state and a notice address.
  2. **Governing law and venue.** Private customers: our state; public entities: their own state's law and courts. No arbitration or class-action waiver. Right for our market?
  3. **Liability cap.** 12 months of fees, mutual, with carve-outs for payment, IP defense, confidentiality and data protection breaches, gross negligence, fraud and willful misconduct. Should data breaches have a separate, higher cap (a "super cap") rather than being uncapped?
  4. **Indemnities.** We defend IP claims; the customer defends claims about its content, except public entities that cannot indemnify. Is that enough?
  5. **Renewal and fees.** Auto-renewal with 30 days' notice, 60 days' notice of price changes, net 30, suspension after 30 days overdue plus 10 days' notice, non-appropriation for public entities. Do these work with card payments through Stripe Checkout for the Starter plan?
  6. **Outputs ownership.** Customers own outputs once paid. Consistent with the AWS Bedrock and Anthropic terms (L10)?
  7. **Service data.** We may use de-identified operational data (error rates, timings) without content. Is the wording narrow enough for FERPA addenda?
  8. **Changes to terms.** Material changes for paid plans take effect at renewal, with 30 days' email notice. Enforceable for online terms?
  9. **FERPA school-official language** in the privacy policy, written ahead of the addendum (L3). It says the addendum is planned, not available.
  10. **AI wording.** "Customer content is never used to train models" and "the model provider does not receive your content". Amazon Bedrock's default retention mode may keep prompts and outputs for abuse detection inside AWS. Should we set Bedrock to its no-retention mode, or disclose the abuse-detection retention?
  11. **Retention promises.** Deletion within 24 hours of a customer delete, a 30-day export window after termination, form submissions kept up to 2 years, the 7-year audit log, write-once evidence packs (L1). Confirm each is implemented before launch; the 24-hour deletion and the deletion certificate are not built yet.
  12. **State privacy laws.** The policy honors access, correction, deletion and appeal requests for everyone and says we do not sell or share for cross-context advertising. Which state laws apply to us, and do we need state-specific notices?
  13. **Children.** Says we do not knowingly collect directly from children under 13; information about younger students arrives only in school documents. Is that enough for K-12 customers under COPPA's school-authorization approach?
  14. **Data location.** Says database, evidence and AI are in the US and document storage is placed in eastern North America (R2 location hint, not a jurisdiction guarantee). See L13.
  15. **Subprocessor changes.** 30 days' notice to customers who ask, an objection right and a refund if there is no alternative. Market standard?
  16. **Breach notice.** "Without undue delay and within the time their agreement sets." Set a number of hours in the DPA?
  17. **A privacy contact address.** Pages use hello@makepdfaccessible.com; add privacy@ and legal@?
  18. **Entity names** on `/subprocessors/` (Neon is part of Databricks; Attio's hosting region not stated).
- **Why it matters:** The WordPress plugin's readme links `/terms/` and `/privacy/` as its external-service disclosure, which WordPress.org reviewers check (guideline 6). The plugin goes to WordPress.org review in December 2026, and review takes weeks. Merging PR 219 deploys the pages to makepdfaccessible.com.
- **Needed before:** a WordPress.org reviewer reads the plugin (weeks after 2026-12-08), and before the first paid pilot (Dec 2026).
- **Status:** Drafts in PR 219, not merged. Bob's legal team will review and rewrite.

### L13. Data residency statement

- **Ask counsel:** What can we truthfully promise about where data is processed and stored, given that Cloudflare runs Workers and Containers in many locations while R2, Neon and Bedrock (US inference profiles) are US-pinned? How should the HECVAT answer and the DPA word it? What do Canadian and EU institutions need (for example provincial public-sector privacy laws, GDPR) before we sell to them?
- **Why it matters:** [ADR-0013](adr/0013-hybrid-cloudflare-aws-hosting.md) says: "Before the HECVAT residency answer is written, we confirm which placement controls keep processing in the US ... and state the answer precisely." [ADR-0011](adr/0011-bedrock-model-strategy.md) pays about 10% more for US inference profiles to buy "the data residency statement". [`PLATFORM-PRD.md`](PLATFORM-PRD.md) open question 3 and [`ENTERPRISE-READINESS-PRD.md`](ENTERPRISE-READINESS-PRD.md) open question 3 defer a second region to S7.
- **Needed before:** the HECVAT residency answer (S5, Mar 2027), and before any non-US prospect.
- **Status:** Not started. Technical placement facts still to confirm with Cloudflare.

### L14. Crawler and the free website report

- **Ask counsel:** Anyone can request a free report for any domain, not only their own. Is crawling a third party's public site and emailing the findings to the requester a problem (site terms of use, computer-misuse laws, defamation if the report is wrong)? Are temporary copies of fetched PDFs, kept only long enough to extract metadata, acceptable under copyright? [`INVENTORY-TRIAGE-PRD.md`](INVENTORY-TRIAGE-PRD.md) open question 4 asks counsel to confirm that keeping only metadata is right.
- **Why it matters:** [`INVENTORY-TRIAGE-PRD.md`](INVENTORY-TRIAGE-PRD.md) acceptance 9 and 10 (robots.txt respected, documented user agent, 4 requests per second) and [`INVENTORY-TRIAGE-SPECS.md`](INVENTORY-TRIAGE-SPECS.md) Spec 7; the `/bot` page documents the crawler.
- **Needed before:** the free website report goes public.
- **Status:** Open question 4 unanswered.

### L15. Service level agreement

- **Ask counsel:** Review the SLA terms: the 99.9% commitment for System plans, service credits as the sole remedy, exclusions (scheduled maintenance, customer causes, upstream outages at Cloudflare, AWS or Neon), and how our SLA sits against those vendors' own SLAs.
- **Why it matters:** [`business/BUSINESS-PLAN.md`](business/BUSINESS-PLAN.md) sells a 99.9% SLA on System/Enterprise; [`ENTERPRISE-READINESS-PRD.md`](ENTERPRISE-READINESS-PRD.md) principle 9 says SLOs come before an SLA; the trust center plans `/legal/sla`.
- **Needed before:** the first contract that includes an SLA, at latest S5 (Mar 2027).
- **Status:** Not started.

## Licences, SOC 2 and staffing

### L16. PDFix SDK licence and multi-tenant SaaS addendum

- **Ask counsel:** Review the PDFix Deployment License (Rev 08-2023) and the addendum we request. Will PDFix confirm in writing that our institutions are "End users" under §4(d), and that §4(e) (no "competitive" works, while PDFix sells remediation services itself) and §4(f) (custom development for third parties) don't apply to us? Can the reference-site clause be waived? Which entity licenses us (PDFix-US LLC or PDFix s.r.o. in Slovakia), under which law? Liability is capped at fees paid: is that acceptable, and will PDFix indemnify us against IP claims? What does the licence check transmit (no document content may leave our environment, for FERPA)?
- **Why it matters:** PDFix is the first production engine ([ADR-0003](adr/0003-pluggable-engine-pdfix-first.md)), so real remediation in S2 depends on this licence. [`research/pdfix-licensing-2026-10.md`](research/pdfix-licensing-2026-10.md) lists 15 questions (8, 9, 12, 13 and 15 are the legal ones); [`ADR-COMPLETION-PLAN.md`](ADR-COMPLETION-PLAN.md) section 3 says "have counsel review the addendum".
- **Needed before:** signing the PDFix licence, which gates Pipeline Spec 3 and real remediation (S2, Dec 2026).
- **Status:** Outreach drafted; PDFix not yet contacted as of the research note (10 Oct 2026).

### L17. Adobe PDF Services terms

- **Ask counsel:** Do Adobe's PDF Services terms let us use Auto-Tag inside a multi-tenant SaaS for our customers? Where does Adobe process and keep the documents we send, for how long, and may it use them to train models? Is that compatible with our FERPA addendum and residency statement?
- **Why it matters:** [ADR-0003](adr/0003-pluggable-engine-pdfix-first.md) makes Adobe Auto-Tag the second engine and the business plan's fallback if PDFix terms change. Unlike PDFix, it sends customer documents to Adobe's cloud, so Adobe becomes a subprocessor (L2).
- **Needed before:** the Adobe adapter processes any customer document.
- **Status:** Not started.

### L18. Open-source licences in what we run

- **Ask counsel:** Confirm that running veraPDF (GPLv3+ or MPLv2+, our choice) unmodified in our own containers is not distribution, and that choosing MPL covers us if we ever ship images, as in a dedicated deployment for a System-tier customer (ADR-0013). The worker depends on PyMuPDF (`services/worker/requirements.txt`), which is licensed AGPL-3.0 or commercially: does a hosted service that uses it need a commercial licence or source disclosure? Should we run a licence scan over all Python and npm dependencies? The WordPress plugin is GPLv2 or later; confirm that is fine for a plugin that calls our paid API.
- **Why it matters:** [`research/pdfix-licensing-2026-10.md`](research/pdfix-licensing-2026-10.md) covers veraPDF; ADR-0013 offers dedicated Cloudflare and AWS accounts for System-tier customers; `integrations/wordpress/make-pdf-accessible.php` declares GPLv2.
- **Needed before:** production processing of customer documents (S2, Dec 2026).
- **Status:** Not started. PyMuPDF is newly flagged here.

### L19. SOC 2 auditor and compliance-automation contracts

- **Ask counsel:** Review the SOC 2 auditor's engagement letter (scope: Security, Availability, Confidentiality; Type I then Type II), the compliance-automation platform's contract and data access (Vanta, Drata or Secureframe, reading Cloudflare, AWS, Neon, GitHub and the HR system), and the NDA terms on which we share reports with customers. Are the site's public timelines ("Planned within nine months of launch" for Type I, eighteen for Type II) safe to state?
- **Why it matters:** [`PLATFORM-PRD.md`](PLATFORM-PRD.md) and [`ENTERPRISE-READINESS-PRD.md`](ENTERPRISE-READINESS-PRD.md) require Type I by month 9 and Type II by month 18; the enterprise PRD's open question 1 is the vendor choice before E6; the business plan dates the Type II report Mar 2028 and budgets $0.2M for compliance.
- **Needed before:** signing the automation platform and auditor, before evidence collection starts (E3) and the Type I window opens.
- **Status:** Not started; vendor not chosen.

### L20. Reviewers for the verified tier

- **Ask counsel:** Draft the contractor agreement for certified reviewers: confidentiality, FERPA obligations when they see customer documents, IP assignment of their edits, and whether they are correctly classified as contractors. If we partner with a remediation vendor instead, it becomes a subprocessor (L2) and needs its own DPA.
- **Why it matters:** [`business/BUSINESS-PLAN.md`](business/BUSINESS-PLAN.md) plans an in-house lead plus "contracted certified accessibility professionals"; [`PLATFORM-PRD.md`](PLATFORM-PRD.md) open question 2 asks own pool or partner before S4. Reviewer sign-off is recorded in the evidence pack (ADR-0004).
- **Needed before:** the verified tier launches, S4 (Feb 2027), and before the Q1 2027 pre-contracting of reviewer capacity.
- **Status:** Not started.

### Not in the docs yet, worth raising

- Trademark clearance for "Make PDF Accessible", a descriptive name.
- Company formation and IP assignment from founders and early contractors, before the first investor or acquirer diligence.
