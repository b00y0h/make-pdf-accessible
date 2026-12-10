'use client';

import React, { useId, useState } from 'react';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { type AdminUser, adminApi } from '@/lib/admin';
import { plural } from '@/lib/utils';

const day = (value: string | null) =>
  value ? new Date(value).toLocaleDateString() : 'Never';

function Organizations({ user }: { user: AdminUser }) {
  if (!user.memberships.length) return <>None</>;
  return (
    <ul className="space-y-1">
      {user.memberships.map((m) => (
        <li key={m.tenantId}>
          {m.name} <span className="text-muted-foreground">({m.role})</span>
        </li>
      ))}
    </ul>
  );
}

function Detail({ id, onClose }: { id: string; onClose: () => void }) {
  const headingId = useId();
  const queryClient = useQueryClient();
  const user = useQuery({
    queryKey: ['admin-user', id],
    queryFn: () => adminApi.user(id),
  });
  const signOut = useMutation({
    mutationFn: () => adminApi.signOut(id),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin-user', id] }),
        queryClient.invalidateQueries({ queryKey: ['admin-users'] }),
      ]),
  });
  const u = user.data;
  return (
    <section
      aria-labelledby={headingId}
      className="space-y-3 rounded-md border bg-background p-4"
    >
      <div className="flex items-start justify-between gap-4">
        <h2 id={headingId} className="text-lg font-semibold">
          {u ? u.name || u.email : 'User'}
        </h2>
        <Button type="button" size="sm" variant="outline" onClick={onClose}>
          Close
        </Button>
      </div>
      {user.isLoading && <p>Loading…</p>}
      {user.error && (
        <p role="alert" className="text-sm text-destructive">
          {(user.error as Error).message}
        </p>
      )}
      {u && (
        <>
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-muted-foreground">E-mail</dt>
              <dd>
                {u.email} {u.emailVerified ? '(verified)' : '(not verified)'}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Signs in with</dt>
              <dd>{u.signInMethods?.join(', ') || 'Nothing linked yet'}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Two-step sign-in</dt>
              <dd>{u.twoFactor ? 'On' : 'Off'}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Active sessions</dt>
              <dd>{u.activeSessions}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Joined</dt>
              <dd>{day(u.createdAt)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Last signed in</dt>
              <dd>{day(u.lastLoginAt)}</dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-muted-foreground">Organizations</dt>
              <dd>
                <Organizations user={u} />
              </dd>
            </div>
          </dl>
          <div className="space-y-2">
            <Button
              type="button"
              variant="outline"
              disabled={signOut.isPending || u.activeSessions === 0}
              onClick={() => {
                if (
                  window.confirm(
                    `Sign ${u.email} out of every browser? They can sign in again.`
                  )
                )
                  signOut.mutate();
              }}
            >
              Sign out everywhere
            </Button>
            <p role="status" aria-live="polite" className="text-sm">
              {signOut.data
                ? `Ended ${plural(signOut.data.ended, 'session')}.`
                : ''}
            </p>
            {signOut.error && (
              <p role="alert" className="text-sm text-destructive">
                {(signOut.error as Error).message}
              </p>
            )}
          </div>
        </>
      )}
    </section>
  );
}

/**
 * Every user of the platform, with their organizations and roles. Roles are
 * changed by each organization's owners and admins in Settings, Team.
 */
export function PlatformUsers() {
  const searchId = useId();
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const users = useInfiniteQuery({
    queryKey: ['admin-users', q],
    queryFn: ({ pageParam }) =>
      adminApi.users({ q, offset: pageParam ?? undefined }),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.nextOffset,
  });
  const all = users.data?.pages.flatMap((p) => p.users) ?? [];

  return (
    <div className="space-y-4">
      <form
        role="search"
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setQ(text.trim());
        }}
      >
        <div className="space-y-1">
          <label htmlFor={searchId} className="text-sm font-medium">
            Search by e-mail, name or organization
          </label>
          <Input
            id={searchId}
            value={text}
            onChange={(event) => setText(event.target.value)}
            className="w-80"
          />
        </div>
        <Button type="submit">Search</Button>
      </form>

      {users.error && (
        <p role="alert" className="text-sm text-destructive">
          {(users.error as Error).message}
        </p>
      )}
      {selected && <Detail id={selected} onClose={() => setSelected(null)} />}
      {users.isLoading ? (
        <p>Loading…</p>
      ) : all.length ? (
        <>
          <Table>
            <TableCaption className="sr-only">Users</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">User</TableHead>
                <TableHead scope="col">Organizations</TableHead>
                <TableHead scope="col">Two-step</TableHead>
                <TableHead scope="col">Last signed in</TableHead>
                <TableHead scope="col">
                  <span className="sr-only">Details</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {all.map((u) => (
                <TableRow key={u.id}>
                  <TableCell>
                    <div className="font-medium">{u.name || u.email}</div>
                    {u.name && (
                      <div className="text-sm text-muted-foreground">
                        {u.email}
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    <Organizations user={u} />
                  </TableCell>
                  <TableCell>{u.twoFactor ? 'On' : 'Off'}</TableCell>
                  <TableCell>{day(u.lastLoginAt)}</TableCell>
                  <TableCell>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setSelected(u.id)}
                    >
                      Details
                      <span className="sr-only"> for {u.email}</span>
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {users.hasNextPage && (
            <Button
              type="button"
              variant="outline"
              disabled={users.isFetchingNextPage}
              onClick={() => users.fetchNextPage()}
            >
              Show more
            </Button>
          )}
        </>
      ) : (
        <p className="text-sm text-muted-foreground">No users found.</p>
      )}
    </div>
  );
}
