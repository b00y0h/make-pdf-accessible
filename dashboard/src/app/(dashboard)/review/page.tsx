'use client';

import React, { Suspense, useId, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { ReviewCard } from '@/components/review/ReviewCard';
import { useTenant } from '@/components/settings/useTenant';
import { REVIEW_KINDS, type ReviewAnswer, reviewApi } from '@/lib/review';
import { plural } from '@/lib/utils';

/** Items at or above this confidence can be approved together. */
const BATCH_CONFIDENCE = 0.9;

function ReviewScreen() {
  const params = useSearchParams();
  const kindId = useId();
  const statusId = useId();
  const queryClient = useQueryClient();
  const tenant = useTenant();
  const canReview = tenant.can('review:write');
  const [kind, setKind] = useState(params.get('kind') ?? '');
  const [status, setStatus] = useState<'open' | 'resolved'>('open');
  const jobId = params.get('job') ?? undefined;
  const [message, setMessage] = useState('');

  const summary = useQuery({
    queryKey: ['review-summary'],
    queryFn: reviewApi.summary,
  });
  const items = useInfiniteQuery({
    queryKey: ['review', kind, status, jobId],
    queryFn: ({ pageParam }) =>
      reviewApi.items({
        kind: kind || undefined,
        status,
        job_id: jobId,
        cursor: pageParam ?? undefined,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
  });
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['review'] }),
      queryClient.invalidateQueries({ queryKey: ['review-summary'] }),
    ]);

  const answer = useMutation({
    mutationFn: (input: { id: string; answer: ReviewAnswer }) =>
      reviewApi.answer(input.id, input.answer),
    onSuccess: (result) => {
      setMessage(
        result.document_verified
          ? `Done. ${result.item.document_title || 'The document'} has nothing left to review and is now verified. Edited alt text now goes into the PDF, and a new signed evidence pack is written.`
          : `Saved. ${plural(result.job_open, 'item')} left on this document.`
      );
      return refresh();
    },
  });
  const all = items.data?.pages.flatMap((p) => p.items) ?? [];
  const confident = all.filter(
    (i) =>
      i.status === 'open' &&
      i.confidence !== null &&
      i.confidence >= BATCH_CONFIDENCE
  );
  const batch = useMutation({
    mutationFn: async () => {
      for (const item of confident)
        await reviewApi.answer(item.id, { action: 'approve' });
      return confident.length;
    },
    onSuccess: (n) => {
      setMessage(`Approved ${plural(n, 'item')}.`);
      return refresh();
    },
  });

  const s = summary.data;
  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Review</h1>
        <p className="max-w-3xl text-muted-foreground">
          Machine-written alt text and weakly recognized scanned pages wait here
          for a person. A document is verified only when nothing on it is left
          to review.
        </p>
      </header>

      {s && (
        <p className="text-sm">
          {s.open
            ? `${plural(s.open, 'item')} waiting: ${Object.entries(s.by_kind)
                .map(([k, n]) => `${n} ${REVIEW_KINDS[k] ?? k}`.toLowerCase())
                .join(', ')}.`
            : 'Nothing is waiting for review.'}
        </p>
      )}

      <div className="flex flex-wrap items-end gap-4">
        <div className="space-y-1">
          <label htmlFor={kindId} className="text-sm font-medium">
            Kind
          </label>
          <select
            id={kindId}
            className="block h-9 rounded-md border bg-background px-2 text-sm"
            value={kind}
            onChange={(event) => setKind(event.target.value)}
          >
            <option value="">All kinds</option>
            <option value="alt_text">{REVIEW_KINDS.alt_text}</option>
            <option value="ocr_page">{REVIEW_KINDS.ocr_page}</option>
            <option value="heading_level">{REVIEW_KINDS.heading_level}</option>
            <option value="table_header">{REVIEW_KINDS.table_header}</option>
            <option value="reading_order">{REVIEW_KINDS.reading_order}</option>
          </select>
        </div>
        <div className="space-y-1">
          <label htmlFor={statusId} className="text-sm font-medium">
            Show
          </label>
          <select
            id={statusId}
            className="block h-9 rounded-md border bg-background px-2 text-sm"
            value={status}
            onChange={(event) =>
              setStatus(event.target.value as 'open' | 'resolved')
            }
          >
            <option value="open">Waiting for review</option>
            <option value="resolved">Already reviewed</option>
          </select>
        </div>
        {status === 'open' && canReview && confident.length > 1 && (
          <Button
            type="button"
            variant="outline"
            disabled={batch.isPending}
            onClick={() => {
              if (
                window.confirm(
                  `Approve ${confident.length} items the machine was at least ${BATCH_CONFIDENCE * 100}% sure of? Check a few first.`
                )
              )
                batch.mutate();
            }}
          >
            Approve {confident.length} high-confidence items
          </Button>
        )}
      </div>

      {canReview && status === 'open' && all.length > 0 && (
        <p className="text-sm text-muted-foreground">
          Keyboard: Tab to an item, then press A to approve, E to edit alt text
          or R to reject a scanned page.
        </p>
      )}
      {!tenant.isPending && !canReview && (
        <p className="rounded-md border p-4 text-sm">
          Your role can read the queue but not answer it. Ask an owner or admin
          for the reviewer or editor role.
        </p>
      )}

      <p role="status" aria-live="polite" className="text-sm">
        {message}
      </p>
      {(items.error || answer.error || batch.error) && (
        <p role="alert" className="text-sm text-destructive">
          {((items.error ?? answer.error ?? batch.error) as Error).message}
        </p>
      )}

      {items.isLoading ? (
        <p>Loading…</p>
      ) : all.length ? (
        <div className="space-y-3">
          {all.map((item) => (
            <ReviewCard
              key={item.id}
              item={item}
              canReview={canReview}
              busy={answer.isPending || batch.isPending}
              onAnswer={(a) => {
                setMessage('');
                answer.mutate({ id: item.id, answer: a });
              }}
            />
          ))}
          {items.hasNextPage && (
            <Button
              type="button"
              variant="outline"
              disabled={items.isFetchingNextPage}
              onClick={() => items.fetchNextPage()}
            >
              Show more
            </Button>
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          {status === 'open'
            ? 'Nothing to review here.'
            : 'Nothing has been reviewed yet.'}
        </p>
      )}
    </div>
  );
}

export default function ReviewPage() {
  return (
    <Suspense fallback={<p>Loading…</p>}>
      <ReviewScreen />
    </Suspense>
  );
}
