'use client';

import React, { useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ErrorText, NotAllowed, Section } from '@/components/settings/Section';
import { useTenant } from '@/components/settings/useTenant';
import {
  ROLES,
  ROLE_HELP,
  type Invited,
  type Role,
  accountApi,
  isInvited,
} from '@/lib/account';

const when = (value: string | null) =>
  value ? new Date(value).toLocaleDateString() : 'Never';

function RoleSelect({
  id,
  value,
  onChange,
  label,
  disabled,
}: {
  id?: string;
  value: Role;
  onChange: (role: Role) => void;
  label?: string;
  disabled?: boolean;
}) {
  return (
    <select
      id={id}
      aria-label={label}
      className="block h-9 rounded-md border bg-background px-2 text-sm capitalize"
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value as Role)}
    >
      {ROLES.map((role) => (
        <option key={role} value={role}>
          {role}
        </option>
      ))}
    </select>
  );
}

export default function MembersPage() {
  const emailId = useId();
  const roleId = useId();
  const queryClient = useQueryClient();
  const tenant = useTenant();
  const tenantId = tenant.tenantId;
  const allowed = tenant.can('members:manage');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('editor');
  const [message, setMessage] = useState('');
  // The link of an invitation we could not e-mail, to pass on by hand.
  const [link, setLink] = useState<Invited | null>(null);

  const members = useQuery({
    queryKey: ['members', tenantId],
    queryFn: () => accountApi.members(tenantId!),
    enabled: allowed && !!tenantId,
  });
  const invitations = useQuery({
    queryKey: ['invitations', tenantId],
    queryFn: () => accountApi.invitations(tenantId!),
    enabled: allowed && !!tenantId,
  });
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['members', tenantId] });
    queryClient.invalidateQueries({ queryKey: ['invitations', tenantId] });
  };

  const put = useMutation({
    mutationFn: (input: { email: string; role: Role }) =>
      accountApi.putMember(tenantId!, input.email, input.role),
    onSuccess: (result, input) => {
      if (isInvited(result)) {
        setMessage(
          result.emailed
            ? `Invited ${result.email} as ${articled(result.role)}. We e-mailed them a link that works for ${INVITE_DAYS} days.`
            : `Invited ${result.email} as ${articled(result.role)}. Send them the link below; it works once, for ${INVITE_DAYS} days.`
        );
        setLink(result.emailed ? null : result);
      } else {
        setMessage(`${input.email} is now ${articled(input.role)}.`);
        setLink(null);
      }
      setEmail('');
      refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: (invitation: { id: string; email: string }) =>
      accountApi.revokeInvitation(tenantId!, invitation.id),
    onSuccess: (_, invitation) => {
      setMessage(`Withdrew the invitation for ${invitation.email}.`);
      setLink(null);
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (member: { userId: string; email: string }) =>
      accountApi.removeMember(tenantId!, member.userId),
    onSuccess: (_, member) => {
      setMessage(`Removed ${member.email}. Their sessions here have ended.`);
      refresh();
    },
  });

  return (
    <div className="space-y-8">
      <header>
        <h1 className="text-2xl font-semibold">Team</h1>
        <p className="text-muted-foreground">
          Who can use {tenant.tenantName ?? 'your organization'} and what each
          person may do.
        </p>
      </header>

      {tenant.isPending && <p>Loading…</p>}
      {!tenant.isPending && !allowed && <NotAllowed what="the team" />}

      {allowed && (
        <>
          <Section
            title="Add someone"
            description={
              <>
                Someone who already has an account joins straight away. Anyone
                else gets an invitation link by e-mail. People from a campus
                that signs in with SSO join on their first sign-in, with the
                role set under Sign-in and SSO.
              </>
            }
          >
            <form
              className="flex max-w-2xl flex-wrap items-end gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                setMessage('');
                put.mutate({ email: email.trim(), role });
              }}
            >
              <div className="grow space-y-1">
                <Label htmlFor={emailId}>E-mail</Label>
                <Input
                  id={emailId}
                  type="email"
                  required
                  autoComplete="off"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={roleId}>Role</Label>
                <RoleSelect id={roleId} value={role} onChange={setRole} />
              </div>
              <Button type="submit" disabled={!email.trim() || put.isPending}>
                Add or invite
              </Button>
            </form>
            <p className="text-sm text-muted-foreground">{ROLE_HELP[role]}</p>
          </Section>

          <p role="status" aria-live="polite" className="text-sm">
            {message}
          </p>
          {link && <InviteLink invited={link} />}
          <ErrorText
            error={
              members.error ??
              invitations.error ??
              put.error ??
              remove.error ??
              revoke.error
            }
          />

          {!!invitations.data?.length && (
            <Section title="Invitations not yet accepted">
              <Table>
                <TableCaption>
                  An invitation link works once. Withdrawing one stops its link
                  from working; inviting the same address again replaces it.
                </TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">E-mail</TableHead>
                    <TableHead scope="col">Role</TableHead>
                    <TableHead scope="col">Invited by</TableHead>
                    <TableHead scope="col">Expires</TableHead>
                    <TableHead scope="col">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {invitations.data.map((invitation) => (
                    <TableRow key={invitation.id}>
                      <TableCell>{invitation.email}</TableCell>
                      <TableCell className="capitalize">
                        {invitation.role}
                      </TableCell>
                      <TableCell>{invitation.invitedBy ?? '—'}</TableCell>
                      <TableCell>{when(invitation.expiresAt)}</TableCell>
                      <TableCell className="text-right">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={revoke.isPending}
                          onClick={() => revoke.mutate(invitation)}
                        >
                          Withdraw
                          <span className="sr-only">
                            {' '}
                            the invitation for {invitation.email}
                          </span>
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Section>
          )}

          <Section title="Members">
            {members.isLoading && <p>Loading…</p>}
            {members.data && (
              <Table>
                <TableCaption>
                  {plural(members.data.length)} in{' '}
                  {tenant.tenantName ?? 'your organization'}. Only an owner can
                  add or remove an owner, and the last owner can&apos;t leave.
                </TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">Name</TableHead>
                    <TableHead scope="col">E-mail</TableHead>
                    <TableHead scope="col">Role</TableHead>
                    <TableHead scope="col">Last signed in</TableHead>
                    <TableHead scope="col">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {members.data.map((member) => {
                    const self = member.userId === tenant.user?.id;
                    return (
                      <TableRow key={member.userId}>
                        <TableCell>
                          {member.name || '—'}
                          {self && ' (you)'}
                        </TableCell>
                        <TableCell>{member.email}</TableCell>
                        <TableCell>
                          <RoleSelect
                            label={`Role of ${member.email}`}
                            value={member.role}
                            disabled={put.isPending}
                            onChange={(next) =>
                              put.mutate({ email: member.email, role: next })
                            }
                          />
                        </TableCell>
                        <TableCell>{when(member.lastLoginAt)}</TableCell>
                        <TableCell className="text-right">
                          {!self && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={remove.isPending}
                              onClick={() => {
                                if (
                                  window.confirm(
                                    `Remove ${member.email} from ${tenant.tenantName ?? 'this organization'}?`
                                  )
                                )
                                  remove.mutate(member);
                              }}
                            >
                              Remove
                              <span className="sr-only"> {member.email}</span>
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </Section>

          <Section title="What each role may do">
            <dl className="grid max-w-3xl gap-2 text-sm sm:grid-cols-[8rem_1fr]">
              {ROLES.map((r) => (
                <React.Fragment key={r}>
                  <dt className="font-medium capitalize">{r}</dt>
                  <dd className="text-muted-foreground">{ROLE_HELP[r]}</dd>
                </React.Fragment>
              ))}
            </dl>
          </Section>
        </>
      )}
    </div>
  );
}

/** The link of an invitation we could not e-mail, with a button to copy it. */
function InviteLink({ invited }: { invited: Invited }) {
  const id = useId();
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex max-w-2xl flex-wrap items-end gap-3">
      <div className="grow space-y-1">
        <Label htmlFor={id}>Invitation link for {invited.email}</Label>
        <Input
          id={id}
          readOnly
          value={invited.inviteUrl}
          onFocus={(event) => event.target.select()}
        />
      </div>
      <Button
        type="button"
        variant="outline"
        onClick={async () => {
          await navigator.clipboard.writeText(invited.inviteUrl);
          setCopied(true);
        }}
      >
        {copied ? 'Copied' : 'Copy link'}
      </Button>
    </div>
  );
}

const INVITE_DAYS = 14;
const plural = (n: number) => (n === 1 ? '1 person' : `${n} people`);
const articled = (role: Role) =>
  `${role === 'owner' || role === 'admin' ? 'an' : 'a'} ${role}`;
