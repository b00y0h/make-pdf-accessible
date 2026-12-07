import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env.ts';
import { recipeInputsFor, validateRecipeInputs } from '../src/recipe.ts';

const here = fileURLToPath(import.meta.url);
const read = (path: string) =>
  readFileSync(
    here.replace(/workers\/pipeline\/test\/html-builder\.test\.ts$/, path),
    'utf8'
  );

const python = /^HTML_BUILDER_VERSION = "([^"]+)"$/m.exec(
  read('services/pipeline/src/mpa_pipeline/exports/html.py')
)?.[1];

describe('HTML builder version', () => {
  it('is the same in the pipeline service, wrangler.jsonc and Alchemy', () => {
    expect(python).toMatch(/^\d+\.\d+\.\d+$/);
    expect(read('workers/pipeline/wrangler.jsonc')).toContain(
      `"HTML_BUILDER_VERSION": "${python}"`
    );
    expect(read('infra/alchemy/src/platform/pipeline.ts')).toContain(
      `HTML_BUILDER_VERSION: '${python}'`
    );
  });

  it('goes into the html_first recipe with the engine, and only there', () => {
    const env = {
      ENGINE_NAME: 'inhouse',
      ENGINE_VERSION: '0.4.0',
      VALIDATOR_URL: '',
      VALIDATOR_NAME: 'veraPDF',
      VALIDATOR_VERSION: '1.28.1',
      BEDROCK_MODEL_ALT_TEXT: 'm',
      BEDROCK_MODEL_SEMANTIC_QA: 'm',
      BEDROCK_MODEL_CLASSIFY: 'm',
      PROMPT_VERSIONS: '{}',
      GUARDRAIL_VERSION: '',
      HTML_BUILDER_VERSION: python,
      OCR_ENGINE: '',
    } as unknown as Env;
    const html = recipeInputsFor(env, 'html_first');
    expect(html.html_builder_version).toBe(python);
    expect(html.engine_name).toBe('inhouse');
    expect(() => validateRecipeInputs(html)).not.toThrow();
    expect(recipeInputsFor(env, 'pdf_ua1_standard').html_builder_version).toBe(
      null
    );
  });
});

describe('HTML validator version', () => {
  it('names the axe-core and vnu-jar versions validator-html pins', () => {
    const pkg = JSON.parse(
      read('services/pipeline/validator-html/package.json')
    ) as { dependencies: Record<string, string> };
    const version = `${pkg.dependencies['axe-core']}+${pkg.dependencies['vnu-jar']}`;
    expect(read('workers/pipeline/wrangler.jsonc')).toContain(
      `"HTML_VALIDATOR_VERSION": "${version}"`
    );
    expect(read('infra/alchemy/src/platform/pipeline.ts')).toContain(
      `HTML_VALIDATOR_VERSION: '${version}'`
    );
  });
});
