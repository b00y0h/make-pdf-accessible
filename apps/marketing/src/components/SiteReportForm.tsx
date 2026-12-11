'use client';

import Link from 'next/link';
import { FormEvent, useEffect, useId, useState } from 'react';
import { Button, ButtonLink } from '@/components/Button';
import { FormField, inputClass } from '@/components/FormField';
import { Turnstile } from '@/components/Turnstile';
import { freeCrawlBase } from '@/content/site';
import { postJson } from '@/lib/api';

type State =
  | { kind: 'idle' }
  | { kind: 'submitting' }
  /** The crawl waits for the visitor to open the link we e-mailed (freecrawl.ts). */
  | { kind: 'verify'; email: string; verifyUrl: string | null }
  /** Where the app is not live: the report request only. */
  | { kind: 'done'; email: string }
  | { kind: 'error'; message: string };

/** The free crawl's settings from the app: Turnstile's site key (null where none, locally). */
type CrawlConfig = { turnstile_site_key: string | null };

const INSTITUTION_TYPES = [
  'Public university or college',
  'Community college',
  'Private university or college',
  'K-12 district',
  'City, county or special district',
  'State agency or court',
  'Law firm or legal department',
  'Healthcare',
  'Other',
];

function normalizeUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (!url.hostname.includes('.')) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function SiteReportForm() {
  const id = useId();
  const base = freeCrawlBase();
  const [state, setState] = useState<State>({ kind: 'idle' });
  const [config, setConfig] = useState<CrawlConfig | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [resetKey, setResetKey] = useState(0);

  useEffect(() => {
    if (!base) return;
    let cancelled = false;
    fetch(`${base}/v1/public/free-crawls/config`, {
      headers: { Accept: 'application/json' },
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((body: CrawlConfig | null) => {
        if (!cancelled) setConfig(body ?? { turnstile_site_key: null });
      })
      .catch(() => {
        if (!cancelled) setConfig({ turnstile_site_key: null });
      });
    return () => {
      cancelled = true;
    };
  }, [base]);
  const siteKey = config?.turnstile_site_key ?? null;
  const [errors, setErrors] = useState<{
    site?: string;
    email?: string;
    consent?: string;
  }>({});

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const site = normalizeUrl(String(data.get('site') ?? ''));
    const email = String(data.get('email') ?? '').trim();
    const institutionType = String(data.get('institution_type') ?? '');
    const consent = data.get('consent') === 'on';
    const honeypot = String(data.get('company_website') ?? '');

    const next: typeof errors = {};
    if (!site)
      next.site =
        'Enter your institution website, for example www.example.edu.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      next.email = 'Enter a work email address.';
    if (!consent)
      next.consent = 'Please confirm you may request a crawl of this site.';
    setErrors(next);
    if (Object.keys(next).length > 0) {
      const first = Object.keys(next)[0];
      form.querySelector<HTMLElement>(`[name="${first}"]`)?.focus();
      return;
    }
    if (honeypot) {
      // Bots fill hidden fields; humans never see this one. Pretend success without a request.
      setState({ kind: 'done', email });
      return;
    }
    if (base && siteKey && !token) {
      setState({
        kind: 'error',
        message:
          'Please wait for the check above the button to finish, then send the form again.',
      });
      return;
    }

    setState({ kind: 'submitting' });
    const lead = {
      site_url: site,
      email,
      institution_type: institutionType,
      consent: true,
      source: 'marketing-site',
    };
    if (base) {
      // The crawl request first: its checks (Turnstile, e-mail, limits) decide what the
      // visitor sees. The lead then goes to the API for the CRM, whatever it answers.
      const crawl = await postJson<{ verify_url?: string }>(
        '/v1/public/free-crawls',
        {
          site_url: site,
          email,
          institution_type: institutionType,
          consent: true,
          turnstile_token: token ?? '',
        },
        base
      );
      // Each token is good for one check.
      setResetKey((n) => n + 1);
      if (!crawl.ok) {
        setState({ kind: 'error', message: crawl.message });
        return;
      }
      await postJson('/v1/public/site-report', lead);
      const verifyUrl = crawl.data?.verify_url;
      setState({
        kind: 'verify',
        email,
        verifyUrl:
          verifyUrl && /^https?:\/\//.test(verifyUrl) ? verifyUrl : null,
      });
      return;
    }
    const result = await postJson<{ report_id: string }>(
      '/v1/public/site-report',
      lead
    );
    if (result.ok) {
      setState({ kind: 'done', email });
      return;
    }
    if (result.status === 429) {
      setState({
        kind: 'error',
        message:
          'A report for this site was requested recently. You can request another one tomorrow, or email us and we will run it now.',
      });
      return;
    }
    setState({ kind: 'error', message: result.message });
  }

  if (state.kind === 'verify') {
    return (
      <div
        className="rounded-sm border-l-4 border-accent bg-tint p-6"
        role="status"
      >
        <h3 className="font-display text-[1.5rem] font-medium leading-tight">
          Check your e-mail to start the crawl
        </h3>
        <p className="mt-2">
          We sent a link to <strong>{state.email}</strong>. Open it and press
          Start: the crawl begins then, and you can create a free account to
          watch it live. The link works for 24 hours.
        </p>
        <p className="mt-4 text-[0.9375rem] text-muted">
          Nothing there in a few minutes? Check your spam folder, or email us.
        </p>
        {state.verifyUrl ? (
          <p className="mt-5">
            <ButtonLink href={state.verifyUrl}>
              Test build: open the link here
            </ButtonLink>
          </p>
        ) : null}
      </div>
    );
  }

  if (state.kind === 'done') {
    return (
      <div
        className="rounded-sm border-l-4 border-accent bg-tint p-6"
        role="status"
      >
        <h3 className="font-display text-[1.5rem] font-medium leading-tight">
          We are crawling your site
        </h3>
        <p className="mt-2">
          Your report will arrive at <strong>{state.email}</strong> within two
          hours. It lists every PDF we found, how many pages, which ones look
          scanned or untagged, and an estimated cost for each path. We keep only
          the metadata needed for the report.
        </p>
        <p className="mt-4">
          Want them fixed, not just counted?{' '}
          <Link href="/pilot/" className="text-link font-semibold">
            Join the pilot
          </Link>
          .
        </p>
      </div>
    );
  }

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      className="space-y-5"
      aria-describedby={`${id}-intro`}
    >
      <p id={`${id}-intro`} className="text-muted">
        Free, no credit card. We crawl up to 10,000 pages of your site and list
        every PDF we find, following your robots.txt.
      </p>

      <FormField
        id={`${id}-site`}
        label="Institution website"
        error={errors.site}
      >
        <input
          id={`${id}-site`}
          name="site"
          type="url"
          inputMode="url"
          autoComplete="url"
          placeholder="www.example.edu"
          className={inputClass}
          aria-invalid={errors.site ? true : undefined}
          aria-describedby={errors.site ? `${id}-site-error` : undefined}
          required
        />
      </FormField>

      <FormField id={`${id}-email`} label="Work email" error={errors.email}>
        <input
          id={`${id}-email`}
          name="email"
          type="email"
          autoComplete="email"
          className={inputClass}
          aria-invalid={errors.email ? true : undefined}
          aria-describedby={errors.email ? `${id}-email-error` : undefined}
          required
        />
      </FormField>

      <FormField id={`${id}-type`} label="Institution type">
        <select
          id={`${id}-type`}
          name="institution_type"
          className={inputClass}
          defaultValue={INSTITUTION_TYPES[0]}
        >
          {INSTITUTION_TYPES.map((type) => (
            <option key={type} value={type}>
              {type}
            </option>
          ))}
        </select>
      </FormField>

      <div className="hp-field" aria-hidden="true">
        <label htmlFor={`${id}-company`}>Company website</label>
        <input
          id={`${id}-company`}
          name="company_website"
          type="text"
          tabIndex={-1}
          autoComplete="off"
        />
      </div>

      <div className="flex items-start gap-3">
        <input
          id={`${id}-consent`}
          name="consent"
          type="checkbox"
          className="mt-1 h-5 w-5 shrink-0 accent-accent"
          aria-invalid={errors.consent ? true : undefined}
          aria-describedby={errors.consent ? `${id}-consent-error` : undefined}
        />
        <label htmlFor={`${id}-consent`}>
          I am authorized to request a crawl of this website and agree to
          receive the report by email.
        </label>
      </div>
      {errors.consent ? (
        <p
          id={`${id}-consent-error`}
          className="text-[0.9375rem] font-semibold text-warn"
          role="alert"
        >
          {errors.consent}
        </p>
      ) : null}

      {siteKey ? (
        <Turnstile siteKey={siteKey} onToken={setToken} resetKey={resetKey} />
      ) : null}

      {state.kind === 'error' ? (
        <p
          className="rounded-sm border-l-4 border-warn bg-surface p-4 text-warn"
          role="alert"
        >
          {state.message}
        </p>
      ) : null}

      <Button disabled={state.kind === 'submitting'}>
        {state.kind === 'submitting' ? 'Sending…' : 'Send me the free report'}
      </Button>
    </form>
  );
}
