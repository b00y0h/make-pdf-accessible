// The marketing site on Cloudflare (Deployment Spec 11), once per environment. A stack of its own
// because it ships whenever the site changes, from the site's build output, while the platform
// stack changes rarely. Build the site, then deploy:
//
//   pnpm --filter mpa-marketing build                       # from the repository root
//   pnpm alchemy deploy --config stacks/marketing.ts --stage dev --profile pdf-dev
//
// The profile needs the environment's AWS account (state table) and its Cloudflare account. The
// custom domain needs the makepdfaccessible.com zone on Cloudflare first (README, Cloudflare).
// MPA_MARKETING_SITE_DIR points at another build output (offline plans use a fixture).
import { fileURLToPath } from "node:url";
import * as Alchemy from "alchemy";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import { accountOf, ENVIRONMENTS, environmentFor } from "../src/config.ts";
import { MarketingSite } from "../src/platform/marketing.ts";
import {
  assertAccount,
  assertCloudflareAccount,
  cliStage,
  hybridStackOptions,
} from "../src/runtime.ts";

const initialEnv = ENVIRONMENTS[cliStage() as keyof typeof ENVIRONMENTS] ?? ENVIRONMENTS.dev;
const initialAccount = accountOf(initialEnv);

const siteDirectory =
  process.env.MPA_MARKETING_SITE_DIR ||
  fileURLToPath(new URL("../../../apps/marketing/out", import.meta.url));

export default Alchemy.Stack(
  "Marketing",
  hybridStackOptions({
    // Shares the environment's state table with the platform stack; state is keyed by stack.
    stateName: initialEnv.name,
    accountId: initialAccount.accountId,
    region: initialAccount.region,
  }),
  Effect.gen(function* () {
    const env = environmentFor(yield* Stage);
    const account = accountOf(env);
    yield* assertAccount(account.accountId);
    yield* assertCloudflareAccount(account.cloudflare.accountId, account.cloudflare.accountName);

    const site = yield* MarketingSite(env, siteDirectory);
    return {
      marketingWorker: site.workerName,
      marketingUrl: site.url,
    };
  }),
);
