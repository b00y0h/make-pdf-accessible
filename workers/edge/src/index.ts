// The edge Worker: the API's public front door (ADR-0013, Deployment Spec 11). Deployed by
// infra/alchemy/stacks/api.ts, which binds the `api` Container (services/api/Dockerfile.container)
// as the ApiContainer Durable Object class below.
import { Container, getContainer } from '@cloudflare/containers';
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
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!isForwarded(url.pathname)) {
      return errorResponse(request, env, 404, NOT_FOUND);
    }
    try {
      const stub = getContainer(
        env.API as unknown as DurableObjectNamespace<ApiContainer>,
        INSTANCE
      );
      return await stub.fetch(forwardedRequest(request));
    } catch (error) {
      console.error('api container unavailable', error instanceof Error ? error.name : error);
      return errorResponse(request, env, 503, STARTING);
    }
  },
} satisfies ExportedHandler<Env>;
