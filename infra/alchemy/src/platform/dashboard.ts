// The customer dashboard (dashboard/, Next.js) as a Cloudflare Worker, built with OpenNext.
//
// The build runs before the deploy (infra-ci.yml, or by hand):
//
//   pnpm --filter accesspdf-dashboard build:cloudflare      # from the repository root
//
// which runs `opennextjs-cloudflare build` and then bundles the Worker with Wrangler's
// `--dry-run --outdir`, the bundling OpenNext is tested with. This module uploads that bundle as
// it is (`bundle: false`) with the static assets beside it. MPA_DASHBOARD_DIR points at another
// build output (offline plans use a fixture).
//
// Where it answers: nowhere of its own. The pipeline Worker forwards every path it does not
// serve itself (/v1/*, sign-in, the connect and smoke pages) to this Worker over a service
// binding (workers/pipeline index.ts). So the dashboard shares the pipeline Worker's origin and
// its host-only session cookie: two workers.dev hosts cannot share a cookie (workers.dev is a
// public suffix). In production the same, on the app host (app.makepdfaccessible.com).
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as Cloudflare from '@alchemy.run/cloudflare';
import * as Effect from 'effect/Effect';
import { type EnvironmentConfig, namePrefix } from '../config.ts';
import { COMPATIBILITY_DATE } from './marketing.ts';

/** The dashboard's OpenNext output: `.open-next` under dashboard/. */
export const dashboardBuildDir = (
  environment: Record<string, string | undefined> = process.env
): string =>
  environment.MPA_DASHBOARD_DIR ||
  fileURLToPath(new URL('../../../../dashboard/.open-next', import.meta.url));

/** Whether this environment runs the dashboard: every environment. */
export const hasDashboard = (_env: EnvironmentConfig): boolean => true;

/**
 * Plain settings of the dashboard's server (dashboard/src/lib/session.ts, pipeline-proxy.ts).
 * The browser-side NEXT_PUBLIC_* values are fixed at build time (infra-ci.yml) and name the
 * same origin.
 */
export const dashboardVars = (
  publicUrl: string,
  environment: Record<string, string | undefined> = process.env
) => ({
  AUTH_URL: publicUrl,
  PIPELINE_URL: publicUrl,
  NEXT_PUBLIC_APP_URL: publicUrl,
  NEXT_PUBLIC_SIGN_IN_URL: publicUrl,
  NEXT_PUBLIC_PIPELINE_URL: publicUrl,
  // The /admin screens (session.ts): the same operators as the auth Worker's admin routes.
  DASHBOARD_ADMIN_EMAILS: (environment.PLATFORM_ADMIN_EMAILS ?? '').trim(),
});

export const DashboardWorker = (env: EnvironmentConfig, publicUrl: string) =>
  Effect.gen(function* () {
    const dir = dashboardBuildDir();
    if (!existsSync(`${dir}/dist/worker.js`)) {
      return yield* Effect.die(
        new Error(
          `No dashboard build at ${dir}. Build it first: pnpm --filter accesspdf-dashboard build:cloudflare (from the repository root).`
        )
      );
    }
    return yield* Cloudflare.Worker('Dashboard', {
      name: `${namePrefix(env)}-dashboard`,
      main: `${dir}/dist/worker.js`,
      // Wrangler already bundled it; re-bundling OpenNext output is unsafe.
      bundle: false,
      rules: [{ globs: ['worker.js'] }],
      assets: { directory: `${dir}/assets` },
      compatibility: {
        date: COMPATIBILITY_DATE,
        // global_fetch_strictly_public: the server calls the pipeline Worker's public URL
        // (sessions, the /v1 proxy): workers.dev outside production, the app host in it. A
        // Worker may not fetch another Worker of the same account any other way.
        flags: ['nodejs_compat', 'global_fetch_strictly_public'],
      },
      env: dashboardVars(publicUrl),
      // Reached only through the pipeline Worker's service binding.
      workersDev: false,
      observability: {
        enabled: true,
        logs: { enabled: true, invocationLogs: true },
      },
    });
  });
