import { describe, expect, it } from 'vitest';
import { RUN_NOW_PRICE, runNowDonePage, runNowParams } from '../src/billing.ts';
import type { Tx } from '../src/db.ts';
import {
  freeSlots,
  holdIfBusy,
  runNowPath,
  waitingDetail,
} from '../src/jobqueue.ts';
import { WEBHOOK_EVENTS } from '../src/webhooks.ts';

const TENANT = '00000000-0000-4000-8000-000000000001';
const JOB = '00000000-0000-4000-8000-0000000000aa';

/** A Tx answering each query from `answer`, recording what was asked. */
function fakeTx(answer: (sql: string) => unknown[]) {
  const asked: string[] = [];
  const tx = {
    query: async (sql: string) => {
      asked.push(sql);
      return answer(sql);
    },
  } as unknown as Tx;
  return { tx, asked };
}

describe('concurrent job slots', () => {
  it('counts what is left under the limit, never below zero', () => {
    expect(freeSlots(3, 1)).toBe(2);
    expect(freeSlots(1, 1)).toBe(0);
    expect(freeSlots(1, 4)).toBe(0);
  });

  it('holds a job back only when no slot is free', async () => {
    const busy = fakeTx((sql) =>
      sql.includes('count(*)')
        ? [{ n: 1 }]
        : sql.includes('plan_limits')
          ? []
          : []
    );
    expect(await holdIfBusy(busy.tx, TENANT, 'free', JOB)).toBe(1);
    expect(busy.asked.some((q) => q.includes("status = 'waiting'"))).toBe(true);
    expect(busy.asked[0]).toContain('pg_advisory_xact_lock');

    const idle = fakeTx((sql) => (sql.includes('count(*)') ? [{ n: 2 }] : []));
    expect(await holdIfBusy(idle.tx, TENANT, 'starter', JOB)).toBeNull();
    expect(idle.asked.some((q) => q.includes("status = 'waiting'"))).toBe(
      false
    );
  });
});

describe('telling the customer a job waits', () => {
  it('says where it is in line and links to run it now', () => {
    const detail = waitingDetail(2, 1, 'https://api.example', JOB);
    expect(detail.position).toBe(2);
    expect(detail.concurrent_jobs).toBe(1);
    expect(detail.message).toMatch(/runs 1 job at a time.*number 2 in line/);
    expect(detail.run_now_url).toBe(`https://api.example${runNowPath(JOB)}`);
    expect(waitingDetail(1, 3, '', JOB).message).toMatch(/3 jobs at a time/);
  });

  it('is a webhook event', () => {
    expect(WEBHOOK_EVENTS).toContain('job.waiting');
  });
});

describe('paying to run a waiting job now', () => {
  it('is a one-time Checkout for that job, tagged so the webhook can start it', () => {
    const params = runNowParams(
      TENANT,
      JOB,
      'price_x',
      'https://api.example',
      null
    );
    expect(params.mode).toBe('payment');
    expect(params.line_items).toEqual([{ price: 'price_x', quantity: 1 }]);
    expect(params.metadata).toEqual({
      kind: 'run_now',
      tenant_id: TENANT,
      job_id: JOB,
    });
    expect(params.success_url).toBe(
      `https://api.example/v1/billing/run-now/done?job=${JOB}`
    );
    expect(params.cancel_url).toMatch(/&cancelled=1$/);
    expect(params).toMatchObject({ customer_creation: 'always' });
    expect(
      runNowParams(TENANT, JOB, 'price_x', 'https://api.example', 'cus_1')
    ).toMatchObject({ customer: 'cus_1' });
    expect(RUN_NOW_PRICE).toBe('run_now_job');
  });

  it('says what happened after Checkout', () => {
    expect(runNowDonePage(false)).toMatch(/job is starting/);
    expect(runNowDonePage(true)).toMatch(/keeps its place in line/);
  });
});
