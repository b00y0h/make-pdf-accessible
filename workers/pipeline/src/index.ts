// The pipeline Worker: the jobs API, the `remediate` Workflow, the `pipeline` Container class
// and the `job-events` consumer (ADR-0013, Pipeline Spec 5); the crawl routes, the `crawl`
// Workflow and the `crawler` Container (Inventory Spec 2); sites, inventory and the triage
// plan (inventory.ts).
import { withRequestScope } from './actor.ts';
import { handleAudit, isAuditPath } from './audit.ts';
import { sweepWaiting } from './jobqueue.ts';
import { sweepStalledJobs } from './stalled.ts';
import { sweepRetention } from './retention.ts';
import { sweepAuditExports } from './auditexport.ts';
import {
  expirePageKeys,
  handleSealDiag,
  isSealDiagPath,
} from './objectkeys.ts';
import { HttpError, handleApi, json } from './api.ts';
import {
  handleDeletions,
  isDeletionPath,
  sweepDeletions,
} from './deletions.ts';
import { handleAwsDiag, isAwsDiagPath } from './aws.ts';
import { handleBedrockDiag, isBedrockDiagPath } from './bedrockdiag.ts';
import { consolePage } from './console.ts';
import { handleCrawls, isCrawlPath } from './crawls.ts';
import { type Env, type QueueBody, isLocal } from './env.ts';
import { handleInventory, isInventoryPath } from './inventory.ts';
import { handleLink, isLinkPath } from './links.ts';
import { handleProfiles, isProfilesPath } from './profiles.ts';
import { purgeFrontier, runSchedules } from './schedules.ts';
import { isSmokeSitePath, serveSmokeSite } from './smokesite.ts';
import { handleJobEvents } from './events.ts';
import { handleWebhooks, isWebhookPath } from './webhooks.ts';
import { handleConnectors, isConnectorPath } from './connectors.ts';
import { handleBilling, isBillingPath } from './billing.ts';
import { forwardToDashboard, isDashboardPath } from './dashboard.ts';
import { forwardToAuth, isAuthPath } from './authproxy.ts';
import { handleConnect, isConnectPath } from './connect.ts';
import { handleApiKeys, isApiKeyPath } from './apikeys.ts';
import { handleReview, isReviewPath } from './review.ts';
import { handleReports, isReportPath } from './reports.ts';
import { handleUsage, isUsagePath } from './usage.ts';
import {
  handleFreeCrawls,
  isFreeCrawlPath,
  sweepFreeCrawls,
} from './freecrawl.ts';
import { handleProspects, isProspectPath } from './prospects.ts';

export { CrawlerContainer, CrawlWorkflow } from './crawl.ts';
export { PipelineContainer } from './pipeline.ts';
export { RemediateWorkflow } from './remediate.ts';

async function route(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const { pathname } = new URL(request.url);
  try {
    if (pathname === '/healthz')
      return json({ ok: true, environment: env.ENVIRONMENT });
    if (pathname === '/' && isLocal(env) && request.method === 'GET') {
      // The console links to the auth Worker for sign-in.
      const page = consolePage.replace(
        '<meta name="mpa-auth-url" content="http://localhost:8788">',
        `<meta name="mpa-auth-url" content="${(env.AUTH_URL ?? 'http://localhost:8788').replace(/"/g, '')}">`
      );
      return new Response(page, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    // Sign-in and the session live on this origin too (authproxy.ts).
    if (isAuthPath(pathname)) return await forwardToAuth(request, env);
    if (isSmokeSitePath(pathname)) {
      const smoke = serveSmokeSite(request, env);
      if (smoke) return smoke;
    }
    // Public: the Accessible Link (links.ts) needs no key or session.
    if (isLinkPath(pathname)) return await handleLink(request, env);
    // Public: the marketing site's free crawl (freecrawl.ts), with its own CORS and limits.
    if (isFreeCrawlPath(pathname))
      return await handleFreeCrawls(request, env, ctx);
    // Platform operators: crawls of a prospect's site, tied to their address (prospects.ts).
    if (isProspectPath(pathname)) return await handleProspects(request, env);
    if (isAwsDiagPath(pathname)) return await handleAwsDiag(request, env);
    if (isBedrockDiagPath(pathname))
      return await handleBedrockDiag(request, env);
    if (isSealDiagPath(pathname)) return await handleSealDiag(request, env);
    if (isProfilesPath(pathname)) return handleProfiles(request, env);
    if (isCrawlPath(pathname)) return await handleCrawls(request, env);
    if (isInventoryPath(pathname)) return await handleInventory(request, env);
    // One-click connect for the WordPress plugin (connect.ts): its own sign-in checks.
    if (isConnectPath(pathname)) return await handleConnect(request, env);
    if (isWebhookPath(pathname)) return await handleWebhooks(request, env);
    if (isBillingPath(pathname)) return await handleBilling(request, env);
    if (isConnectorPath(pathname))
      return await handleConnectors(request, env, ctx);
    if (isDeletionPath(pathname))
      return await handleDeletions(request, env, ctx);
    if (isAuditPath(pathname)) return await handleAudit(request, env);
    if (isApiKeyPath(pathname)) return await handleApiKeys(request, env);
    if (isReviewPath(pathname)) return await handleReview(request, env);
    if (isReportPath(pathname)) return await handleReports(request, env);
    if (isUsagePath(pathname)) return await handleUsage(request, env);
    if (pathname.startsWith('/v1/')) return await handleApi(request, env);
    // Everything else is the dashboard's (dashboard.ts), where it is bound.
    if (isDashboardPath(pathname, env))
      return await forwardToDashboard(request, env);
    return json({ error_code: 'NOT_FOUND', message: 'no such route' }, 404);
  } catch (error) {
    if (error instanceof HttpError) {
      return json(
        { error_code: error.errorCode, message: error.message },
        error.status
      );
    }
    console.error(error);
    return json({ error_code: 'INTERNAL', message: 'unexpected error' }, 500);
  }
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // One scope per request, so the audit log knows who acted (actor.ts).
    return withRequestScope(() => route(request, env, ctx));
  },

  async queue(batch: MessageBatch<QueueBody>, env: Env): Promise<void> {
    await handleJobEvents(batch, env);
  },

  // The hourly cron trigger (wrangler.jsonc triggers.crons, infra pipeline.ts): scheduled
  // re-crawls and the frontier purge (schedules.ts).
  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    ctx.waitUntil(runSchedules(env));
    // Waiting jobs a missed event left behind (jobqueue.ts).
    ctx.waitUntil(
      sweepWaiting(env).catch((error) =>
        console.error('waiting jobs sweep failed', error)
      )
    );
    // Free crawls nobody verified, and tenants of free crawls nobody claimed (freecrawl.ts).
    ctx.waitUntil(
      sweepFreeCrawls(env).catch((error) =>
        console.error('free crawl sweep failed', error)
      )
    );
    // Jobs whose Workflow instance died without running its fail step (stalled.ts).
    ctx.waitUntil(
      sweepStalledJobs(env).catch((error) =>
        console.error('stalled jobs sweep failed', error)
      )
    );
    // Deletions a deploy or an error left unfinished (deletions.ts).
    ctx.waitUntil(
      sweepDeletions(env).catch((error) =>
        console.error('deletions sweep failed', error)
      )
    );
    // Raised evidence retention, applied to packs already stored (retention.ts).
    ctx.waitUntil(
      sweepRetention(env).catch((error) =>
        console.error('retention sweep failed', error)
      )
    );
    // Keys of working pages R2 has expired (objectkeys.ts).
    ctx.waitUntil(
      expirePageKeys(env).catch((error) =>
        console.error('page key expiry failed', error)
      )
    );
    // Last month's audit log, to the Object Lock bucket (auditexport.ts).
    ctx.waitUntil(
      sweepAuditExports(env).catch((error) =>
        console.error('audit export sweep failed', error)
      )
    );
    ctx.waitUntil(
      purgeFrontier(env).catch((error) =>
        console.error('frontier purge failed', error)
      )
    );
  },
} satisfies ExportedHandler<Env, QueueBody>;
