import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultModels,
  handleBedrockDiag,
  isBedrockDiagPath,
  requiredModels,
} from '../src/bedrockdiag.ts';
import type { Env } from '../src/env.ts';

vi.mock('../src/auth.ts', () => ({
  authenticate: async () => ({ tenantId: 't', permissions: ['jobs:read'] }),
  requirePermission: () => undefined,
}));

const callPipeline = vi.fn();
vi.mock('../src/pipeline.ts', () => ({
  callPipeline: (...args: unknown[]) => callPipeline(...args),
}));

const OPUS = 'us.anthropic.claude-opus-5-5';
const HAIKU = 'us.anthropic.claude-haiku-5-5';
const SONNET = 'us.anthropic.claude-sonnet-5-5';

const base = {
  ENVIRONMENT: 'dev',
  AWS_RA_ROLE_ARN:
    'arn:aws:iam::1:role/pdf-accessibility-dev-pipeline-workload',
  BEDROCK_MODEL_ALT_TEXT: OPUS,
  BEDROCK_MODEL_SEMANTIC_QA: OPUS,
  BEDROCK_MODEL_CLASSIFY: HAIKU,
  ALT_TEXT_MODE: 'bedrock',
  QA_MODE: 'bedrock',
} as unknown as Env;

const answer = (models: { model: string; ok: boolean }[]) =>
  new Response(JSON.stringify({ ok: models.every((m) => m.ok), models }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

describe('GET /v1/diag/bedrock', () => {
  beforeEach(() => callPipeline.mockReset());

  it('matches only its own path', () => {
    expect(isBedrockDiagPath('/v1/diag/bedrock')).toBe(true);
    expect(isBedrockDiagPath('/v1/diag/bedrock/x')).toBe(false);
  });

  it('does not exist in prod', async () => {
    await expect(
      handleBedrockDiag(new Request('https://x/v1/diag/bedrock'), {
        ...base,
        ENVIRONMENT: 'prod',
      } as Env)
    ).rejects.toMatchObject({ status: 404 });
  });

  it('requires only the models of steps set to bedrock', () => {
    expect(requiredModels(base)).toEqual([OPUS]);
    expect(
      requiredModels({
        ...base,
        ALT_TEXT_MODE: 'stub',
        QA_MODE: 'rules',
      } as Env)
    ).toEqual([]);
    expect(defaultModels(base)).toEqual([OPUS, HAIKU, SONNET]);
  });

  it('reports no credentials without a Roles Anywhere profile', async () => {
    const response = await handleBedrockDiag(
      new Request('https://x/v1/diag/bedrock'),
      { ...base, AWS_RA_ROLE_ARN: undefined } as unknown as Env
    );
    expect(await response.json()).toMatchObject({ configured: false });
    expect(callPipeline).not.toHaveBeenCalled();
  });

  it('asks the Container about every default model and passes when the required ones answer', async () => {
    callPipeline.mockResolvedValue(
      answer([
        { model: OPUS, ok: true },
        { model: HAIKU, ok: true },
        { model: SONNET, ok: false },
      ])
    );
    const response = await handleBedrockDiag(
      new Request('https://x/v1/diag/bedrock'),
      base
    );
    expect(callPipeline.mock.calls[0]?.[1]).toBe(
      `/bedrock/check?model=${encodeURIComponent(OPUS)}&model=${encodeURIComponent(HAIKU)}&model=${encodeURIComponent(SONNET)}`
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      configured: true,
      required: [OPUS],
      required_ok: true,
      ok: false,
    });
  });

  it('fails when a required model does not answer', async () => {
    callPipeline.mockResolvedValue(answer([{ model: OPUS, ok: false }]));
    const response = await handleBedrockDiag(
      new Request(`https://x/v1/diag/bedrock?model=${OPUS}`),
      base
    );
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ required_ok: false });
  });
});
