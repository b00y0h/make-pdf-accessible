import { describe, expect, it } from 'vitest';
import {
  type Env,
  qaConfidenceThreshold,
  qaMode,
  qaModel,
} from '../src/env.ts';

const env = (extra: Partial<Env>): Env =>
  ({
    BEDROCK_MODEL_SEMANTIC_QA: 'us.anthropic.claude-opus-5-5',
    ...extra,
  }) as Env;

describe('semantic QA settings', () => {
  it('defaults to rules, which the recipe names without a model id', () => {
    expect(qaMode(env({}))).toBe('rules');
    expect(qaModel(env({}))).toBe('rules');
  });

  it('names the Bedrock model only in bedrock mode', () => {
    expect(qaModel(env({ QA_MODE: 'bedrock' }))).toBe(
      'us.anthropic.claude-opus-5-5'
    );
    expect(qaModel(env({ QA_MODE: 'off' }))).toBe('none');
  });

  it('refuses an unknown mode', () => {
    expect(() => qaMode(env({ QA_MODE: 'claude' }))).toThrow(/QA_MODE/);
  });

  it('reads the review threshold, falling back to 0.6', () => {
    expect(qaConfidenceThreshold(env({}))).toBe(0.6);
    expect(
      qaConfidenceThreshold(env({ QA_CONFIDENCE_THRESHOLD: '0.75' }))
    ).toBe(0.75);
    expect(qaConfidenceThreshold(env({ QA_CONFIDENCE_THRESHOLD: 'x' }))).toBe(
      0.6
    );
  });
});
