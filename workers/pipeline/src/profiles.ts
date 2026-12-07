// GET /v1/profiles (Remediation PRD): the output profiles a job can ask for, what each one
// produces, which validator judges it and the review thresholds. Public: it holds no tenant
// data, and the WordPress and Drupal integrations read it before they upload.
import { type Env, ocrEnabled, ocrReviewConfidence } from './env.ts';
import { json } from './api.ts';
import { PROFILES, type Profile, recipeInputsFor } from './recipe.ts';

const ABOUT: Record<
  Profile,
  { title: string; description: string; output: string; flavour: string }
> = {
  pdf_ua1_standard: {
    title: 'Accessible PDF (PDF/UA-1)',
    description:
      'Tags the PDF for screen readers: headings, reading order, tables, lists, links and figure alt text.',
    output: 'application/pdf',
    flavour: 'PDF/UA-1',
  },
  pdf_ua2_math: {
    title: 'Accessible PDF with maths (PDF/UA-2)',
    description:
      'As the standard profile, validated against PDF/UA-2, for documents with formulas.',
    output: 'application/pdf',
    flavour: 'PDF/UA-2',
  },
  html_first: {
    title: 'Accessible web page (HTML)',
    description:
      'Converts the document to one accessible HTML page built from its tagged structure; the tagged PDF comes with it.',
    output: 'text/html',
    flavour: 'WCAG 2.2 AA (axe-core) and HTML (Nu)',
  },
  forms: {
    title: 'Accessible PDF form',
    description:
      'As the standard profile, keeping fillable form fields with their labels and tab order.',
    output: 'application/pdf',
    flavour: 'PDF/UA-1',
  },
};

export interface ProfileInfo {
  id: Profile;
  title: string;
  description: string;
  /** Media type of GET /v1/jobs/:id/output. */
  output: string;
  /** Other files a finished job has. */
  also: string[];
  validator: { name: string; version: string; standard: string };
  review: {
    /** Every machine-written alt text opens a review item. */
    alt_text: 'every_description';
    /** Scanned pages whose OCR confidence is under this open a review item; null: no OCR. */
    ocr_confidence_below: number | null;
  };
}

export function profileCatalogue(env: Env): ProfileInfo[] {
  return PROFILES.map((id) => {
    const recipe = recipeInputsFor(env, id);
    const about = ABOUT[id];
    return {
      id,
      title: about.title,
      description: about.description,
      output: about.output,
      also: id === 'html_first' ? ['application/pdf'] : [],
      validator: {
        name: recipe.validator_name,
        version: recipe.validator_version,
        standard: about.flavour,
      },
      review: {
        alt_text: 'every_description',
        ocr_confidence_below: ocrEnabled(env) ? ocrReviewConfidence(env) : null,
      },
    };
  });
}

export const isProfilesPath = (pathname: string): boolean =>
  pathname === '/v1/profiles';

export function handleProfiles(request: Request, env: Env): Response {
  if (request.method !== 'GET')
    return json({ error_code: 'METHOD_NOT_ALLOWED', message: 'use GET' }, 405);
  return json({ profiles: profileCatalogue(env) });
}
