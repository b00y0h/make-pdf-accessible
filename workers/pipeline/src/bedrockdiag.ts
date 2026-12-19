// GET /v1/diag/bedrock (outside prod): can the pipeline Container call Claude on Bedrock?
//
// The Container sends each model a one-line prompt (services/pipeline mpa_pipeline/bedrock_check)
// with its Roles Anywhere credentials, so an answer proves the whole path a job takes: the
// workload certificate, the IAM grant on the US inference profiles, the account's model access
// and its quotas. By default it checks the three role models (ADR-0011) and Sonnet 5.5, the
// designated step-down; `?model=` names others. `required` lists the models a step that is set to
// "bedrock" uses; the post-deploy smoke test (infra/alchemy scripts/smoke-pipeline.mjs) fails
// unless all of those answer.
import { HttpError, json } from './api.ts';
import { authenticate, requirePermission } from './auth.ts';
import { altTextMode, type Env, qaMode } from './env.ts';
import { callPipeline } from './pipeline.ts';

export const SONNET_STEP_DOWN = 'us.anthropic.claude-sonnet-5-5';

export const isBedrockDiagPath = (pathname: string): boolean =>
  pathname === '/v1/diag/bedrock';

/** The models the steps set to "bedrock" call. */
export function requiredModels(env: Env): string[] {
  const models: string[] = [];
  if (altTextMode(env) === 'bedrock') models.push(env.BEDROCK_MODEL_ALT_TEXT);
  if (qaMode(env) === 'bedrock') models.push(env.BEDROCK_MODEL_SEMANTIC_QA);
  return [...new Set(models)];
}

export function defaultModels(env: Env): string[] {
  return [
    ...new Set(
      [
        env.BEDROCK_MODEL_ALT_TEXT,
        env.BEDROCK_MODEL_SEMANTIC_QA,
        env.BEDROCK_MODEL_CLASSIFY,
        SONNET_STEP_DOWN,
      ].filter(Boolean)
    ),
  ];
}

interface ModelResult {
  model: string;
  ok: boolean;
  [key: string]: unknown;
}

export async function handleBedrockDiag(
  request: Request,
  env: Env
): Promise<Response> {
  if (env.ENVIRONMENT === 'prod') {
    throw new HttpError(404, 'NOT_FOUND', 'no such route');
  }
  if (request.method !== 'GET') {
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use GET');
  }
  requirePermission(await authenticate(request, env), 'jobs:read');
  const aiSteps = { alt_text: altTextMode(env), qa: qaMode(env) };
  const required = requiredModels(env);
  // Without Roles Anywhere the Container has no AWS credentials to try.
  if (!env.AWS_RA_ROLE_ARN) {
    return json({ configured: false, ai_steps: aiSteps, required });
  }
  const asked = new URL(request.url).searchParams.getAll('model');
  const models = asked.length > 0 ? asked : defaultModels(env);
  const query = new URLSearchParams(models.map((m) => ['model', m]));
  const response = await callPipeline(env, `/bedrock/check?${query}`, {
    method: 'GET',
  });
  const body = (await response.json()) as {
    ok?: boolean;
    models?: ModelResult[];
  };
  const answered = new Set(
    (body.models ?? []).filter((m) => m.ok).map((m) => m.model)
  );
  const requiredOk = required.every((m) => answered.has(m));
  return json(
    {
      configured: true,
      ai_steps: aiSteps,
      required,
      required_ok: requiredOk,
      ...body,
    },
    response.ok && requiredOk ? 200 : 502
  );
}
