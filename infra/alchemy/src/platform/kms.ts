// The evidence signing key (ADR-0004, Pipeline Spec 4).
//
// An asymmetric RSA-3072 SIGN_VERIFY key. The pipeline's evidence step signs sha256(manifest.json)
// with it (RSASSA_PKCS1_V1_5_SHA_256, MessageType DIGEST) through its Roles Anywhere role; the API
// serves the public key so customers can verify packs offline. The private key never leaves KMS.
// Asymmetric keys cannot rotate automatically: a new key gets a new alias target, and old packs
// keep naming the key ARN that signed them.
import * as AWS from "@alchemy.run/aws";
import * as Effect from "effect/Effect";
import { awsSliceNames, type EnvironmentConfig, namePrefix } from "../config.ts";

export const EVIDENCE_KEY_SPEC = "RSA_3072" as const;
export const EVIDENCE_SIGNING_ALGORITHM = "RSASSA_PKCS1_V1_5_SHA_256" as const;

export const EvidenceSigningKey = (env: EnvironmentConfig, tags: Record<string, string>) =>
  Effect.gen(function* () {
    const names = awsSliceNames(env);
    const key = yield* AWS.KMS.Key("EvidenceSigningKey", {
      description: `${namePrefix(env)} evidence pack signing key (ADR-0004)`,
      keySpec: EVIDENCE_KEY_SPEC,
      keyUsage: "SIGN_VERIFY",
      // Losing this key would leave published packs unverifiable; wait the longest window.
      deletionWindow: "30 days",
      tags,
    });
    const alias = yield* AWS.KMS.Alias("EvidenceSigningKeyAlias", {
      aliasName: names.evidenceSigningKeyAlias,
      targetKeyId: key.keyId,
    });
    return { key, alias };
  });
