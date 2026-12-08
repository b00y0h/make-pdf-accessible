// Calls to a Container that ride through a deploy.
//
// A deploy replaces Container instances: Cloudflare sends SIGTERM, and our Python servers
// (mpa_pipeline.tasks.drain, mpa_crawler.drain) finish the requests they are running and
// answer new ones with 503 DRAINING until they exit. A Worker deploy also resets the
// Durable Objects in front of the Containers. Each of these is a moment's wait, not a
// failure, so a call here waits and sends the request again, inside the same step
// attempt. A Workflow step's retries are then left for real failures, and a long job
// never fails because of a deploy.

/** What a restarting Container or Durable Object answers or throws. */
const RESTART_BODIES = [
  '"error_code": "DRAINING"',
  '"error_code":"DRAINING"',
  'There is no Container instance available',
  'Container suddenly disconnected',
  'Failed to start container',
  'Container did not start',
];
const RESTART_ERRORS = [
  'Durable Object reset because its code was updated',
  'Network connection lost',
  'Container suddenly disconnected',
  "The Durable Object's code has been updated",
];

export interface RestartOptions {
  /** How long to keep waiting for a restart, in ms; then the step's own retry takes over. */
  budgetMs: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Called before each wait, for logs and tests. */
  onRestart?: (reason: string, attempt: number) => void;
}

const FIRST_WAIT_MS = 2_000;
const MAX_WAIT_MS = 30_000;

export function isRestartError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return RESTART_ERRORS.some((text) => message.includes(text));
}

/** The reason a response comes from a restarting Container, or null. */
export async function restartReason(
  response: Response
): Promise<string | null> {
  if (response.status !== 503 && response.status !== 500) return null;
  const text = await response.clone().text();
  const hit = RESTART_BODIES.find((body) => text.includes(body));
  return hit ? `${response.status} ${hit}` : null;
}

/** A request body that can be sent again (an ArrayBuffer is copied for each send). */
export function resendable(init: RequestInit): () => RequestInit {
  const body = init.body;
  if (body instanceof ArrayBuffer)
    return () => ({ ...init, body: body.slice(0) });
  if (body instanceof ReadableStream) {
    throw new Error(
      'a streamed body cannot be sent again; pass bytes or a string'
    );
  }
  return () => ({ ...init });
}

/**
 * Run `send` until it is answered by something other than a restart, waiting 2, 4, 8 ...
 * up to 30 seconds between tries, for at most `budgetMs`. Past the budget the last
 * answer (or error) is returned as it is, and the Workflow step retries as usual.
 */
export async function throughRestarts(
  send: () => Promise<Response>,
  options: RestartOptions
): Promise<Response> {
  const sleep =
    options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const now = options.now ?? Date.now;
  const deadline = now() + options.budgetMs;
  let wait = FIRST_WAIT_MS;
  for (let attempt = 1; ; attempt += 1) {
    let reason: string | null;
    try {
      const response = await send();
      reason = await restartReason(response);
      if (reason === null || now() + wait > deadline) return response;
    } catch (error) {
      if (!isRestartError(error) || now() + wait > deadline) throw error;
      reason = error instanceof Error ? error.message : String(error);
    }
    options.onRestart?.(reason, attempt);
    await sleep(wait);
    wait = Math.min(wait * 2, MAX_WAIT_MS);
  }
}
