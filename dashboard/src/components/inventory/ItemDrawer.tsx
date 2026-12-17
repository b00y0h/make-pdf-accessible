'use client';

import { plural } from '@/lib/utils';
import React, { useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  ApiError,
  DECISIONS,
  type Decision,
  type InventoryItem,
  decisionLabel,
  formatUsd,
  inventoryApi,
  remediationLabel,
} from '@/lib/inventory';

interface Props {
  item: InventoryItem | null;
  onClose: () => void;
}

/** One document: its facts, its decision history and the override form. */
export function ItemDrawer({ item, onClose }: Props) {
  const decisionId = useId();
  const noteId = useId();
  const queryClient = useQueryClient();
  const [decision, setDecision] = useState<Decision | ''>('');
  const [note, setNote] = useState('');
  const [message, setMessage] = useState('');

  const history = useQuery({
    queryKey: ['decisions', item?.id],
    queryFn: () => inventoryApi.decisions(item!.id),
    enabled: !!item,
  });

  const override = useMutation({
    mutationFn: () =>
      inventoryApi.override(item!.id, {
        decision: decision as Decision,
        note: note.trim() || undefined,
      }),
    onSuccess: async () => {
      setMessage('Saved. The earlier decisions stay in the history.');
      setNote('');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['decisions', item?.id] }),
        queryClient.invalidateQueries({ queryKey: ['inventory'] }),
        queryClient.invalidateQueries({ queryKey: ['triage'] }),
      ]);
    },
    onError: (error) =>
      setMessage(error instanceof ApiError ? error.message : 'Could not save.'),
  });

  return (
    <Sheet
      open={!!item}
      onOpenChange={(open) => {
        if (!open) {
          setMessage('');
          setDecision('');
          onClose();
        }
      }}
    >
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        {item && (
          <>
            <SheetHeader>
              <SheetTitle className="break-words">
                {item.title || item.url.split('/').pop() || item.url}
              </SheetTitle>
              <SheetDescription className="break-all">
                <a
                  href={item.url}
                  className="underline"
                  target="_blank"
                  rel="noreferrer"
                >
                  {item.url}
                </a>
              </SheetDescription>
            </SheetHeader>

            <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted-foreground">Decision</dt>
              <dd>{decisionLabel(item.decision)}</dd>
              <dt className="text-muted-foreground">Status</dt>
              <dd>{remediationLabel(item.remediation)}</dd>
              {item.remediation?.publication_url && (
                <>
                  <dt className="text-muted-foreground">Published page</dt>
                  <dd className="break-all">
                    <a
                      href={item.remediation.publication_url}
                      className="underline"
                      target="_blank"
                      rel="noreferrer"
                    >
                      {item.remediation.publication_url}
                      <span className="sr-only"> (opens in a new tab)</span>
                    </a>
                  </dd>
                </>
              )}
              <dt className="text-muted-foreground">Pages</dt>
              <dd>{item.page_count ?? 'unknown'}</dd>
              <dt className="text-muted-foreground">Kind</dt>
              <dd>{item.document_class}</dd>
              <dt className="text-muted-foreground">Text layer</dt>
              <dd>
                {item.has_text_layer == null
                  ? 'unknown'
                  : item.has_text_layer
                    ? 'yes'
                    : 'no (scanned)'}
              </dd>
              <dt className="text-muted-foreground">Tagged</dt>
              <dd>
                {item.is_tagged == null
                  ? 'unknown'
                  : item.is_tagged
                    ? 'yes'
                    : 'no'}
              </dd>
              <dt className="text-muted-foreground">Linked from</dt>
              <dd>{plural(item.inbound_page_count, 'page')}</dd>
            </dl>

            <form
              className="mt-6 space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (decision) override.mutate();
              }}
            >
              <h3 className="font-medium">Change the decision</h3>
              <div className="flex flex-col gap-1">
                <Label htmlFor={decisionId}>New decision</Label>
                <select
                  id={decisionId}
                  required
                  className="h-10 rounded-md border bg-background px-3 text-sm"
                  value={decision}
                  onChange={(event) =>
                    setDecision(event.target.value as Decision)
                  }
                >
                  <option value="">Choose…</option>
                  {DECISIONS.map((d) => (
                    <option key={d} value={d}>
                      {decisionLabel(d)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor={noteId}>Why (kept in the history)</Label>
                <Textarea
                  id={noteId}
                  value={note}
                  maxLength={2000}
                  onChange={(event) => setNote(event.target.value)}
                />
              </div>
              <Button type="submit" disabled={!decision || override.isPending}>
                Save decision
              </Button>
              <p role="status" aria-live="polite" className="text-sm">
                {message}
              </p>
            </form>

            <h3 className="mt-6 font-medium">History</h3>
            {history.isLoading && <p className="text-sm">Loading…</p>}
            <ol className="mt-2 space-y-3">
              {(history.data ?? []).map((row) => (
                <li key={row.id} className="rounded-md border p-3 text-sm">
                  <p className="font-medium">
                    {decisionLabel(row.decision)}
                    {row.proposal
                      ? ` (proposed: ${decisionLabel(row.proposal)})`
                      : ''}
                  </p>
                  <p>{row.rationale}</p>
                  <p className="text-muted-foreground">
                    {row.decided_by === 'staff'
                      ? 'Staff'
                      : `Rule ${row.rule_id}`}{' '}
                    · {new Date(row.decided_at).toLocaleString()}
                    {row.estimated_cost_cents
                      ? ` · estimate ${formatUsd(row.estimated_cost_cents)}`
                      : ''}
                  </p>
                  {row.citation && (
                    <p className="text-muted-foreground">
                      Source: {row.citation}
                    </p>
                  )}
                </li>
              ))}
            </ol>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
