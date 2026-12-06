// Cost-allocation tags. The costs dashboard filters on the first five keys, so every taggable
// resource carries them (TFLint enforced this for Terraform; test/tags.test.ts does it here).

export const REQUIRED_TAG_KEYS = [
  "application",
  "service",
  "component",
  "environment",
  "cost_center",
] as const;

export interface CostTags {
  readonly environment: string;
  readonly costCenter: string;
  readonly service: string;
  readonly component: string;
  readonly dataSensitivity?: string;
}

export const costTags = (
  input: CostTags,
  extra: Record<string, string> = {},
): Record<string, string> => ({
  application: "accesspdf",
  service: input.service,
  component: input.component,
  environment: input.environment,
  cost_center: input.costCenter,
  owner: "team-platform",
  // IAM and S3 reject '&' in tag values.
  business_unit: "RnD",
  data_sensitivity: input.dataSensitivity ?? "internal",
  managed_by: "alchemy",
  repo: "github.com/b00y0h/make-pdf-accessible",
  ...extra,
});
