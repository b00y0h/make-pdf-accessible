// The API on Cloudflare (ADR-0013, Deployment Spec 11), once per environment: the edge Worker,
// the `api` Container and the public R2 bucket (src/platform/api.ts). A stack of its own because
// it ships whenever the API changes. The Container image builds with Docker, so the deploy needs
// a Docker daemon (GitHub's runners have one). Deploy:
//
//   (cd ../../workers/edge && pnpm install --ignore-workspace)
//   pnpm alchemy deploy --config stacks/api.ts --stage dev --profile pdf-dev
//
// In CI: Infrastructure CI, stack `api`, from main.
import * as Alchemy from "alchemy";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import { accountOf, apiOrigin, ENVIRONMENTS, environmentFor } from "../src/config.ts";
import { PublicApi } from "../src/platform/api.ts";
import {
  assertAccount,
  assertCloudflareAccount,
  cliStage,
  hybridStackOptions,
} from "../src/runtime.ts";

const initialEnv = ENVIRONMENTS[cliStage() as keyof typeof ENVIRONMENTS] ?? ENVIRONMENTS.dev;
const initialAccount = accountOf(initialEnv);

export default Alchemy.Stack(
  "Api",
  hybridStackOptions({
    // Shares the environment's state table with the other stacks; state is keyed by stack.
    stateName: initialEnv.name,
    accountId: initialAccount.accountId,
    region: initialAccount.region,
  }),
  Effect.gen(function* () {
    const env = environmentFor(yield* Stage);
    const account = accountOf(env);
    yield* assertAccount(account.accountId);
    yield* assertCloudflareAccount(account.cloudflare.accountId, account.cloudflare.accountName);

    const api = yield* PublicApi(env);
    return {
      apiWorker: api.worker.workerName,
      apiUrl: apiOrigin(env),
      publicBucket: api.bucket.bucketName,
    };
  }),
);
