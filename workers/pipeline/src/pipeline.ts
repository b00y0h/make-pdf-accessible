// Calls to the Python `pipeline` service (services/pipeline, mpa_pipeline.tasks.server).
// Deployed, and locally with Docker, it runs as a Cloudflare Container fronted by the
// PipelineContainer Durable Object. Locally without Docker, PIPELINE_URL points at the same
// server started by scripts/local/start.sh. Requests carry bytes; nothing here passes R2
// credentials, so a Container never holds storage access.
import { Container, getRandom } from '@cloudflare/containers';
import { NonRetryableError } from 'cloudflare:workflows';
import { rolesAnywhereEnv } from './aws.ts';
import type { Env } from './env.ts';
import { resendable, throughRestarts } from './restarts.ts';

export class PipelineContainer extends Container<Env> {
  override defaultPort = 8080;
  override sleepAfter = '5m';

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx as DurableObjectState<Record<string, never>>, env);
    this.envVars = {
      MPA_ENGINE: env.ENGINE_NAME,
      MPA_COMPARE_ENGINES: env.COMPARE_ENGINES ?? '',
      EVIDENCE_ENABLED: env.EVIDENCE_ENABLED ?? '0',
      // Unset values are left out, so the server's own defaults apply.
      ...Object.fromEntries(
        (
          [
            'EVIDENCE_BUCKET',
            'EVIDENCE_KMS_KEY_ID',
            'EVIDENCE_OBJECT_LOCK_MODE',
            'EVIDENCE_RETENTION_DAYS',
            'AUDIT_EXPORT_BUCKET',
          ] as const
        ).flatMap((name) => (env[name] ? [[name, env[name]]] : []))
      ),
      MPA_DEBUG_FAULTS: env.ENVIRONMENT === 'local' ? '1' : '0',
      // The describe step must run the mode the recipe names (remediate.ts checks it).
      ALT_TEXT_MODE: env.ALT_TEXT_MODE || 'stub',
      BEDROCK_MODEL_ALT_TEXT: env.BEDROCK_MODEL_ALT_TEXT,
      // The semantic QA step likewise (QA_MODE; remediate.ts checks it).
      QA_MODE: env.QA_MODE || 'rules',
      BEDROCK_MODEL_SEMANTIC_QA: env.BEDROCK_MODEL_SEMANTIC_QA,
    };
  }

  /** Whether the AWS settings (aws.ts) are in envVars, which apply when the Container starts. */
  private awsLoaded = false;

  override async fetch(request: Request): Promise<Response> {
    if (!this.awsLoaded) {
      this.envVars = { ...this.envVars, ...(await rolesAnywhereEnv(this.env)) };
      this.awsLoaded = true;
    }
    return super.fetch(request);
  }
}

/** Container instances requests are spread across. */
const INSTANCES = 4;

/**
 * How long a call waits out a deploy (restarts.ts). Under the 5 minutes of the shortest
 * page step, so the step's own retries stay for real failures.
 */
export const PIPELINE_RESTART_BUDGET_MS = 3 * 60_000;

export async function callPipeline(
  env: Env,
  path: string,
  init: RequestInit
): Promise<Response> {
  const fresh = resendable(init);
  return throughRestarts(
    async () => {
      if (env.PIPELINE_URL) {
        return fetch(new URL(path, env.PIPELINE_URL), fresh());
      }
      const stub = await getRandom(
        env.PIPELINE as unknown as DurableObjectNamespace<PipelineContainer>,
        INSTANCES
      );
      return stub.fetch(new Request(`http://pipeline${path}`, fresh()));
    },
    {
      budgetMs: PIPELINE_RESTART_BUDGET_MS,
      onRestart: (reason, attempt) =>
        console.log(
          `pipeline ${path}: restarting (${reason}), try ${attempt + 1}`
        ),
    }
  );
}

export class StepError extends Error {
  constructor(
    readonly errorCode: string,
    message: string
  ) {
    super(`${errorCode}: ${message}`);
    this.name = 'StepError';
  }
}

/** Errors the caller caused (422): retrying cannot help, so the Workflow stops retrying. */
export function permanent(
  errorCode: string,
  message: string
): NonRetryableError {
  // Keep the default name: the runtime recognises NonRetryableError by it.
  return new NonRetryableError(`${errorCode}: ${message}`);
}

/** Throw for a failed response: 4xx stops retries, 5xx and network errors are retried. */
/**
 * Fonts the merge step replaced with a same-width substitute, fonts it gave a
 * width-fitted stand-in (letter shapes differ), and fonts it left unembedded.
 */
export interface FontsSummary {
  substituted: { original: string; substitute: string }[];
  fitted: { original: string; substitute: string }[];
  unembedded: string[];
}

/** The merge response's X-Fonts-Substituted, -Fitted and -Unembedded headers. */
export function fontsFrom(response: Response): FontsSummary {
  // Names are percent-encoded by the pipeline service, so `,` and `=` only separate.
  const decode = (value: string): string => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  const list = (name: string): string[] =>
    (response.headers.get(name) ?? '').split(',').filter(Boolean);
  const pairs = (name: string) =>
    list(name).map((pair) => {
      const [original = '', substitute = ''] = pair.split('=');
      return { original: decode(original), substitute: decode(substitute) };
    });
  return {
    substituted: pairs('x-fonts-substituted'),
    fitted: pairs('x-fonts-fitted'),
    unembedded: list('x-fonts-unembedded').map(decode),
  };
}

export async function ensureOk(
  response: Response,
  what: string
): Promise<Response> {
  if (response.ok) return response;
  let code = `HTTP_${response.status}`;
  let message = `${what} failed with ${response.status}`;
  const text = await response.text().catch(() => '');
  try {
    const body = JSON.parse(text) as {
      error_code?: string;
      message?: string;
    };
    if (body.error_code) code = body.error_code;
    if (body.message) message = body.message;
  } catch {
    // Not JSON, such as the Container library's "Container suddenly disconnected" when
    // the service died mid-request: keep the status, and say what came back.
    const said = text.trim().split('\n')[0]?.slice(0, 200);
    if (said) message = `${message}: ${said}`;
  }
  if (response.status >= 400 && response.status < 500)
    throw permanent(code, message);
  throw new StepError(code, message);
}

/** The error code carried by a step error, for page_tasks and jobs rows. */
export function errorCodeOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // The runtime may prefix the error's name ("StepError: CODE: message").
  const match = /^(?:[A-Za-z]*Error: )?([A-Z][A-Z0-9_]+): /.exec(message);
  return match ? match[1]! : 'STEP_FAILED';
}

export function errorMessageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/^(?:[A-Za-z]*Error: )?([A-Z][A-Z0-9_]+): /, '')
    .slice(0, 1000);
}
