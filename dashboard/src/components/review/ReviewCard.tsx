'use client';

import React, { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  REVIEW_KINDS,
  type ReviewAnswer,
  type ReviewItem,
  pageUrl,
} from '@/lib/review';

const STATUS_LABELS: Record<string, string> = {
  open: 'Waiting for review',
  approved: 'Approved',
  edited: 'Edited',
  rejected: 'Rejected',
};

function confidenceText(value: number | null): string {
  if (value === null) return 'Confidence not given';
  return `${Math.round(value * 100)}% confident`;
}

/**
 * One item of machine output for a person to answer. Alt text is approved or
 * edited (a figure needs words, or a decorative mark); a scanned page is
 * approved or rejected. When the card itself has focus, A approves, E edits
 * alt text and R rejects a scanned page.
 */
export function ReviewCard({
  item,
  busy,
  canReview,
  onAnswer,
}: {
  item: ReviewItem;
  busy: boolean;
  canReview: boolean;
  onAnswer: (answer: ReviewAnswer) => void;
}) {
  const altId = useId();
  const headingId = useId();
  const [editing, setEditing] = useState(false);
  const [alt, setAlt] = useState(item.proposed.alt ?? '');
  const [decorative, setDecorative] = useState(!!item.proposed.decorative);
  const isAlt = item.kind === 'alt_text';
  const open = item.status === 'open';

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget || !open || !canReview || busy)
      return;
    const key = event.key.toLowerCase();
    if (key === 'a') onAnswer({ action: 'approve' });
    else if (key === 'r' && !isAlt) onAnswer({ action: 'reject' });
    else if (key === 'e' && isAlt) setEditing(true);
    else return;
    event.preventDefault();
  };

  return (
    <article
      aria-labelledby={headingId}
      tabIndex={open && canReview ? 0 : -1}
      onKeyDown={onKeyDown}
      className="space-y-3 rounded-md border p-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id={headingId} className="font-semibold">
          {REVIEW_KINDS[item.kind] ?? item.kind}
          {item.page ? `, page ${item.page}` : ''}
          <span className="font-normal text-muted-foreground">
            {' '}
            in {item.document_title || 'Untitled document'}
          </span>
        </h2>
        <span className="text-sm text-muted-foreground">
          {STATUS_LABELS[item.status] ?? item.status}
          {open ? `, ${confidenceText(item.confidence)}` : ''}
        </span>
      </header>

      {isAlt ? (
        <div className="space-y-1 text-sm">
          <p className="text-muted-foreground">Machine-written alt text:</p>
          <blockquote className="border-l-4 pl-3">
            {item.proposed.decorative
              ? 'Marked decorative (no alt text).'
              : item.proposed.alt || 'None written.'}
          </blockquote>
          {item.proposed.note && (
            <p className="text-muted-foreground">Note: {item.proposed.note}</p>
          )}
        </div>
      ) : item.kind === 'ocr_page' ? (
        <p className="text-sm">
          The text recognized on this scanned page may be wrong
          {typeof item.proposed.words === 'number'
            ? ` (${item.proposed.words} words read)`
            : ''}
          . Check the page and approve it, or reject it to flag the page.
        </p>
      ) : (
        <div className="space-y-1 text-sm">
          <p>
            {typeof item.proposed.finding === 'string' && item.proposed.finding
              ? `Possible problem: ${item.proposed.finding.replace(/\.$/, '')}.`
              : 'The automatic check was not sure about this element.'}
          </p>
          <p className="text-muted-foreground">
            Check it on the page. Approve it if it reads correctly, or reject it
            to record that it needs fixing.
          </p>
        </div>
      )}

      {!open && item.resolution && (
        <p className="text-sm">
          {item.resolution.action === 'edit'
            ? item.resolution.decorative
              ? 'Changed to decorative.'
              : `Changed to: “${item.resolution.alt}”.`
            : ''}
          {item.resolution.action === 'edit' &&
            (item.resolution.applied === true
              ? ' It is in the PDF.'
              : item.resolution.applied === false
                ? ' It could not be matched to the image in the PDF; the change is recorded in the evidence pack.'
                : ' It goes into the PDF once every item on this document is reviewed.')}
          {item.resolved_by_email && ` By ${item.resolved_by_email}.`}
        </p>
      )}

      {editing && (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            onAnswer({ action: 'edit', alt, decorative });
            setEditing(false);
          }}
        >
          <Label htmlFor={altId}>Alt text</Label>
          <Textarea
            id={altId}
            rows={3}
            maxLength={2000}
            value={alt}
            disabled={decorative}
            autoFocus
            onChange={(event) => setAlt(event.target.value)}
          />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={decorative}
              onChange={(event) => setDecorative(event.target.checked)}
            />
            Decorative: screen readers should skip this image
          </label>
          <div className="flex gap-2">
            <Button
              type="submit"
              size="sm"
              disabled={busy || (!decorative && !alt.trim())}
            >
              Save
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setEditing(false)}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {item.page && (
          <Button asChild size="sm" variant="outline">
            <a
              href={pageUrl(
                item.job_id,
                item.page,
                isAlt ? 'described' : 'tagged'
              )}
              target="_blank"
              rel="noreferrer"
            >
              See page {item.page}
              <span className="sr-only"> (opens a PDF in a new tab)</span>
            </a>
          </Button>
        )}
        {open && canReview && !editing && (
          <>
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => onAnswer({ action: 'approve' })}
            >
              Approve
            </Button>
            {isAlt && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => setEditing(true)}
              >
                Edit
              </Button>
            )}
            {!isAlt && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => onAnswer({ action: 'reject' })}
              >
                Reject
              </Button>
            )}
          </>
        )}
      </div>
    </article>
  );
}
