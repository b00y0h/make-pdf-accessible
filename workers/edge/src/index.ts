// The edge Worker: the API's public front door (ADR-0013, Deployment Spec 11). Deployed by
// infra/alchemy/stacks/api.ts, which binds the `api` Container (services/api/Dockerfile.container)
// as the ApiContainer Durable Object class below.
import { Container, getContainer } from '@cloudflare/containers';
import { ALERT_ROUTES, buildAlert, sendAlert } from './alerts.ts';
import { sendToCrm } from './crm.ts';
import {
  containerEnv,
  type Env,
  errorResponse,
  forwardedRequest,
  isForwarded,
  NOT_FOUND,
  STARTING,
} from './edge.ts';

export class ApiContainer extends Container<Env> {
  override defaultPort = 8080;
  // Keeps the in-memory rate limits of the public routes for a while between visits.
  override sleepAfter = '30m';

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx as DurableObjectState<Record<string, never>>, env);
    this.envVars = containerEnv(env);
  }
}

/**
 * One instance for now: the public routes' rate limits live in the process's memory, so a single
 * instance keeps them exact. Spread over several (getRandom) once the full API moves in and the
 * limits move to a shared store.
 */
const INSTANCE = 'api-0';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (!isForwarded(url.pathname)) {
      return errorResponse(request, env, 404, NOT_FOUND);
    }
    const alertRoute = request.method === 'POST' ? ALERT_ROUTES[url.pathname] : undefined;
    const alertBody =
      alertRoute && (env.LEAD_ALERTS || env.ATTIO_API_KEY) ? request.clone().text() : undefined;
    try {
      const stub = getContainer(
        env.API as unknown as DurableObjectNamespace<ApiContainer>,
        INSTANCE
      );
      const response = await stub.fetch(forwardedRequest(request));
      if (alertRoute && alertBody && response.status === 202) {
        const accepted = response.clone();
        ctx.waitUntil(
          (async () => {
            const [body, result] = await Promise.all([
              alertBody.then((text) => JSON.parse(text) as unknown),
              accepted.json() as Promise<Record<string, unknown>>,
            ]);
            const id = String(result[alertRoute.idField] ?? 'unknown');
            const alert = buildAlert(alertRoute.kind, body, id, env.ENVIRONMENT);
            // buildAlert returns null for non-objects and the smoke test's example.* addresses,
            // which stay out of the CRM too.
            if (!alert) return;
            await Promise.all([
              sendAlert(env, alert),
              sendToCrm(env, {
                kind: alertRoute.kind,
                recordId: id,
                body: body as Record<string, unknown>,
              }),
            ]);
          })().catch(() => console.error('lead alert skipped: unreadable request'))
        );
      }
      return response;
    } catch (error) {
      console.error('api container unavailable', error instanceof Error ? error.name : error);
      return errorResponse(request, env, 503, STARTING);
    }
  },
} satisfies ExportedHandler<Env>;
