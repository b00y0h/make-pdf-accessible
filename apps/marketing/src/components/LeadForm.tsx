'use client';

import { FormEvent, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { FormField, inputClass } from '@/components/FormField';
import { postJson } from '@/lib/api';

export type LeadSource = 'pilot' | 'contact';

type State =
  | { kind: 'idle' }
  | { kind: 'submitting' }
  | { kind: 'done'; email: string }
  | { kind: 'error'; message: string };

// Keys equal the input names, so the first key finds the first invalid field.
type Errors = {
  name?: string;
  email?: string;
  institution?: string;
  website?: string;
  message?: string;
  consent?: string;
};

// Limits mirror the API's LeadRequest model (POST /v1/public/leads), so a valid
// submit here never comes back as a 422.
const LIMITS = {
  name: 200,
  email: 254,
  institution: 200,
  website: 2048,
  role: 200,
  message: 5000,
} as const;

const COPY: Record<
  LeadSource,
  { button: string; sending: string; title: string }
> = {
  pilot: {
    button: 'Request a pilot',
    sending: 'Sending your request…',
    title: 'We have your pilot request',
  },
  contact: {
    button: 'Send message',
    sending: 'Sending your message…',
    title: 'We have your message',
  },
};

// Blank is allowed (the field is optional); anything else must be a website with a
// dotted hostname. Adds https:// when the scheme is missing, as SiteReportForm does.
export function normalizeWebsite(
  value: string
): { ok: true; url: string | null } | { ok: false } {
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, url: null };
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (!url.hostname.includes('.')) return { ok: false };
    return { ok: true, url: url.origin };
  } catch {
    return { ok: false };
  }
}

export function LeadForm({ source }: { source: LeadSource }) {
  const id = useId();
  const copy = COPY[source];
  const [state, setState] = useState<State>({ kind: 'idle' });
  const [errors, setErrors] = useState<Errors>({});
  const doneRef = useRef<HTMLHeadingElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  // The submit button is disabled while sending and the form unmounts on success, so
  // focus would fall to <body>. Move it to the outcome instead.
  useEffect(() => {
    if (state.kind === 'done') doneRef.current?.focus();
    if (state.kind === 'error') errorRef.current?.focus();
  }, [state]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const field = (key: string) => String(data.get(key) ?? '').trim();
    const name = field('name');
    const email = field('email');
    const institution = field('institution');
    const website = normalizeWebsite(field('website'));
    const role = field('role');
    const message = field('message');
    const consent = data.get('consent') === 'on';
    const honeypot = String(data.get('company_website') ?? '');

    const next: Errors = {};
    if (!name) next.name = 'Enter your name.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      next.email = 'Enter a work email address, for example name@example.edu.';
    if (!institution) next.institution = 'Enter the name of your institution.';
    if (!website.ok)
      next.website =
        'Enter a website address such as www.example.edu, or leave it blank.';
    if (!message) next.message = 'Enter a message.';
    if (!consent)
      next.consent = 'Please confirm we may contact you about this request.';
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

    setState({ kind: 'submitting' });
    const result = await postJson<{ lead_id: string }>('/v1/public/leads', {
      name,
      email,
      institution,
      website: website.ok ? website.url : null,
      role: role || null,
      message,
      source,
      consent: true,
    });
    if (result.ok) {
      setState({ kind: 'done', email });
      return;
    }
    if (result.status === 429) {
      setState({
        kind: 'error',
        message:
          'We have had too many requests from your network in the last hour. Please try again later, or email us instead; nothing you typed was lost.',
      });
      return;
    }
    setState({ kind: 'error', message: result.message });
  }

  if (state.kind === 'done') {
    return (
      <div
        className="rounded-sm border-l-4 border-accent bg-bg p-6"
        role="status"
      >
        <h3
          ref={doneRef}
          tabIndex={-1}
          className="font-display text-[1.5rem] font-medium leading-tight"
        >
          {copy.title}
        </h3>
        <p className="mt-2">
          We will reply to <strong>{state.email}</strong>.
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
        All fields are required unless marked optional.
      </p>

      <FormField id={`${id}-name`} label="Your name" error={errors.name}>
        <input
          id={`${id}-name`}
          name="name"
          type="text"
          autoComplete="name"
          maxLength={LIMITS.name}
          className={inputClass}
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={errors.name ? `${id}-name-error` : undefined}
          required
        />
      </FormField>

      <FormField id={`${id}-email`} label="Work email" error={errors.email}>
        <input
          id={`${id}-email`}
          name="email"
          type="email"
          autoComplete="email"
          maxLength={LIMITS.email}
          className={inputClass}
          aria-invalid={errors.email ? true : undefined}
          aria-describedby={errors.email ? `${id}-email-error` : undefined}
          required
        />
      </FormField>

      <FormField
        id={`${id}-institution`}
        label="Institution"
        error={errors.institution}
      >
        <input
          id={`${id}-institution`}
          name="institution"
          type="text"
          autoComplete="organization"
          maxLength={LIMITS.institution}
          className={inputClass}
          aria-invalid={errors.institution ? true : undefined}
          aria-describedby={
            errors.institution ? `${id}-institution-error` : undefined
          }
          required
        />
      </FormField>

      <FormField
        id={`${id}-website`}
        label="Website (optional)"
        error={errors.website}
      >
        <input
          id={`${id}-website`}
          name="website"
          type="url"
          inputMode="url"
          autoComplete="url"
          placeholder="www.example.edu"
          maxLength={LIMITS.website}
          className={inputClass}
          aria-invalid={errors.website ? true : undefined}
          aria-describedby={errors.website ? `${id}-website-error` : undefined}
        />
      </FormField>

      <FormField id={`${id}-role`} label="Role (optional)">
        <input
          id={`${id}-role`}
          name="role"
          type="text"
          autoComplete="organization-title"
          maxLength={LIMITS.role}
          className={inputClass}
        />
      </FormField>

      <FormField id={`${id}-message`} label="Message" error={errors.message}>
        <textarea
          id={`${id}-message`}
          name="message"
          rows={5}
          maxLength={LIMITS.message}
          className={inputClass}
          aria-invalid={errors.message ? true : undefined}
          aria-describedby={errors.message ? `${id}-message-error` : undefined}
          required
        />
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
          className="mt-0.5 h-6 w-6 shrink-0 accent-accent"
          required
          aria-invalid={errors.consent ? true : undefined}
          aria-describedby={errors.consent ? `${id}-consent-error` : undefined}
        />
        <label htmlFor={`${id}-consent`}>
          I agree that you may contact me by email about this request.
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

      {state.kind === 'error' ? (
        <p
          ref={errorRef}
          tabIndex={-1}
          className="rounded-sm border-l-4 border-warn bg-surface p-4 text-warn"
          role="alert"
        >
          {state.message}
        </p>
      ) : null}

      {/* Announces the submitting state (WCAG 4.1.3): present and empty from first paint so
          screen readers register it before it speaks. Hidden because the button already
          shows the same words. */}
      <p role="status" className="sr-only">
        {state.kind === 'submitting' ? copy.sending : ''}
      </p>

      <Button disabled={state.kind === 'submitting'}>
        {state.kind === 'submitting' ? copy.sending : copy.button}
      </Button>
    </form>
  );
}
