// The pipeline Worker on Cloudflare (ADR-0013, Pipeline Spec 5, Inventory Spec 2), once per
// environment: jobs API, crawl routes, the `remediate` and `crawl` Workflows, the `pipeline` and
// `crawler` Containers, the job-events Queue and Hyperdrive (src/platform/pipeline.ts). The
// platform stack must be deployed first (it owns the R2 buckets), and the database migrated
// (`mpa-db deploy`). The Container images build with Docker. Deploy:
//
//   (cd ../../workers/pipeline && pnpm install --ignore-workspace)
//   (cd ../../workers/auth && pnpm install --ignore-workspace)
//   (cd ../.. && pnpm install && pnpm --filter accesspdf-dashboard build:cloudflare)   # not prod
//   export DATABASE_APP_URL=... DATABASE_APP_POOLED_URL=... DATABASE_AUTH_URL=...   # mpa-db app-env in CI
//   pnpm alchemy deploy --config stacks/pipeline.ts --stage dev --profile pdf-dev
//
// In CI: Infrastructure CI, stack `pipeline`, from main (it migrates the database first).
import * as Alchemy from 'alchemy';
import { Stage } from 'alchemy/Stage';
import * as Effect from 'effect/Effect';
import { accountOf, ENVIRONMENTS, environmentFor } from '../src/config.ts';
import {
  AuthWorker,
  authDatabaseUrlFromEnv,
  authPublicUrl,
  authTrustedOrigins,
} from '../src/platform/auth.ts';
import { DashboardWorker, hasDashboard } from '../src/platform/dashboard.ts';
import {
  databaseUrlsFromEnv,
  PipelineWorker,
  pipelinePublicUrl,
} from '../src/platform/pipeline.ts';
import {
  assertAccount,
  assertCloudflareAccount,
  cliStage,
  hybridStackOptions,
} from '../src/runtime.ts';

const initialEnv =
  ENVIRONMENTS[cliStage() as keyof typeof ENVIRONMENTS] ?? ENVIRONMENTS.dev;
const initialAccount = accountOf(initialEnv);

export default Alchemy.Stack(
  'Pipeline',
  hybridStackOptions({
    stateName: initialEnv.name,
    accountId: initialAccount.accountId,
    region: initialAccount.region,
  }),
  Effect.gen(function* () {
    const env = environmentFor(yield* Stage);
    const account = accountOf(env);
    yield* assertAccount(account.accountId);
    yield* assertCloudflareAccount(
      account.cloudflare.accountId,
      account.cloudflare.accountName
    );

    // The auth Worker first: the pipeline Worker binds it (AUTH) to check sessions.
    const auth = yield* AuthWorker(
      env,
      authDatabaseUrlFromEnv(),
      authTrustedOrigins(env)
    );
    // The dashboard next: the pipeline Worker forwards the paths it does not serve to it.
    const dashboard = hasDashboard(env)
      ? yield* DashboardWorker(env, pipelinePublicUrl(env))
      : undefined;
    const pipeline = yield* PipelineWorker(
      env,
      databaseUrlsFromEnv(),
      { worker: auth.worker, url: authPublicUrl(env) },
      dashboard
    );
    return {
      pipelineWorker: pipeline.worker.workerName,
      pipelineUrl: pipelinePublicUrl(env),
      jobEventsQueue: pipeline.jobEvents.queueName,
      authWorker: auth.worker.workerName,
      signInUrl: authPublicUrl(env),
      dashboardWorker: dashboard?.workerName,
      dashboardUrl: dashboard
        ? `${pipelinePublicUrl(env)}/dashboard`
        : undefined,
    };
  })
);
