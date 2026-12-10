import React from 'react';

/** A settings section: a heading, a line on what it is for, then its controls. */
export function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: React.ReactNode;
  children: React.ReactNode;
}) {
  const id = `section-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  return (
    <section aria-labelledby={id} className="space-y-4">
      <header>
        <h2 id={id} className="text-xl font-semibold">
          {title}
        </h2>
        {description && (
          <p className="text-sm text-muted-foreground">{description}</p>
        )}
      </header>
      {children}
    </section>
  );
}

/** Says plainly why a screen shows nothing to change. */
export function NotAllowed({ what }: { what: string }) {
  return (
    <p className="rounded-md border p-4 text-sm text-muted-foreground">
      Your role can&apos;t manage {what}. Ask an owner or admin of your
      organization.
    </p>
  );
}

/** An error from a Worker, announced to screen readers. */
export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p role="alert" className="text-sm text-destructive">
      {error instanceof Error ? error.message : String(error)}
    </p>
  );
}
