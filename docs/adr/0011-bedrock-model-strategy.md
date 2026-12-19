# ADR-0011: Anthropic Claude models on Amazon Bedrock, configured by role, invoked through US inference profiles, with an eval set gating any model change

- **Status:** Accepted
- **Date:** 2026-09-28 (accepted 2026-10-10 with current models, US inference profiles and the bedrock-runtime client; amended 2026-12-06: callers run on Cloudflare; optional AI Gateway with payload logging off)
- **Deciders:** Founder (product and engineering)
- **Scope:** All LLM use in the pipeline (alt text, semantic QA, triage classification) and future features
- **Related:** `docs/REMEDIATION-PIPELINE-PRD.md`, `docs/INVENTORY-TRIAGE-PRD.md`, ADR-0004, ADR-0013

## Context

The pipeline needs vision-and-language models for figure descriptions, structured judgments for semantic QA (reading order, heading levels, table headers, alt-text adequacy), and cheap classification for triage features. The existing code calls Bedrock with an outdated hard-coded model id (`services/functions/structure/services.py`) and the IAM policy in `infra/terraform/processing-lambdas.tf` allows only older model ARNs. Customers require that their content is not used to train models, that data stays in their region, and that we can state which model produced which output (the evidence pack records it). Model quality on charts and reading order is the difference between a checker pass and a useful document, so any model change must be measured, not assumed.

Constraints: cost of goods under $0.055 per page; Bedrock throughput quotas; AWS-native procurement (Bedrock spend counts toward AWS commitments; no separate vendor for procurement).

## Decision

We will invoke Anthropic Claude models on Amazon Bedrock through the Anthropic SDK's Bedrock client, with model ids set per role in configuration and recorded in every evidence pack: `BEDROCK_MODEL_ALT_TEXT` and `BEDROCK_MODEL_SEMANTIC_QA` default to Claude Opus 5.5, and `BEDROCK_MODEL_CLASSIFY` defaults to Claude Haiku 5.5. Claude Sonnet 5.5 is the designated cost step-down for bulk alt text and QA, adopted per role only when the eval set shows no quality loss.

These models are invoked only through inference profiles. We use the US geographic profiles (`us.anthropic.claude-opus-5-5`, `us.anthropic.claude-sonnet-5-5`, `us.anthropic.claude-haiku-5-5`), so requests are processed in US regions, not global profiles. Calls go through the bedrock-runtime API (the SDK's `AnthropicBedrock` client). The Mantle endpoint is reconsidered once it serves every configured model: on 2026-10-10 it returned "does not exist" for Sonnet 5.5 and Haiku 5.5, observed while the account's access to 5.x models was on hold. Prompts are versioned files. Every judgment uses structured outputs (`output_config.format`), not forced tool calls, which Opus 5.5 rejects. Effort is set per role: Opus 5.5 always thinks, and thinking tokens are billed as output. Bedrock Guardrails are enabled for PII in figure descriptions. No customer content is used for training (Bedrock's default), and the model id and prompt version are part of the artifact cache key (ADR-0001). The callers run on Cloudflare (ADR-0013): the `pipeline` Container calls Bedrock with short-lived credentials from IAM Roles Anywhere. Calls may go through Cloudflare AI Gateway's Bedrock provider for rate limiting and metadata logs, always with `cf-aig-collect-log-payload: false` so prompts, images and outputs are never stored at Cloudflare, once a spike shows the `AnthropicBedrock` client signs correctly through the gateway; until then they go to bedrock-runtime directly.

## Alternatives Considered

- **Call Anthropic's API directly** — Same models, but adds a vendor and data-flow to the compliance program and moves spend off AWS commitments; Bedrock keeps data inside the customer's expected boundary.
- **Amazon Nova or Titan models** — Lower cost, but weaker on chart understanding and structured judgments in our early tests; keep as a future eval candidate.
- **Amazon Rekognition and Textract only for alt text** — Labels and text are not descriptions; the existing `alt_text` function's Rekognition path produces checker-satisfying but meaningless text.
- **Fine-tune a small model** — Premature; no eval set or labeled data yet.

## Consequences

**Positive**

- Highest available quality on the judgments that matter; one vendor boundary (AWS); versioned, auditable model use.

**Negative / Trade-offs**

- Opus-tier pricing dominates LLM cost per page; the eval-gated step-down to Sonnet is how margins are protected. At the Price List's US ("standard") rates on 2026-10-10, Opus 5.5 costs $4.40 input and $22 output per million tokens, and Sonnet 5.5 half that. A rough estimate puts AI cost at $0.03 to $0.065 per page on Opus 5.5 and $0.014 to $0.033 on Sonnet 5.5, against a $0.055 target for the whole page.
- US geographic profiles cost about 10% more than global profiles; that premium buys the data residency statement. Bedrock model availability by region can lag.

**Neutral / Follow-ups**

- Replace the IAM policy in `processing-lambdas.tf`. Its `model/` ARNs match no Bedrock resource. Grant the inference-profile ARNs plus the foundation-model ARNs in every region the US profiles route to, on the Roles Anywhere role the `pipeline` Container assumes (ADR-0013), not on Lambda roles. Replace the hardcoded Claude 3.5 Sonnet id in `services/functions/structure/services.py` and the worker config with the per-role settings.
- Build the eval set (`docs/eval/`) by slice P1, not P3: the per-page cost target depends on the Sonnet step-down. Publish accuracy monthly.
- New accounts start with 5.x models unavailable (applied token quotas of 0 against defaults of 30M, 6M and 10M per minute for Opus, Sonnet and Haiku 5.5). The dev account's hold needs an AWS Support case. Expect the same in prod.

## Amendments

- 2026-12-06 (ADR-0013): Bedrock stays the only model path, but its callers run in Cloudflare Containers with IAM Roles Anywhere credentials. AI Gateway may front the calls with payload logging off. Calling Anthropic's API directly remains rejected for the reasons above.

## Procurement status

- 2026-12-07: AWS Support case 179665658000929 filed in the dev account (403030570295), us-east-1. The Bedrock playground returned "Error 403: anthropic.claude-sonnet-5-5 is not available for this account", so the account has a hold on Claude 5.x models, not only zero quotas. The case asks to lift the hold and set cross-Region tokens-per-minute quotas of 1M (Opus 5.5), 1M (Sonnet 5.5) and 500k (Haiku 5.5). The prod account (774697187580) needs its own case before go-live, at about 5M, 5M and 1M (one Campus job at 200 pages in parallel is about 3.2M tokens a minute, estimated).
- 2026-12-10: PDFix said on a call that its AI components (listed in its marketplace) can run as local models in Docker containers on Cloudflare or AWS. If its table and structure models hold up in the 30-day trial starting 2026-12-27, some of those steps would need no Bedrock calls; alt text and semantic checks stay on Bedrock until evaluated. See ADR-0003 for the licence terms.
- 2026-12-19: AWS replied to case 179665658000929: Bedrock access is granted in the dev account (403030570295). The pipeline's AI steps (figure alt text, `ALT_TEXT_MODE=bedrock`, and semantic QA, `QA_MODE=bedrock`) are turned on in dev and staging (`bedrockAiSteps` in `infra/alchemy/src/config.ts`); prod stays on the stub and rules until its own account has access. The granted quotas and model availability are read with the `Bedrock check` workflow (plan role, `infra/alchemy/scripts/bedrock-check.sh`), and `GET /v1/diag/bedrock` plus the post-deploy smoke test prove a real call from the `pipeline` Container. Fixed on the way: the Bedrock client did not use the Container's Roles Anywhere credentials (only boto3 sessions from `mpa_pipeline.aws` did), so deployed calls would have had no credentials.
- 2026-12-19 (later): the first dev deploy with the AI steps on reached Bedrock with the Container's credentials, but every model (Opus, Sonnet and Haiku 5.5, through the US profiles) answered 403 "not available for this account", the same hold seen on 2026-12-07. The AI steps were turned off again in dev and staging until `GET /v1/diag/bedrock` passes; the case needs a follow-up with AWS.
