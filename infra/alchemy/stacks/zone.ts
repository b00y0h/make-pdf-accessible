// Settings of the makepdfaccessible.com zone itself, which sits in the prod Cloudflare account and
// serves every production host (the marketing site, www and api). For now: the WAF custom rules
// that block vulnerability scanners at the edge (src/platform/scanner-block.ts).
//
// Prod only: dev and staging serve on workers.dev, which has no zone of ours. Deploy with the
// Infrastructure CI workflow (stack `zone`, environment `prod`) or by hand:
//
//   pnpm alchemy deploy --config stacks/zone.ts --stage prod --profile pdf-prod
//
// The token needs, on the zone, Zone (Read) and Zone WAF (Edit) (README, Cloudflare). A deploy
// changes only edge rules: no Worker, Container or Workflow restarts, so running jobs carry on.
import * as Alchemy from 'alchemy';
import { Stage } from 'alchemy/Stage';
import * as Effect from 'effect/Effect';
import { accountOf, ENVIRONMENTS, environmentFor } from '../src/config.ts';
import { SCANNER_RULES, ZoneSecurity } from '../src/platform/scanner-block.ts';
import {
  assertAccount,
  assertCloudflareAccount,
  hybridStackOptions,
} from '../src/runtime.ts';

const env = ENVIRONMENTS.prod;
const account = accountOf(env);

export default Alchemy.Stack(
  'Zone',
  hybridStackOptions({
    stateName: env.name,
    accountId: account.accountId,
    region: account.region,
  }),
  Effect.gen(function* () {
    const stage = environmentFor(yield* Stage);
    if (stage.name !== 'prod') {
      return yield* Effect.die(
        new Error(
          `The zone stack is prod only (the zone is in the prod Cloudflare account); got --stage ${stage.name}.`
        )
      );
    }
    yield* assertAccount(account.accountId);
    yield* assertCloudflareAccount(
      account.cloudflare.accountId,
      account.cloudflare.accountName
    );

    const waf = yield* ZoneSecurity();
    return {
      wafRulesetId: waf.rulesetId,
      wafRules: SCANNER_RULES.map((rule) => rule.description),
    };
  })
);
