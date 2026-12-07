// The recipe fingerprint (ADR-0001), mirroring services/pipeline/src/mpa_pipeline/recipe.py:
// lowercase hex SHA-256 of the canonical JSON (sorted keys, no whitespace, UTF-8) of every
// input that changes a job's output. test/recipe.test.ts checks the Python golden values.
import { type Env, altTextModel } from './env.ts';

export type Profile =
  | 'pdf_ua1_standard'
  | 'pdf_ua2_math'
  | 'html_first'
  | 'forms';
export const PROFILES: readonly Profile[] = [
  'pdf_ua1_standard',
  'pdf_ua2_math',
  'html_first',
  'forms',
];

export interface RecipeInputs {
  profile: Profile;
  engine_name: string | null;
  engine_version: string | null;
  validator_name: string;
  validator_version: string;
  model_alt_text: string;
  model_semantic_qa: string;
  model_classify: string;
  prompt_versions: Record<string, string>;
  guardrail_version: string | null;
  html_builder_version: string | null;
  /** Left out of the canonical JSON when null, so recipes from before OCR keep their values. */
  ocr_engine?: string | null;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** JSON with keys sorted at every level, like Python's json.dumps(sort_keys=True). */
export function canonicalJson(value: Json): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k] as Json)}`).join(',')}}`;
}

export function validateRecipeInputs(inputs: RecipeInputs): void {
  const required = [
    'validator_name',
    'validator_version',
    'model_alt_text',
    'model_semantic_qa',
    'model_classify',
  ] as const;
  for (const field of required) {
    if (!inputs[field]) throw new Error(`${field} is required`);
  }
  if (inputs.profile === 'html_first') {
    if (!inputs.html_builder_version)
      throw new Error('html_first requires html_builder_version');
    if (inputs.engine_name !== null || inputs.engine_version !== null) {
      throw new Error('html_first has no tagging engine');
    }
  } else {
    if (inputs.html_builder_version !== null) {
      throw new Error('html_builder_version is only for html_first');
    }
    if (!inputs.engine_name || !inputs.engine_version) {
      throw new Error('PDF profiles require engine_name and engine_version');
    }
  }
}

export async function sha256Hex(
  data: string | ArrayBuffer | Uint8Array
): Promise<string> {
  const bytes =
    typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function computeRecipe(inputs: RecipeInputs): Promise<string> {
  validateRecipeInputs(inputs);
  const { ocr_engine, ...rest } = inputs;
  const fields = ocr_engine ? { ...rest, ocr_engine } : rest;
  return sha256Hex(canonicalJson(fields as unknown as Json));
}

/**
 * The recipe inputs this deployment would use for a profile. Without a validator configured,
 * the validator is recorded as "none", so unvalidated output never shares a cache entry with
 * validated output.
 */
export function recipeInputsFor(env: Env, profile: Profile): RecipeInputs {
  if (profile === 'html_first') {
    throw new Error(
      'the html_first profile is not built yet (Pipeline Spec 8)'
    );
  }
  const validated = Boolean(env.VALIDATOR_URL);
  return {
    profile,
    engine_name: env.ENGINE_NAME,
    engine_version: env.ENGINE_VERSION,
    validator_name: validated ? env.VALIDATOR_NAME : 'none',
    validator_version: validated ? env.VALIDATOR_VERSION : '0',
    model_alt_text: altTextModel(env),
    model_semantic_qa: env.BEDROCK_MODEL_SEMANTIC_QA,
    model_classify: env.BEDROCK_MODEL_CLASSIFY,
    prompt_versions: JSON.parse(env.PROMPT_VERSIONS) as Record<string, string>,
    guardrail_version: env.GUARDRAIL_VERSION || null,
    html_builder_version: null,
    ocr_engine: env.OCR_ENGINE || null,
  };
}
