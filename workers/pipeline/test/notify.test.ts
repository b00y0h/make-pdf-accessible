import { describe, expect, it, vi } from 'vitest';
import type { Tx } from '../src/db.ts';
import type { Env } from '../src/env.ts';
import {
  claimNotice,
  noticeRecipients,
  sendMail,
  waitingMail,
} from '../src/notify.ts';

const tx = (answer: (sql: string) => unknown[]) =>
  ({ query: async (sql: string) => answer(sql) }) as unknown as Tx;

describe('the jobs-waiting email', () => {
  it('says how many wait, that they start by themselves, and links to run one now', () => {
    const mail = waitingMail(
      ['a@x.edu'],
      3,
      1,
      'https://api.x/v1/jobs/j/run-now',
      'prod'
    );
    expect(mail.subject).toBe('3 documents are waiting their turn');
    expect(mail.text).toMatch(/1 document at a time/);
    expect(mail.text).toMatch(/start by themselves/);
    expect(mail.text).toContain('https://api.x/v1/jobs/j/run-now');
    expect(mail.html).toContain('href="https://api.x/v1/jobs/j/run-now"');
  });

  it('marks non-production mail and escapes the link', () => {
    const mail = waitingMail(['a@x.edu'], 1, 3, 'https://x/"<b>', 'dev');
    expect(mail.subject).toBe('[dev] 1 document is waiting their turn');
    expect(mail.html).not.toContain('"<b>');
  });
});

describe('notices', () => {
  it('go out only when the throttle row was claimed', async () => {
    expect(
      await claimNotice(
        tx(() => [{ kind: 'jobs_waiting' }]),
        'jobs_waiting'
      )
    ).toBe(true);
    expect(
      await claimNotice(
        tx(() => []),
        'jobs_waiting'
      )
    ).toBe(false);
  });

  it('go to owners, admins and billing members, else the buyer', async () => {
    expect(
      await noticeRecipients(
        tx((sql) => (sql.includes('memberships') ? [{ email: 'o@x.edu' }] : []))
      )
    ).toEqual(['o@x.edu']);
    expect(
      await noticeRecipients(
        tx((sql) =>
          sql.includes('billing_accounts') ? [{ email: 'Buyer@X.edu' }] : []
        )
      )
    ).toEqual(['buyer@x.edu']);
    expect(await noticeRecipients(tx(() => []))).toEqual([]);
  });

  it('are sent through the binding, or only logged where none is bound', async () => {
    const mail = waitingMail(['a@x.edu'], 2, 1, 'https://x/run', 'prod');
    const send = vi.fn(async () => ({ messageId: 'm1' }));
    const bound = {
      EMAIL: { send },
      EMAIL_FROM: 'notices@mail.x',
    } as unknown as Env;
    expect(await sendMail(bound, mail)).toBe(true);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ to: ['a@x.edu'], subject: mail.subject })
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await sendMail({} as Env, mail)).toBe(false);
    expect(log.mock.calls[0]?.[0]).not.toContain('a@x.edu');
    log.mockRestore();
    expect(await sendMail(bound, { ...mail, to: [] })).toBe(false);
  });
});
