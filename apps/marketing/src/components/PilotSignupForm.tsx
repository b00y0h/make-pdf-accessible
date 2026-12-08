'use client';

import { FormEvent, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { FormField, inputClass } from '@/components/FormField';
import { normalizeWebsite } from '@/components/LeadForm';
import { DEADLINES } from '@/content/site';
import { postJson } from '@/lib/api';
import { formatLongDate } from '@/lib/dates';

// Pilot sign-up: a short form for visitors who want in before launch. It posts to the same
// endpoint as LeadForm (POST /v1/public/leads, source "pilot"), so the request is stored, emailed
// to the team and added to the CRM like any other pilot request. The API has no fields for PDF
// volume or deadline, so they travel in the message, one "Label: value" line each.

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
  consent?: string;
};

// Limits mirror the API's LeadRequest model; notes leave room for the lines added before them.
const LIMITS = {
  name: 200,
  email: 254,
  institution: 200,
  website: 2048,
  role: 200,
  notes: 4000,
} as const;

export const PDF_VOLUMES = [
  'Fewer than 500',
  '500 to 5,000',
  '5,000 to 50,000',
  'More than 50,000',
] as const;

const NOT_SURE = 'Not sure yet';

export const DEADLINE_OPTIONS = [
  ...Object.values(DEADLINES)
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => `${formatLongDate(d.date)}: ${d.label}`),
  'Another deadline, or none',
];

/** The message the API stores: what the visitor chose, then their notes. */
export function pilotMessage(fields: {
  volume: string;
  deadline: string;
  page: string;
  notes: string;
}): string {
  const lines = [
    'Pilot sign-up from the website.',
    `PDFs published: ${fields.volume || NOT_SURE}`,
    `Compliance deadline: ${fields.deadline || NOT_SURE}`,
    `Signed up on: ${fields.page || '/'}`,
  ];
  if (fields.notes) lines.push('', fields.notes);
  return lines.join('\n');
}

export function PilotSignupForm({
  headingLevel = 3,
}: {
  /** Level of the heading shown after a successful sign-up. */
  headingLevel?: 2 | 3;
}) {
  const id = useId();
  const [state, setState] = useState<State>({ kind: 'idle' });
  const [errors, setErrors] = useState<Errors>({});
  const doneRef = useRef<HTMLHeadingElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const DoneHeading = headingLevel === 2 ? 'h2' : 'h3';

  // The button is disabled while sending and the form unmounts on success, so focus would fall
  // to <body>. Move it to the outcome instead.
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
    const volume = field('volume');
    const deadline = field('deadline');
    const notes = field('notes');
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
    if (!consent)
      next.consent = 'Please confirm we may contact you about the pilot.';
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
      message: pilotMessage({
        volume,
        deadline,
        page: window.location.pathname,
        notes,
      }),
      source: 'pilot',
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
        <DoneHeading
          ref={doneRef}
          tabIndex={-1}
          className="font-display text-[1.5rem] font-medium leading-tight"
        >
          You are on the pilot list
        </DoneHeading>
        <p className="mt-2">
          We will write to <strong>{state.email}</strong> within one business
          day to agree scope and timing. Nothing is billed until you sign a
          pilot agreement.
        </p>
      </div>
    );
  }

  const described = (key: keyof Errors) =>
    errors[key] ? `${id}-${key}-error` : undefined;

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

      <div className="grid gap-5 sm:grid-cols-2">
        <FormField id={`${id}-name`} label="Your name" error={errors.name}>
          <input
            id={`${id}-name`}
            name="name"
            type="text"
            autoComplete="name"
            maxLength={LIMITS.name}
            className={inputClass}
            aria-invalid={errors.name ? true : undefined}
            aria-describedby={described('name')}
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
            aria-describedby={described('email')}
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
            aria-describedby={described('institution')}
            required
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
      </div>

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
          aria-describedby={described('website')}
        />
      </FormField>

      <FormField
        id={`${id}-volume`}
        label="About how many PDFs do you publish? (optional)"
      >
        <select
          id={`${id}-volume`}
          name="volume"
          defaultValue=""
          className={inputClass}
        >
          <option value="">{NOT_SURE}</option>
          {PDF_VOLUMES.map((v) => (
            <option key={v} value={v}>
              {v}
            </option>
          ))}
        </select>
      </FormField>

      <FormField
        id={`${id}-deadline`}
        label="Which deadline applies to you? (optional)"
      >
        <select
          id={`${id}-deadline`}
          name="deadline"
          defaultValue=""
          className={inputClass}
        >
          <option value="">{NOT_SURE}</option>
          {DEADLINE_OPTIONS.map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </select>
      </FormField>

      <FormField
        id={`${id}-notes`}
        label="What would you want the pilot to cover? (optional)"
      >
        <textarea
          id={`${id}-notes`}
          name="notes"
          rows={3}
          maxLength={LIMITS.notes}
          className={inputClass}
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
          aria-describedby={described('consent')}
        />
        <label htmlFor={`${id}-consent`}>
          I agree that you may contact me by email about the pilot.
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

      {/* Announces the submitting state (WCAG 4.1.3); see LeadForm. */}
      <p role="status" className="sr-only">
        {state.kind === 'submitting' ? 'Sending your sign-up…' : ''}
      </p>

      <Button disabled={state.kind === 'submitting'}>
        {state.kind === 'submitting'
          ? 'Sending your sign-up…'
          : 'Join the pilot'}
      </Button>
    </form>
  );
}
