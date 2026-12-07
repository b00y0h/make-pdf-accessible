import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env.ts';
import { linkAllowed } from '../src/links.ts';
import {
  handleProfiles,
  isProfilesPath,
  profileCatalogue,
} from '../src/profiles.ts';
import { PROFILES } from '../src/recipe.ts';
import { WEBHOOK_EVENTS } from '../src/webhooks.ts';

const env = {
  ENGINE_NAME: 'inhouse',
  ENGINE_VERSION: '0.4.0',
  VALIDATOR_URL: 'http://validator',
  VALIDATOR_NAME: 'veraPDF',
  VALIDATOR_VERSION: '1.28.1',
  HTML_VALIDATOR_NAME: 'axe-core+nu',
  HTML_VALIDATOR_VERSION: '4.14.1+26.11.28',
  BEDROCK_MODEL_ALT_TEXT: 'm',
  BEDROCK_MODEL_SEMANTIC_QA: 'm',
  BEDROCK_MODEL_CLASSIFY: 'm',
  PROMPT_VERSIONS: '{}',
  GUARDRAIL_VERSION: '',
  HTML_BUILDER_VERSION: '1.0.0',
  OCR_ENGINE: 'ocrmypdf-17',
  OCR_REVIEW_CONFIDENCE: '0.8',
} as unknown as Env;

describe('GET /v1/profiles', () => {
  it('lists every profile with its validator and review thresholds', () => {
    const profiles = profileCatalogue(env);
    expect(profiles.map((p) => p.id)).toEqual([...PROFILES]);
    const html = profiles.find((p) => p.id === 'html_first')!;
    expect(html.output).toBe('text/html');
    expect(html.also).toEqual(['application/pdf']);
    expect(html.validator.name).toBe('axe-core+nu');
    const pdf = profiles.find((p) => p.id === 'pdf_ua1_standard')!;
    expect(pdf.validator).toEqual({
      name: 'veraPDF',
      version: '1.28.1',
      standard: 'PDF/UA-1',
    });
    expect(pdf.review.ocr_confidence_below).toBe(0.8);
  });

  it('says when nothing validates and OCR is off', () => {
    const off = { ...env, VALIDATOR_URL: '', OCR_ENGINE: '' } as Env;
    const [first] = profileCatalogue(off);
    expect(first!.validator.name).toBe('none');
    expect(first!.review.ocr_confidence_below).toBeNull();
  });

  it('answers GET only, without a key', async () => {
    expect(isProfilesPath('/v1/profiles')).toBe(true);
    expect(isProfilesPath('/v1/profiles/x')).toBe(false);
    const ok = handleProfiles(new Request('http://x/v1/profiles'), env);
    expect(ok.status).toBe(200);
    expect(
      ((await ok.json()) as { profiles: unknown[] }).profiles
    ).toHaveLength(PROFILES.length);
    const post = handleProfiles(
      new Request('http://x/v1/profiles', { method: 'POST' }),
      env
    );
    expect(post.status).toBe(405);
  });
});

describe('the Accessible Link rate limit', () => {
  const request = (ip?: string) =>
    new Request('http://x/v1/links/t/s', {
      headers: ip ? { 'cf-connecting-ip': ip } : {},
    });
  const limiter = (success: boolean, keys: string[] = []) =>
    ({
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        return { success };
      },
    }) as unknown as RateLimit;

  it('counts per client IP', async () => {
    const keys: string[] = [];
    expect(
      await linkAllowed(request('203.0.113.9'), {
        LINK_LIMITER: limiter(true, keys),
      })
    ).toBe(true);
    expect(keys).toEqual(['link:203.0.113.9']);
    expect(
      await linkAllowed(request('203.0.113.9'), {
        LINK_LIMITER: limiter(false),
      })
    ).toBe(false);
  });

  it('lets requests through with no binding, no IP or a limiter fault', async () => {
    expect(await linkAllowed(request('203.0.113.9'), {})).toBe(true);
    expect(await linkAllowed(request(), { LINK_LIMITER: limiter(false) })).toBe(
      true
    );
    const broken = {
      limit: async () => {
        throw new Error('down');
      },
    } as unknown as RateLimit;
    expect(
      await linkAllowed(request('203.0.113.9'), { LINK_LIMITER: broken })
    ).toBe(true);
  });
});

describe('webhook event lists', () => {
  it('match in the Worker, the dashboard and the database', () => {
    const root = fileURLToPath(import.meta.url).replace(
      /workers\/pipeline\/test\/profiles\.test\.ts$/,
      ''
    );
    const read = (path: string) => readFileSync(`${root}${path}`, 'utf8');
    const dashboard = read('dashboard/src/lib/integrations.ts');
    const sql = read(
      'services/db/src/mpa_db/migrations/sql/0011_inventory_drift.sql'
    );
    for (const event of WEBHOOK_EVENTS) {
      expect(dashboard).toContain(`'${event}'`);
      expect(sql).toContain(`'${event}'`);
    }
  });
});
