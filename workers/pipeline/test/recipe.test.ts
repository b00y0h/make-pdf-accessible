import { describe, expect, it } from 'vitest';
import {
  type RecipeInputs,
  canonicalJson,
  computeRecipe,
} from '../src/recipe.ts';

// The golden values in services/pipeline/tests/test_recipe.py: both languages must agree, or
// the API and the pipeline would key the cache differently.
const BASE: RecipeInputs = {
  profile: 'pdf_ua1_standard',
  engine_name: 'pdfix',
  engine_version: '8.4.0',
  validator_name: 'veraPDF',
  validator_version: '1.28.1',
  model_alt_text: 'us.anthropic.claude-opus-5-5',
  model_semantic_qa: 'us.anthropic.claude-opus-5-5',
  model_classify: 'us.anthropic.claude-haiku-5-5',
  prompt_versions: { alt_text: 'alt_text.v1', qa: 'qa.v1' },
  guardrail_version: '1',
  html_builder_version: null,
};
const HTML: RecipeInputs = {
  ...BASE,
  profile: 'html_first',
  engine_name: null,
  engine_version: null,
  validator_name: 'axe-core+nu',
  validator_version: '4.11.0+26.1.1',
  html_builder_version: '1.0.0',
};
const UA2: RecipeInputs = {
  ...BASE,
  profile: 'pdf_ua2_math',
  guardrail_version: null,
};

describe('recipe', () => {
  it.each([
    [
      'pdf_ua1',
      BASE,
      'a2d0fc0b7cebf137c166d257c055c2c36d93fa1cc80f305b9abc027a14642601',
    ],
    [
      'html_first',
      HTML,
      '4ce868de3345b0dd25e6047b5b9c45eb7f0e2e89786f1f1b9c5ba68732dff878',
    ],
    [
      'pdf_ua2',
      UA2,
      '4bf852a08f45c8dfe727a06967baf98a79938ac09b1a2d5db913a6f0256d8396',
    ],
  ])(
    'matches the Python golden value for %s',
    async (_name, inputs, expected) => {
      expect(await computeRecipe(inputs)).toBe(expected);
    }
  );

  it('matches the Python golden value with an OCR engine', async () => {
    expect(
      await computeRecipe({
        ...BASE,
        ocr_engine: 'ocrmypdf-17.15.1+tesseract-5.3.4',
      })
    ).toBe('6e19ea68b963c97d1c2ea6a16cf5aa43a78018459ef931aabf2d585ec03991b9');
  });

  it('leaves a null OCR engine out', async () => {
    expect(await computeRecipe({ ...BASE, ocr_engine: null })).toBe(
      await computeRecipe(BASE)
    );
  });

  it('ignores key order', async () => {
    const reordered = Object.fromEntries(
      Object.entries(BASE).reverse()
    ) as unknown as RecipeInputs;
    reordered.prompt_versions = { qa: 'qa.v1', alt_text: 'alt_text.v1' };
    expect(await computeRecipe(reordered)).toBe(await computeRecipe(BASE));
  });

  it('changes with the engine version', async () => {
    expect(await computeRecipe({ ...BASE, engine_version: '8.4.1' })).not.toBe(
      await computeRecipe(BASE)
    );
  });

  it('enforces the profile rules', async () => {
    await expect(
      computeRecipe({ ...BASE, html_builder_version: '1' })
    ).rejects.toThrow();
    await expect(
      computeRecipe({ ...HTML, html_builder_version: null })
    ).rejects.toThrow();
    await expect(
      computeRecipe({ ...BASE, engine_name: null })
    ).rejects.toThrow();
  });

  it('writes canonical JSON like Python', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 'é'] })).toBe(
      '{"a":[true,null,"é"],"b":1}'
    );
  });
});
