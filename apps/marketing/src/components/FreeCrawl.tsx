'use client';

// The free crawl's part of the report form (workers/pipeline freecrawl.ts), loaded only when a
// visitor starts filling in the form, so pages carry none of it until then.
import { ButtonLink } from '@/components/Button';
import { postJson, type ApiResult } from '@/lib/api';

const TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js';

/**
 * Read Turnstile's site key from the app (null where it has none, locally) and load the
 * script, which renders into the form's .cf-turnstile box and adds the token to the form as
 * cf-turnstile-response. The app checks the token on the server.
 */
export async function prepareFreeCrawl(base: string): Promise<string | null> {
  let siteKey: string | null = null;
  try {
    const response = await fetch(`${base}/v1/public/free-crawls/config`);
    if (response.ok) {
      siteKey =
        ((await response.json()) as { turnstile_site_key?: string | null })
          .turnstile_site_key ?? null;
    }
  } catch {
    // No key: the request goes without a token and the app says what is wrong.
  }
  if (siteKey && !document.getElementById('cf-turnstile')) {
    const script = document.createElement('script');
    script.id = 'cf-turnstile';
    script.src = TURNSTILE_SRC;
    script.async = true;
    document.head.appendChild(script);
  }
  return siteKey;
}

/** Ask for the crawl; the app e-mails the link that starts it. Each token is good once. */
export async function requestFreeCrawl(
  base: string,
  siteKey: string | null,
  body: Record<string, unknown>
): Promise<ApiResult<{ verify_url?: string }>> {
  if (siteKey && !body.turnstile_token) {
    return {
      ok: false,
      status: 0,
      message:
        'Please wait for the check above the button to finish, then send the form again.',
    };
  }
  const result = await postJson<{ verify_url?: string }>(
    '/v1/public/free-crawls',
    body,
    base
  );
  (window as { turnstile?: { reset(): void } }).turnstile?.reset();
  return result;
}

/** After the request: the crawl waits for the visitor to open the e-mailed link. */
export function CrawlEmailSent({
  email,
  verifyUrl,
}: {
  email: string;
  verifyUrl: string | null;
}) {
  return (
    <div
      className="rounded-sm border-l-4 border-accent bg-tint p-6"
      role="status"
    >
      <h3 className="font-display text-[1.5rem] font-medium leading-tight">
        Check your e-mail to start the crawl
      </h3>
      <p className="mt-2">
        We sent a link to <strong>{email}</strong>. Open it and press Start: the
        crawl begins then, and you can create a free account to watch it live.
        The link works for 24 hours.
      </p>
      <p className="mt-4 text-[0.9375rem] text-muted">
        Nothing there in a few minutes? Check your spam folder, or email us.
      </p>
      {verifyUrl && /^https?:\/\//.test(verifyUrl) ? (
        <p className="mt-5">
          <ButtonLink href={verifyUrl}>
            Test build: open the link here
          </ButtonLink>
        </p>
      ) : null}
    </div>
  );
}
